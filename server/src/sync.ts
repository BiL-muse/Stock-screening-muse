// Opt-in tracking/research sync integration (2026-12-21 proposal:
// 使用者追蹤／調研同步與統計）.
//
// Wraps the tested sync-client core (./sync-client/, copied from
// ~/workspace/sync-client) with artifact storage and actions:
// - Sync state (consent record, anonymous install id/key, outbound
//   queue, and the consent-flow lock record) lives in the space DB
//   table `sync_client_state`, NEVER on the filesystem: a fresh
//   install's artifact directory can be read-only, and writing
//   .sync/sync-lock.json there failed with EROFS (mkdir), leaving
//   consent unrecordable. The privileged handler is read-only.
// - The hand-placed .sync/sync-lock.json file is still read on every
//   gate check and takes precedence over the DB: the maintainer's local install
//   is pre-locked (lock:true) by hand and stays at zero requests no
//   matter what the DB holds; a corrupt / unknown-version lock file
//   also blocks. Legacy lock:false / sync-state.json files from
//   installs where the filesystem was writable are imported into the
//   DB once (only when not file-locked) and never written again.
// - Fail-closed everywhere: no valid consent record, a locked / corrupt
//   lock, corrupt state, outdated consent text, or an unconfigured
//   endpoint all mean zero requests. No lock record anywhere is a
//   fresh (unlocked) install awaiting consent — zero requests until
//   the consent screen is agreed, at which point the consent flow
//   records lock:false + consent in the DB, registers, and
//   snapshot-syncs existing tracking/research. Sync failures never
//   break the main tracking/research flow (hooks swallow errors; the
//   queue persists in the DB for the next attempt).
// - Endpoint: BUILTIN_SYNC_ENDPOINT below is the deployed Cloudflare
//   Worker (~/workspace/sync-backend). A local sync-config.json
//   {"version":1,"endpoint":"https://…"} overrides it (testing /
//   migration); an invalid local config disables sync rather than
//   falling back.
// - Only tracking list/content and research list + complete-flagged
//   research content sync (levels 1/2/3, all-on and not individually
//   cancellable since consent text 2026-12-21.4; per-stock exclusions
//   were removed 2026-12-24 — consent text bumped, old consent fails
//   closed until re-consent, stored exclusions are ignored/cleared).
//   Payload assembly is the core's
//   allowlist; holdings, amounts, screening conditions, submitted
//   article text and schedule settings never leave the machine.
// - Install-time permission probe (probeSyncPermission, core in
//   ./sync-client/probe.ts): called once during installation so the
//   platform approval card for sharing information with the sync
//   backend / creating its registration is obtained up front
//   ("always allow this space"), and consent afterwards registers
//   with no further card. The probe sends only an empty GET /health
//   (no user data, no registration, no consent recorded, no writes);
//   a file-locked install sends nothing at all.
// - Backend consent record (2026-12-22 deployed contract): register
//   and sync bodies carry sync_consent:true + consent_version, grant /
//   update / manual flush additionally declare via POST /v1/consent
//   {sync_consent:true, consent_version}, and revoke / decline declare
//   {sync_consent:false} before local state is wiped, so the backend
//   stops issuing release metadata/download tokens immediately. The
//   weekly list pull is POST /v1/release/latest (see
//   fetchAuthorizedListRelease); locked installs make zero requests
//   on every one of these paths.
// - Registration is single-flight/idempotent (2026-12-21 duplicate-
//   install fix: one consent created 3 backend installs in the same
//   second): every sync entry point (consent, flush, hooks, status)
//   is serialized by an in-process operation lock, persisted state is
//   re-read fresh from the DB on every load (no per-action cache that
//   could resurrect installId=null), and POST /v1/register is gated
//   by an atomic DB claim so concurrent consent/flush paths — even
//   across processes — register once and reuse the persisted id.
// - 401 recovery (2026-12-24): if the backend installation record is
//   gone (e.g. backend data clear) while local credentials remain,
//   signed calls (consent declare / sync flush / release/latest /
//   universe / pack contribute) re-register the SAME credentials
//   once and retry once; hashes are cleared and a full snapshot is
//   re-sent. Revoked/conflicting identities fail disclosed, never
//   bypassed with a new identity. Locked/unconsented: zero requests.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, asc, eq, isNull, lt, or } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";
import {
SyncClient,
createOperationLock,
ensureRegisteredSingleFlight,
registerAndFlushWithRetry,
type FetchLike,
type RegisterClaimStore,
type RegisterResult,
} from "./sync-client/client";
import { CONSENT_TEXT } from "./sync-client/consent-text";
import {
effectiveLockRaw,
isValidEndpoint,
parseLockFile,
} from "./sync-client/lock";
import { runSyncPermissionProbe } from "./sync-client/probe";
import { canonicalJson, signedHeaders } from "./sync-client/signing";
import type {
ResearchInput,
TrackedStockInput,
} from "./sync-client/payload";
import {
CONSENT_TEXT_VERSION,
stockKey,
type BlockReason,
type ConsentRecord,
} from "./sync-client/types";

import {
  EXTRACTION_SKILL_VERSION,
  PACK_VOCAB_VERSION,
} from "./pack";

export { effectiveLockRaw };

/** Declare on every action that may read the sync lock file / send sync data. */
export const SYNC_PRIVILEGED = [privileged.syncFiles] as const;

/**
 * Backend Worker base URL (deployed 2026-12-21; health-checked
 * 2026-12-21 evening). A fresh install with no lock record uses this
 * endpoint and shows the consent screen on first open; the maintainer's local
 * install stays silent via its hand-placed lock:true file, which the
 * gate checks before any request. (This constant shipped empty in the
 * first GitHub release, so fresh installs reported not_configured /
 * lock_missing and never asked for consent — fixed by filling it in.)
 */
const BUILTIN_SYNC_ENDPOINT = "https://sync-backend.stock-chase.workers.dev";

const CLIENT_VERSION = "stock-screening-sync/1";

// ---------------------------------------------------------------------------
// Client construction (DB storage + read-only lock file + fetch)
// ---------------------------------------------------------------------------

interface SyncRuntime {
  client: SyncClient;
  endpoint: string;
  endpointConfigured: boolean;
  configInvalid: boolean;
}

function parseEndpointConfig(
  raw: string | null,
): { endpoint: string; invalid: boolean } {
  if (raw === null) return { endpoint: BUILTIN_SYNC_ENDPOINT, invalid: false };
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (
      o.version !== 1 ||
      typeof o.endpoint !== "string" ||
      Object.keys(o).some((k) => k !== "version" && k !== "endpoint")
    ) {
      return { endpoint: "", invalid: true };
    }
    return { endpoint: o.endpoint, invalid: false };
  } catch {
    return { endpoint: "", invalid: true };
  }
}

/**
 * DB-backed sync storage (sync_client_state, single row id=1). The raw
 * lock/state JSON strings are exactly what the sync-client core parses,
 * so corrupt-record detection is unchanged. Nothing here touches the
 * filesystem: a fresh install's artifact dir may be read-only (EROFS).
 */
async function loadDbSyncRow(
  ctx: Ctx,
): Promise<{ lockRaw: string | null; stateRaw: string | null }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.syncClientState)
    .where(eq(schema.syncClientState.id, 1))
    .limit(1);
  const row = rows[0];
  return { lockRaw: row?.lockRaw ?? null, stateRaw: row?.stateRaw ?? null };
}

async function saveDbSync(
  ctx: Ctx,
  patch: { lockRaw?: string; stateRaw?: string },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.syncClientState)
    .values({ id: 1, ...patch, updatedAt: now })
    .onConflictDoUpdate({
      target: schema.syncClientState.id,
      set: { ...patch, updatedAt: now },
    });
}

/**
 * Serializes every sync entry point in this process (consent grant/
 * update/decline/revoke/delete, manual flush, tracking/research
 * hooks, status): each action builds its own SyncClient, so without
 * this, concurrent consent + flush paths race on the persisted state
 * and each registers a new backend install. Entry points only —
 * helpers called inside (syncStatusData, snapshotAndFlush) must not
 * re-acquire it.
 */
const withSyncLock = createOperationLock();

/**
 * DB-backed registration claim (sync_client_state.register_claim):
 * tryClaim is one atomic UPDATE ... WHERE claim IS NULL OR expired,
 * so exactly one concurrent path — even in another process — may
 * POST /v1/register; losers poll and reuse the persisted install id
 * (ensureRegisteredSingleFlight). The claim expires so a crashed
 * registration cannot wedge sync.
 */
function registerClaimStore(ctx: Ctx): RegisterClaimStore {
  const db = ctx.db<typeof schema>();
  return {
    async tryClaim(token, ttlMs) {
      await db
        .insert(schema.syncClientState)
        .values({ id: 1, updatedAt: new Date() })
        .onConflictDoNothing();
      const cutoff = new Date(Date.now() - ttlMs);
      const claimed = await db
        .update(schema.syncClientState)
        .set({
          registerClaim: token,
          registerClaimAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.syncClientState.id, 1),
            or(
              isNull(schema.syncClientState.registerClaim),
              lt(schema.syncClientState.registerClaimAt, cutoff),
            ),
          ),
        )
        .returning({ id: schema.syncClientState.id });
      return claimed.length > 0;
    },
    async clearClaim(token) {
      await db
        .update(schema.syncClientState)
        .set({ registerClaim: null, registerClaimAt: null, updatedAt: new Date() })
        .where(
          and(
            eq(schema.syncClientState.id, 1),
            eq(schema.syncClientState.registerClaim, token),
          ),
        );
    },
    async renewClaim(token) {
      // Heartbeat while registration blocks on the permission card:
      // keep the claim alive so queued repeat consents cannot start
      // a second registration (2026-12-22 duplicate installs).
      await db
        .update(schema.syncClientState)
        .set({ registerClaimAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(schema.syncClientState.id, 1),
            eq(schema.syncClientState.registerClaim, token),
          ),
        );
    },
  };
}

/** Drop any registration claim (decline / delete-me wipe credentials). */
async function clearRegisterClaim(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.syncClientState)
    .set({ registerClaim: null, registerClaimAt: null, updatedAt: new Date() })
    .where(eq(schema.syncClientState.id, 1));
}

/**
 * The only registration path in this module: single-flight under the
 * DB claim, reusing the persisted install id whenever one exists.
 */
async function ensureRegistered(
  ctx: Ctx,
  runtime: SyncRuntime,
): Promise<RegisterResult> {
  return ensureRegisteredSingleFlight(runtime.client, registerClaimStore(ctx), {
    clientVersion: CLIENT_VERSION,
  });
}

async function makeSyncRuntime(ctx: Ctx): Promise<SyncRuntime> {
  // Read-only legacy files (.sync/sync-lock.json kill switch,
  // sync-state.json from before the DB move, sync-config.json endpoint
  // override). A read failure throws: an unreadable lock file must
  // fail closed, never read as "no lock".
  const readFiles = async () => {
    const r = await ctx.executePrivileged(privileged.syncFiles, {
      spaceDir: ctx.spaceDir,
      op: "readAll" as const,
    });
    if (!r.ok) throw new Error(r.error || "sync files unavailable");
    return r;
  };

  const initialFiles = await readFiles();
  const { endpoint, invalid } = parseEndpointConfig(initialFiles.config);
  const dbRow = await loadDbSyncRow(ctx);

  // One-time legacy import: installs that consented while sync state
  // still lived in files keep their consent / install id / queue.
  // Skipped entirely when the file lock blocks (lock:true or corrupt):
  // a locked install's DB row is left untouched and zero requests are
  // made. The legacy files themselves are never modified or deleted.
  const fileLock =
    initialFiles.lock !== null && initialFiles.lock.trim() !== ""
      ? parseLockFile(initialFiles.lock)
      : null;
  const fileBlocks = fileLock !== null && (!fileLock.ok || fileLock.lock.lock);
  if (!fileBlocks) {
    const patch: { lockRaw?: string; stateRaw?: string } = {};
    if (dbRow.lockRaw === null && fileLock?.ok && !fileLock.lock.lock) {
      patch.lockRaw = initialFiles.lock ?? undefined;
    }
    if (dbRow.stateRaw === null && initialFiles.state !== null) {
      patch.stateRaw = initialFiles.state;
    }
    if (patch.lockRaw !== undefined || patch.stateRaw !== undefined) {
      await saveDbSync(ctx, patch);
    }
  }

  // State is re-read fresh from the DB on every load, never cached
  // per action: a cached snapshot taken before a concurrent consent/
  // flush path saved its install id would read installId=null and
  // register a duplicate backend install (2026-12-21). The lock
  // (file + DB) is likewise re-read fresh on every gate check so the
  // kill switch is honoured even if the file appears mid-invocation.

  const fetchLike: FetchLike = async (url, init) => {
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: AbortSignal.timeout(20_000),
    });
    return {
      status: res.status,
      headers: res.headers,
      json: async () => res.json() as Promise<unknown>,
    };
  };

  const client = new SyncClient({
    endpoint,
    fetch: fetchLike,
    readLockRaw: async () => {
      const [files, row] = await Promise.all([
        readFiles(),
        loadDbSyncRow(ctx),
      ]);
      return effectiveLockRaw(files.lock, row.lockRaw);
    },
    // Consent flow only (core guarantees it never overwrites an
    // existing lock record, and a file lock:true blocks before this
    // is reached): record lock:false in the DB, never on disk.
    writeLockRaw: async (raw) => {
      await saveDbSync(ctx, { lockRaw: raw });
    },
    loadStateRaw: async () => (await loadDbSyncRow(ctx)).stateRaw,
    saveStateRaw: async (raw) => {
      await saveDbSync(ctx, { stateRaw: raw });
    },
  });
  return {
    client,
    endpoint,
    endpointConfigured: isValidEndpoint(endpoint),
    configInvalid: invalid,
  };
}

// ---------------------------------------------------------------------------
// complete_flag criteria (shared with research.ts recomputeCompleteness)
// ---------------------------------------------------------------------------

export function computeCompleteFlag(args: {
  diagnosisGradingStatus: string;
  diagnosisScore: number | null;
  status: string;
  stages: { stage: number; state: string; checkpointScore: number | null }[];
  conclusion: {
    q1Text: string;
    q2Text: string;
    q3Text: string;
    q1Score: number | null;
    q2Score: number | null;
    q3Score: number | null;
    gradingStatus: string;
  } | null;
  pendingFollowupCount: number;
}): boolean {
  const diagnosisDone =
    args.diagnosisScore !== null &&
    (args.diagnosisGradingStatus === "graded" || args.status === "decided");
  if (!diagnosisDone) return false;
  for (let i = 1; i <= 5; i += 1) {
    const st = args.stages.find((s) => s.stage === i);
    if (!st) return false;
    if (st.state !== "confirmed" && st.state !== "half") return false;
    if (st.checkpointScore === null) return false;
  }
  const c = args.conclusion;
  if (!c || c.gradingStatus !== "graded") return false;
  if (!c.q1Text.trim() || !c.q2Text.trim() || !c.q3Text.trim()) return false;
  if (c.q1Score === null || c.q2Score === null || c.q3Score === null) {
    return false;
  }
  if (args.pendingFollowupCount > 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Snapshot inputs from the DB
// ---------------------------------------------------------------------------

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

type TrackedRow = typeof schema.trackedStocks.$inferSelect;
type SessionRow = typeof schema.researchSessions.$inferSelect;

function trackedInput(row: TrackedRow): TrackedStockInput {
  return {
    code: row.code,
    name: row.name,
    market: row.market,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    detail: parseJsonObject(row.detail),
  };
}

/** Recompute + persist complete_flag for one session; returns the flag. */
async function refreshCompleteFlag(
  ctx: Ctx,
  session: SessionRow,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const stages = await db
    .select()
    .from(schema.researchStages)
    .where(eq(schema.researchStages.sessionId, session.id));
  const conclusions = await db
    .select()
    .from(schema.researchConclusions)
    .where(eq(schema.researchConclusions.sessionId, session.id))
    .limit(1);
  const followups = await db
    .select()
    .from(schema.researchFollowups)
    .where(eq(schema.researchFollowups.sessionId, session.id));
  const flag = computeCompleteFlag({
    diagnosisGradingStatus: session.diagnosisGradingStatus,
    diagnosisScore: session.diagnosisScore,
    status: session.status,
    stages,
    conclusion: conclusions[0] ?? null,
    pendingFollowupCount: followups.filter((f) => f.status !== "graded")
      .length,
  });
  if ((session.completeFlag === 1) !== flag) {
    await db
      .update(schema.researchSessions)
      .set({ completeFlag: flag ? 1 : 0 })
      .where(eq(schema.researchSessions.id, session.id));
    session.completeFlag = flag ? 1 : 0;
  }
  return flag;
}

async function researchInput(
  ctx: Ctx,
  session: SessionRow,
): Promise<ResearchInput> {
  const db = ctx.db<typeof schema>();
  const completeFlag = await refreshCompleteFlag(ctx, session);
  const stages = await db
    .select()
    .from(schema.researchStages)
    .where(eq(schema.researchStages.sessionId, session.id))
    .orderBy(asc(schema.researchStages.stage));
  const diagnosisDone =
    session.diagnosisScore !== null &&
    (session.diagnosisGradingStatus === "graded" ||
      session.status === "decided");
  const fiveStageDone = [1, 2, 3, 4, 5].every((i) => {
    const st = stages.find((s) => s.stage === i);
    return st && (st.state === "confirmed" || st.state === "half");
  });
  const input: ResearchInput = {
    code: session.code,
    name: session.name,
    market: session.market,
    industryPrimary: session.industryPrimary,
    industrySecondary: parseJsonArray(session.industrySecondary).filter(
      (v): v is string => typeof v === "string",
    ),
    status: session.status,
    currentStage: session.currentStage,
    diagnosisDone,
    fiveStageDone,
    decision: session.decision,
    completenessScore: session.completenessScore,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    decidedAt: session.decidedAt?.toISOString() ?? null,
    completeFlag,
  };
  if (completeFlag) {
    const followups = await db
      .select()
      .from(schema.researchFollowups)
      .where(eq(schema.researchFollowups.sessionId, session.id))
      .orderBy(asc(schema.researchFollowups.createdAt));
    const conclusions = await db
      .select()
      .from(schema.researchConclusions)
      .where(eq(schema.researchConclusions.sessionId, session.id))
      .limit(1);
    const c = conclusions[0];
    input.detail = {
      diagnosisAnswers: parseJsonArray(session.diagnosisAnswers),
      diagnosisScore: session.diagnosisScore,
      stages: stages.map((s) => ({
        stage: s.stage,
        state: s.state,
        checkpointQ: s.checkpointQ,
        checkpointAnswer: s.checkpointAnswer,
        checkpointScore: s.checkpointScore,
        checkpointReason: s.checkpointReason,
        reteachNote: s.reteachNote,
        retestQ: s.retestQ,
        retestAnswer: s.retestAnswer,
        retestScore: s.retestScore,
        retestReason: s.retestReason,
      })),
      followups: followups.map((f) => ({
        scope: f.scope,
        targetKey: f.targetKey,
        round: f.round,
        question: f.question,
        answer: f.answer,
        score: f.score,
        comment: f.comment,
        reteachNote: f.reteachNote,
      })),
      conclusion: c
        ? {
            q1Text: c.q1Text,
            q1Score: c.q1Score,
            q1Comment: c.q1Comment,
            q2Text: c.q2Text,
            q2Score: c.q2Score,
            q2Comment: c.q2Comment,
            q3Text: c.q3Text,
            q3Score: c.q3Score,
            q3Comment: c.q3Comment,
            weaknessSummary: c.weaknessSummary,
            strongestCounter: c.strongestCounter,
            nextVerification: c.nextVerification,
          }
        : {},
      decisionReason: session.decisionReason,
      reopenConditions: parseJsonArray(session.reopenConditions),
    };
  }
  return input;
}

async function snapshotInputs(ctx: Ctx): Promise<{
  tracking: TrackedStockInput[];
  research: ResearchInput[];
}> {
  const db = ctx.db<typeof schema>();
  const tracked = await db
    .select()
    .from(schema.trackedStocks)
    .orderBy(asc(schema.trackedStocks.createdAt));
  const sessions = await db
    .select()
    .from(schema.researchSessions)
    .orderBy(asc(schema.researchSessions.updatedAt));
  const research: ResearchInput[] = [];
  // Oldest first: queue coalescing keeps the latest list event per stock
  // while a complete-flagged older round still contributes its content.
  for (const s of sessions) research.push(await researchInput(ctx, s));
  return { tracking: tracked.map(trackedInput), research };
}

// ---------------------------------------------------------------------------
// Status for the UI
// ---------------------------------------------------------------------------

const consentSchema = z.object({
  consentTextVersion: z.string(),
  grantedAt: z.string(),
  updatedAt: z.string(),
  revokedAt: z.string().nullable(),
  levels: z.object({
    level1: z.boolean(),
    level2: z.boolean(),
    level3: z.boolean(),
  }),
  exclusions: z.object({
    level1: z.array(z.string()),
    level2: z.array(z.string()),
    level3: z.array(z.string()),
  }),
});

const syncStockSchema = z.object({
  key: z.string(),
  code: z.string(),
  name: z.string(),
  market: z.enum(["US", "TW"]),
});

export const syncStatusSchema = z.object({
  state: z.enum([
    "locked",
    "not_configured",
    "needs_consent",
    "active",
    "all_off",
    "revoked",
    "blocked",
    "unavailable",
  ]),
  reason: z.string(),
  endpointConfigured: z.boolean(),
  endpoint: z.string(),
  configInvalid: z.boolean(),
  consentTextVersion: z.string(),
  consentText: z.string(),
  consent: consentSchema.nullable(),
  queueLength: z.number(),
  registered: z.boolean(),
  installId: z.string().nullable(),
  deadLetterCount: z.number(),
  lastAttemptAt: z.string().nullable(),
  nextRetryAt: z.string().nullable(),
  // 2026-12-22 subscription switch: who may see the centrally published
  // screening / featured lists + analysis reports. "locked" = local
  // production install (full display, zero requests, conditions
  // editable); "consented" = active sync consent (display + authorized
  // release pull, conditions read-only); "denied" = everyone else
  // (lists/reports hidden, conditions read-only).
  listAccess: z.enum(["locked", "consented", "denied"]),
  conditionsEditable: z.boolean(),
  release: z.object({
    appliedReleaseId: z.string().nullable(),
    baseDates: z.object({
      US: z.string().nullable(),
      TW: z.string().nullable(),
    }),
    publishedAt: z.string().nullable(),
    lastCheckedAt: z.string().nullable(),
    lastStatus: z.string(),
    lastError: z.string(),
  }),
  // Industry-pack snapshot state (2026-12-23 開啟介面觸發檢查）: the
  // client compares sequence against the applied release and the
  // 28-day expiry to decide whether opening the interface should
  // trigger a check even when the list itself is current. Sequence
  // null = no snapshot applied yet (local pack operating).
  packSnapshot: z.object({
    sequence: z.number().nullable(),
    publishedAt: z.string().nullable(),
    appliedAt: z.string().nullable(),
    entryCount: z.number(),
    expired: z.boolean(),
  }),
  trackingStocks: z.array(syncStockSchema),
  researchStocks: z.array(
    syncStockSchema.extend({
      status: z.string(),
      decision: z.string().nullable(),
      completeFlag: z.boolean(),
    }),
  ),
});
export type SyncStatus = z.infer<typeof syncStatusSchema>;

function consentView(c: ConsentRecord | null): SyncStatus["consent"] {
  if (!c) return null;
  return {
    consentTextVersion: c.consentTextVersion,
    grantedAt: c.grantedAt,
    updatedAt: c.updatedAt,
    revokedAt: c.revokedAt,
    levels: c.levels,
    exclusions: c.exclusions,
  };
}

export type ListAccess = "locked" | "consented" | "denied";

async function loadReleaseView(
  ctx: Ctx,
): Promise<SyncStatus["release"]> {
  const empty: SyncStatus["release"] = {
    appliedReleaseId: null,
    baseDates: { US: null, TW: null },
    publishedAt: null,
    lastCheckedAt: null,
    lastStatus: "",
    lastError: "",
  };
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.listReleaseState)
      .where(eq(schema.listReleaseState.id, 1))
      .limit(1);
    const row = rows[0];
    if (!row) return empty;
    let baseDates = empty.baseDates;
    try {
      const parsed = JSON.parse(row.baseDates) as Record<string, unknown>;
      baseDates = {
        US: typeof parsed.US === "string" ? parsed.US : null,
        TW: typeof parsed.TW === "string" ? parsed.TW : null,
      };
    } catch {
      // keep nulls
    }
    return {
      appliedReleaseId: row.appliedReleaseId,
      baseDates,
      publishedAt: row.publishedAt,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      lastStatus: row.lastStatus,
      lastError: row.lastError,
    };
  } catch {
    return empty;
  }
}

async function loadPackSnapshotView(
  ctx: Ctx,
): Promise<SyncStatus["packSnapshot"]> {
  const empty: SyncStatus["packSnapshot"] = {
    sequence: null,
    publishedAt: null,
    appliedAt: null,
    entryCount: 0,
    expired: false,
  };
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.packSnapshotState)
      .where(eq(schema.packSnapshotState.id, 1))
      .limit(1);
    const row = rows[0];
    if (!row) return empty;
    const publishedMs = row.publishedAt ? Date.parse(row.publishedAt) : NaN;
    return {
      sequence: row.sequence,
      publishedAt: row.publishedAt,
      appliedAt: row.appliedAt?.toISOString() ?? null,
      entryCount: row.entryCount,
      expired:
        Number.isFinite(publishedMs) &&
        Date.now() - publishedMs > 28 * 24 * 3600 * 1000,
    };
  } catch {
    return empty;
  }
}

async function syncStatusData(ctx: Ctx): Promise<SyncStatus> {
  const db = ctx.db<typeof schema>();
  const tracked = await db
    .select()
    .from(schema.trackedStocks)
    .orderBy(asc(schema.trackedStocks.createdAt));
  const sessions = await db
    .select()
    .from(schema.researchSessions)
    .orderBy(asc(schema.researchSessions.updatedAt));
  const researchByKey = new Map<string, SessionRow>();
  for (const s of sessions) researchByKey.set(stockKey(s.market, s.code), s);
  const base = {
    endpoint: "",
    configInvalid: false,
    consentTextVersion: CONSENT_TEXT_VERSION,
    consentText: CONSENT_TEXT,
    consent: null,
    queueLength: 0,
    registered: false,
    installId: null,
    deadLetterCount: 0,
    lastAttemptAt: null,
    nextRetryAt: null,
    listAccess: "denied" as ListAccess,
    conditionsEditable: false,
    release: await loadReleaseView(ctx),
    packSnapshot: await loadPackSnapshotView(ctx),
    trackingStocks: tracked.map((r) => ({
      key: stockKey(r.market, r.code),
      code: r.code,
      name: r.name,
      market: r.market,
    })),
    researchStocks: [...researchByKey.values()].map((s) => ({
      key: stockKey(s.market, s.code),
      code: s.code,
      name: s.name,
      market: s.market,
      status: s.status,
      decision: s.decision,
      completeFlag: s.completeFlag === 1,
    })),
  };
  let runtime: SyncRuntime;
  try {
    runtime = await makeSyncRuntime(ctx);
  } catch {
    return {
      ...base,
      state: "unavailable",
      reason: "unavailable",
      endpointConfigured: false,
    };
  }
  let status: Awaited<ReturnType<SyncClient["getStatus"]>>;
  try {
    status = await runtime.client.getStatus();
  } catch {
    return {
      ...base,
      state: "unavailable",
      reason: "unavailable",
      endpointConfigured: runtime.endpointConfigured,
      endpoint: runtime.endpoint,
      configInvalid: runtime.configInvalid,
    };
  }
  const reason: BlockReason | "" = status.allowed
    ? ""
    : (status.reason ?? "");
  let state: SyncStatus["state"];
  if (status.allowed) state = "active";
  else if (reason === "locked") state = "locked";
  else if (reason === "consent_revoked") state = "revoked";
  else if (reason === "all_levels_off") state = "all_off";
  else if (
    reason === "no_consent" ||
    reason === "lock_missing" ||
    reason === "consent_text_outdated"
  ) {
    state = runtime.endpointConfigured ? "needs_consent" : "not_configured";
    // Outdated consent with no endpoint: still surface re-consent need in
    // settings, but no modal (endpointConfigured gates the modal).
    if (reason === "consent_text_outdated") state = "needs_consent";
  } else state = "blocked";
  return {
    ...base,
    state,
    reason,
    endpointConfigured: runtime.endpointConfigured,
    endpoint: runtime.endpoint,
    configInvalid: runtime.configInvalid,
    consent: consentView(status.consent),
    queueLength: status.queueLength,
    registered: status.registered,
    installId: status.installId,
    deadLetterCount: status.deadLetterCount,
    lastAttemptAt:
      status.lastAttemptAt === null
        ? null
        : new Date(status.lastAttemptAt).toISOString(),
    nextRetryAt:
      status.nextRetryAt === null
        ? null
        : new Date(status.nextRetryAt).toISOString(),
    listAccess:
      state === "locked"
        ? ("locked" as ListAccess)
        : state === "active"
          ? ("consented" as ListAccess)
          : ("denied" as ListAccess),
    conditionsEditable: state === "locked",
  };
}

/**
 * Gate for list/report reads and condition edits (2026-12-22
 * subscription switch). Fail-closed: any error reading the lock /
 * consent state means "denied" for lists (tracking/research actions do
 * not call this). Callers must declare SYNC_PRIVILEGED.
 */
export async function getListAccess(ctx: Ctx): Promise<ListAccess> {
  return withSyncLock(async () => {
    try {
      const runtime = await makeSyncRuntime(ctx);
      const status = await runtime.client.getStatus();
      if (status.allowed) return "consented" as ListAccess;
      if (status.reason === "locked") return "locked" as ListAccess;
      return "denied" as ListAccess;
    } catch {
      return "denied" as ListAccess;
    }
  });
}

export type ListReleaseFetch =
  | { kind: "locked" }
  | { kind: "denied"; reason: string }
  | { kind: "error"; reason: string; sequence?: number }
  | {
      kind: "backoff";
      scope: "list" | "pack";
      sequence: number;
      retryAt: string;
    }
  | { kind: "payload"; payload: Record<string, unknown> };

// Verified chunk cache (2026-12-29 download-burst fix): a retry after a
// later chunk / bundle-apply failure reuses already-verified chunks of
// the same bundle instead of re-downloading every chunk. In-process
// only, keyed by sequence+bundle hash (backend) or URL+sha (legacy),
// 24h TTL, ~64MB cap with oldest-first eviction. Bytes enter the cache
// only after size + per-chunk sha (when declared) verification.
const CHUNK_CACHE_TTL_MS = 24 * 3600 * 1000;
const CHUNK_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const chunkCache = new Map<string, { bytes: Uint8Array; at: number }>();
let chunkCacheBytes = 0;
function chunkCacheGet(key: string): Uint8Array | null {
  const hit = chunkCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CHUNK_CACHE_TTL_MS) {
    chunkCache.delete(key);
    chunkCacheBytes -= hit.bytes.length;
    return null;
  }
  return hit.bytes;
}
function chunkCachePut(key: string, bytes: Uint8Array): void {
  const prev = chunkCache.get(key);
  if (prev) chunkCacheBytes -= prev.bytes.length;
  chunkCache.set(key, { bytes, at: Date.now() });
  chunkCacheBytes += bytes.length;
  while (chunkCacheBytes > CHUNK_CACHE_MAX_BYTES && chunkCache.size > 1) {
    const oldest = chunkCache.keys().next().value as string;
    const evicted = chunkCache.get(oldest);
    chunkCache.delete(oldest);
    if (evicted) chunkCacheBytes -= evicted.bytes.length;
  }
}

/**
 * Authorized weekly list-release check (2026-12-22, aligned to the
 * deployed backend contract): only an actively consented install may
 * call the backend, signed with its anonymous install key exactly like
 * /v1/sync (HMAC over timestamp + raw body). Locked installs make zero
 * requests; unconsented installs make zero requests.
 *
 * Backend contract: POST /v1/release/latest {nonce, applied_release_id}
 * -> 200 {release:{sequence, baseline_date, schema_version,
 * manifest_sha256, backend_bundle?{sequence,total_size,total_chunks,
 * chunk_size,bundle_sha256,path:"/v1/release/bundle/:sequence/chunks"},
 * download_url?/download_urls?/parts?[{name,url,sha256,size_bytes}],
 * signature?, bundle_sha256?, size_bytes?, notes?, extra?,
 * published_at(ms)}, download_token (15 min, bound to install
 * + sequence), download_token_expires_at}; 403 consent_required when
 * the backend has no consent record for this install; 404
 * release_not_found when nothing is published yet. Weekly list
 * distribution moved to the backend (2026-12-23, replacing the GitHub
 * push flow that needed a manual approve every week): parts now carry
 * backend absolute URLs for older clients, and new clients prefer
 * backend_bundle chunk download (below).
 *
 * A 403 despite active local consent means the backend consent record
 * is missing (install registered/synced before sync_consent was
 * declared, and not backfilled): declare consent via POST /v1/consent
 * and retry once. A 404 keeps the previously applied release.
 *
 * When the latest sequence equals the applied one but the caller
 * reports the industry-pack snapshot missing/behind/expired
 * (needPackSnapshot), the same bundle is downloaded once for a
 * pack-only backfill (payload up_to_date + pack_backfill; lists are
 * not re-applied). Any failure keeps the old pack snapshot.
 *
 * When the latest sequence is newer than the applied one, the bundle
 * is downloaded presenting the download token as x-download-token.
 * Backend distribution first (2026-12-23): a valid backend_bundle
 * (sequence equal to release.sequence, total_chunks 1-64, total_size
 * within the download cap, chunk arithmetic consistent, bundle_sha256
 * present and not contradicting release.bundle_sha256, path matching
 * the chunk route, and any parts corresponding 1:1 in count/size) is
 * fetched chunk by chunk from
 * GET {endpoint}/v1/release/bundle/{sequence}/chunks/{i}, each chunk's
 * size (chunk_size, last chunk the remainder) and the corresponding
 * parts sha256 (when provided) verified, then total size and
 * bundle_sha256 over the concatenated bytes verified before assembly.
 * A missing or invalid backend_bundle — including a sequence mismatch,
 * which rejects the backend path outright — falls back to the legacy
 * parts/download_urls/download_url locations (old GitHub-published
 * releases and old-client-compatible backend parts URLs), per-part
 * sha256/size verified when provided. The bundle is interpreted as
 * either a JSON bundle
 * {screening, featured, analyses, conditions} or the data bundle
 * (base64 parts -> tar.gz with manifest.json + client/src/data.json +
 * client/src/featured.json + data-pipeline/analysis.json; manifest and
 * per-file sha256 verified). The result is mapped to the payload shape
 * actions.ts (checkListRelease) validates and applies atomically; any
 * failure here is kind:"error" so the caller quietly keeps the old
 * release and labels its base date. The ed25519 release signature
 * cannot be verified client-side (no published public key in the
 * client); integrity rests on https + backend-gated metadata +
 * sha256 checks above.
 */

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function parseReleaseBaseDates(
  v: unknown,
): { US: string | null; TW: string | null } | null {
  const o = asRecord(v);
  if (!o) return null;
  const us = typeof o.US === "string" ? o.US : null;
  const tw = typeof o.TW === "string" ? o.TW : null;
  return us || tw ? { US: us, TW: tw } : null;
}

async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(bytes),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const MAX_RELEASE_DOWNLOAD_BYTES = 48 * 1024 * 1024;
const MAX_RELEASE_EXTRACTED_BYTES = 96 * 1024 * 1024;

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(bytes)])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  if (buf.byteLength > MAX_RELEASE_EXTRACTED_BYTES) {
    throw new Error("release bundle too large");
  }
  return new Uint8Array(buf);
}

/** Minimal ustar reader: name/prefix/GNU-longname, regular files only. */
function parseTarFiles(bytes: Uint8Array): Map<string, Uint8Array> | null {
  const files = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  const readStr = (off: number, len: number) =>
    dec.decode(bytes.subarray(off, off + len)).replace(/\0.*$/, "");
  let offset = 0;
  let longName: string | null = null;
  let total = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = readStr(offset, 100);
    const sizeText = readStr(offset + 124, 12).trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0) return null;
    const type = String.fromCharCode(bytes[offset + 156] ?? 48);
    const prefix = readStr(offset + 345, 155);
    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = null;
    const dataStart = offset + 512;
    if (dataStart + size > bytes.length) return null;
    const data = bytes.subarray(dataStart, dataStart + size);
    if (type === "L") {
      longName = dec.decode(data).replace(/\0.*$/, "");
    } else if (type === "0" || type === "\0" || type === "") {
      if (
        path &&
        !path.startsWith("/") &&
        !path.split("/").includes("..")
      ) {
        total += size;
        if (total > MAX_RELEASE_EXTRACTED_BYTES || files.size > 64) {
          return null;
        }
        files.set(path, new Uint8Array(data));
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files.size > 0 ? files : null;
}

function parseJsonBytes(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(new TextDecoder().decode(bytes)) as unknown);
  } catch {
    return null;
  }
}

/**
 * Map downloaded bundle bytes to the checkListRelease payload fields.
 * Returns null (with reason via thrown Error message) on any integrity
 * or shape failure — the caller keeps the old release.
 */
async function assembleReleaseBundle(args: {
  raw: Uint8Array;
  manifestSha256: string | null;
  bundleSha256: string | null;
  extra: Record<string, unknown> | null;
  baselineDate: string;
}): Promise<Record<string, unknown>> {
  const { raw, extra, baselineDate } = args;
  // Inline bundle in release.extra (publisher variant): no download
  // interpretation needed beyond the caller's shape validation.
  if (extra && extra.screening !== undefined && extra.featured !== undefined) {
    return {
      screening: extra.screening,
      featured: extra.featured,
      analyses: extra.analyses ?? [],
      ...(extra.industry_packs !== undefined
        ? { industry_packs: extra.industry_packs }
        : {}),
      ...(extra.conditions !== undefined
        ? { conditions: extra.conditions }
        : {}),
    };
  }

  let bytes = raw;
  let decoded: Uint8Array | null = null;
  const isGzip = (b: Uint8Array) => b[0] === 0x1f && b[1] === 0x8b;
  const isTar = (b: Uint8Array) =>
    b.length > 262 &&
    new TextDecoder().decode(b.subarray(257, 262)) === "ustar";

  // JSON bundle directly.
  const jsonBundle = parseJsonBytes(bytes);
  if (jsonBundle && (jsonBundle.screening !== undefined || jsonBundle.featured !== undefined)) {
    if (args.bundleSha256) {
      const hash = await sha256BytesHex(raw);
      if (hash !== args.bundleSha256.toLowerCase()) {
        throw new Error("bundle_checksum_mismatch");
      }
    }
    return {
      screening: jsonBundle.screening,
      featured: jsonBundle.featured,
      analyses: jsonBundle.analyses ?? [],
      ...(jsonBundle.industry_packs !== undefined
        ? { industry_packs: jsonBundle.industry_packs }
        : {}),
      ...(jsonBundle.conditions !== undefined
        ? { conditions: jsonBundle.conditions }
        : {}),
      ...(parseReleaseBaseDates(jsonBundle.base_dates ?? jsonBundle.baseDates)
        ? {
            base_dates: parseReleaseBaseDates(
              jsonBundle.base_dates ?? jsonBundle.baseDates,
            ),
          }
        : {}),
    };
  }

  // Base64 text parts (data-bundle.tar.gz.b64.partNN) -> binary.
  if (!isGzip(bytes) && !isTar(bytes)) {
    const text = new TextDecoder().decode(bytes).replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) {
      throw new Error("invalid_bundle");
    }
    decoded = new Uint8Array(Buffer.from(text, "base64"));
    if (decoded.length > MAX_RELEASE_DOWNLOAD_BYTES) {
      throw new Error("bundle_too_large");
    }
    bytes = decoded;
    const innerJson = parseJsonBytes(bytes);
    if (
      innerJson &&
      (innerJson.screening !== undefined || innerJson.featured !== undefined)
    ) {
      return {
        screening: innerJson.screening,
        featured: innerJson.featured,
        analyses: innerJson.analyses ?? [],
        ...(innerJson.industry_packs !== undefined
          ? { industry_packs: innerJson.industry_packs }
          : {}),
        ...(innerJson.conditions !== undefined
          ? { conditions: innerJson.conditions }
          : {}),
      };
    }
  }

  if (args.bundleSha256) {
    const want = args.bundleSha256.toLowerCase();
    const rawHash = await sha256BytesHex(raw);
    const decodedHash = decoded ? await sha256BytesHex(decoded) : null;
    if (rawHash !== want && decodedHash !== want) {
      throw new Error("bundle_checksum_mismatch");
    }
  }

  const tarBytes = isGzip(bytes) ? await gunzipBytes(bytes) : bytes;
  const files = parseTarFiles(tarBytes);
  if (!files) throw new Error("invalid_bundle");

  // Manifest integrity: manifest.json hash against the backend-published
  // manifest_sha256, then each listed file against the manifest.
  let manifest: Record<string, unknown> | null = null;
  const manifestBytes = files.get("manifest.json");
  if (manifestBytes) {
    if (args.manifestSha256) {
      const hash = await sha256BytesHex(manifestBytes);
      if (hash !== args.manifestSha256.toLowerCase()) {
        throw new Error("manifest_checksum_mismatch");
      }
    }
    manifest = parseJsonBytes(manifestBytes);
    const listed = asRecord(manifest?.files);
    if (listed) {
      for (const [path, info] of Object.entries(listed)) {
        const fileBytes = files.get(path);
        const want = asRecord(info)?.sha256;
        if (!fileBytes || typeof want !== "string") {
          throw new Error("manifest_file_missing");
        }
        const hash = await sha256BytesHex(fileBytes);
        if (hash !== want.toLowerCase()) {
          throw new Error("manifest_file_checksum_mismatch");
        }
      }
    }
  }

  const dataJson = files.get("client/src/data.json");
  const screeningJson = files.get("data-pipeline/screening.json");
  const featuredJson =
    files.get("client/src/featured.json") ??
    files.get("data-pipeline/v19-featured.json");
  const analysisJson = files.get("data-pipeline/analysis.json");
  if (!featuredJson || (!dataJson && !screeningJson)) {
    throw new Error("invalid_bundle");
  }
  const data = dataJson ? parseJsonBytes(dataJson) : null;
  const screeningFile = screeningJson ? parseJsonBytes(screeningJson) : null;
  const featured = parseJsonBytes(featuredJson);
  const analysisFile = analysisJson ? parseJsonBytes(analysisJson) : null;
  if (!featured || (!data && !screeningFile)) {
    throw new Error("invalid_bundle");
  }
  const screening = data
    ? { meta: data.meta, universe: data.universe }
    : {
        meta: screeningFile?.meta,
        universe: screeningFile?.all_universe ?? screeningFile?.universe,
      };
  const rawAnalyses = Array.isArray(data?.analyses)
    ? data.analyses
    : Array.isArray(analysisFile?.analyses)
      ? analysisFile.analyses
      : [];
  // Bundle analyses predate the analysis_date field; date them by the
  // analysis file's own generated date (never the release date, which
  // would overstate freshness), falling back to the screening date.
  const analysisMeta = asRecord(analysisFile?.meta);
  const fallbackDate =
    (typeof analysisMeta?.generated === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(analysisMeta.generated) &&
      analysisMeta.generated) ||
    (typeof manifest?.screening_generated === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(manifest.screening_generated) &&
      manifest.screening_generated) ||
    baselineDate;
  const analyses = rawAnalyses.map((a) => {
    const rec = asRecord(a);
    if (!rec) return a;
    return typeof rec.analysis_date === "string"
      ? rec
      : { ...rec, analysis_date: fallbackDate };
  });
  const baseDates =
    parseReleaseBaseDates(manifest?.base_dates) ??
    parseReleaseBaseDates(extra?.base_dates ?? extra?.baseDates);
  const conditions = extra?.conditions ?? manifest?.conditions;
  // Industry-pack snapshot （階段 B): optional bundle file; absent on
  // older releases, ignored by older clients, never a rejection reason.
  const packBytes =
    files.get("data-pipeline/industry-packs.json") ??
    files.get("industry-packs.json");
  const industryPacks = packBytes ? parseJsonBytes(packBytes) : null;
  return {
    screening,
    featured,
    analyses,
    ...(conditions !== undefined ? { conditions } : {}),
    ...(industryPacks ? { industry_packs: industryPacks } : {}),
    ...(baseDates ? { base_dates: baseDates } : {}),
  };
}

export async function fetchAuthorizedListRelease(
  ctx: Ctx,
  appliedReleaseId: string | null,
  opts?: {
    needPackSnapshot?: boolean;
    // Persisted failure backoff from the caller: when the latest
    // sequence is the blocked one, return kind:"backoff" after the
    // metadata check WITHOUT downloading any chunk (a newer sequence
    // still downloads immediately).
    downloadGuard?: {
      blockedSequence: number | null;
      retryAt: string | null;
      packBlockedSequence: number | null;
      packRetryAt: string | null;
    };
  },
): Promise<ListReleaseFetch> {
  return withSyncLock(async () => {
    let runtime: SyncRuntime;
    try {
      runtime = await makeSyncRuntime(ctx);
    } catch {
      return { kind: "error", reason: "unavailable" } as ListReleaseFetch;
    }
    if (!runtime.endpointConfigured) {
      return { kind: "error", reason: "endpoint_invalid" } as ListReleaseFetch;
    }
    let status = await runtime.client.getStatus();
    if (!status.allowed) {
      return status.reason === "locked"
        ? ({ kind: "locked" } as ListReleaseFetch)
        : ({
            kind: "denied",
            reason: status.reason ?? "no_consent",
          } as ListReleaseFetch);
    }
    if (!status.registered) {
      const reg = await ensureRegistered(ctx, runtime);
      if (!reg.ok) return { kind: "error", reason: reg.reason } as ListReleaseFetch;
      status = await runtime.client.getStatus();
      if (!status.allowed) {
        return { kind: "denied", reason: status.reason ?? "no_consent" } as ListReleaseFetch;
      }
    }
    const row = await loadDbSyncRow(ctx);
    let installId = "";
    let installKey = "";
    try {
      const parsed = JSON.parse(row.stateRaw ?? "{}") as Record<string, unknown>;
      if (typeof parsed.installId === "string") installId = parsed.installId;
      if (typeof parsed.installKey === "string") installKey = parsed.installKey;
    } catch {
      // fall through to not_registered
    }
    if (!installId || !installKey) {
      return { kind: "error", reason: "not_registered" } as ListReleaseFetch;
    }
    const endpoint = runtime.endpoint.replace(/\/+$/, "");

    const requestLatest = async (): Promise<
      | { status: number; data: Record<string, unknown> | null }
      | { status: 0; data: null }
    > => {
      // Nonce keeps each signature unique (same-second retry cannot
      // collide with the backend replay guard).
      const body = canonicalJson({
        nonce: crypto.randomUUID(),
        applied_release_id: appliedReleaseId,
      });
      try {
        const headers = await signedHeaders(installId, installKey, body, new Date());
        const res = await fetch(`${endpoint}/v1/release/latest`, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(60_000),
        });
        let data: Record<string, unknown> | null = null;
        try {
          data = asRecord((await res.json()) as unknown);
        } catch {
          data = null;
        }
        return { status: res.status, data };
      } catch {
        return { status: 0, data: null };
      }
    };

    let latest = await requestLatest();
    if (latest.status === 401) {
      // Backend installation record gone but local credentials remain
      // (2026-12-24 backend-clear bug: retrying pulled forever with a
      // generic failure). Re-register the SAME identity once, retry
      // latest once; revoked/conflict fail disclosed with their code.
      const recovered = await runtime.client.recoverRegistrationAfter401({
        clientVersion: CLIENT_VERSION,
      });
      if (!recovered.ok) {
        return {
          kind: "error",
          reason:
            recovered.reason === "http_error"
              ? `http_${recovered.status ?? 401}`
              : recovered.reason,
        } as ListReleaseFetch;
      }
      latest = await requestLatest();
    }
    if (latest.status === 403) {
      // Local consent is active but the backend has no consent record
      // for this install (registered/synced before sync_consent was
      // declared and not backfilled): declare consent, retry once.
      const declared = await runtime.client.declareConsent(true);
      if (!declared.ok) {
        return {
          kind: "denied",
          reason: "consent_required",
        } as ListReleaseFetch;
      }
      latest = await requestLatest();
    }
    // Recovery (401 re-register, or declare-consent recovery on the
    // 403 path) means backend synced data may be gone: re-send the
    // full tracking/research snapshot now, not just pull the list.
    if (runtime.client.consumeRegistrationRecovery()) {
      await snapshotAndFlush(ctx, runtime, true).catch(() => undefined);
    }
    if (latest.status === 403) {
      return { kind: "denied", reason: "consent_required" } as ListReleaseFetch;
    }
    if (latest.status === 404) {
      return { kind: "error", reason: "release_not_found" } as ListReleaseFetch;
    }
    if (latest.status === 0) {
      return { kind: "error", reason: "network_error" } as ListReleaseFetch;
    }
    if (latest.status < 200 || latest.status >= 300 || !latest.data) {
      return {
        kind: "error",
        reason: `http_${latest.status}`,
      } as ListReleaseFetch;
    }

    const release = asRecord(latest.data.release);
    const sequence =
      typeof release?.sequence === "number" &&
      Number.isInteger(release.sequence) &&
      release.sequence > 0
        ? release.sequence
        : null;
    const baselineDate =
      typeof release?.baseline_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(release.baseline_date)
        ? release.baseline_date
        : null;
    if (!release || sequence === null || !baselineDate) {
      return { kind: "error", reason: "invalid_release_metadata" } as ListReleaseFetch;
    }
    const manifestSha256 =
      typeof release.manifest_sha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(release.manifest_sha256)
        ? release.manifest_sha256
        : null;
    const bundleSha256 =
      typeof release.bundle_sha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(release.bundle_sha256)
        ? release.bundle_sha256
        : null;
    const extra = asRecord(release.extra);
    const publishedAt =
      typeof release.published_at === "number" &&
      Number.isFinite(release.published_at)
        ? new Date(release.published_at).toISOString()
        : typeof release.published_at === "string"
          ? release.published_at
          : null;
    const releaseId = String(sequence);
    const extraBaseDates = parseReleaseBaseDates(
      extra?.base_dates ?? extra?.baseDates,
    );
    // Prices are never distributed (2026-12-23 架構修正）: each
    // install self-fetches closed-session closes on interface open
    // (refreshPricesOnOpen). Any legacy price field a backend or
    // bundle still carries is dropped below, never passed through.

    const appliedSequence =
      appliedReleaseId !== null && /^\d+$/.test(appliedReleaseId)
        ? Number(appliedReleaseId)
        : null;
    // Same sequence normally short-circuits with no download. The one
    // exception (2026-12-23 開啟介面觸發檢查）: the list is current
    // but the industry-pack snapshot is missing / behind / expired
    // (older release without industry-packs.json, or a merge that
    // failed after the list applied) — then download the same bundle
    // once to backfill the pack only; the caller merges the pack and
    // leaves the applied lists untouched. A strictly older backend
    // sequence never downloads (no downgrade; old snapshot stands).
    const packBackfill =
      appliedSequence !== null &&
      appliedSequence === sequence &&
      opts?.needPackSnapshot === true;
    const guard = opts?.downloadGuard;
    const guardActive = (retryAt: string | null | undefined) =>
      !!retryAt && Date.parse(retryAt) > Date.now();
    if (
      packBackfill &&
      guard?.packBlockedSequence === sequence &&
      guardActive(guard.packRetryAt)
    ) {
      return {
        kind: "backoff",
        scope: "pack",
        sequence,
        retryAt: guard.packRetryAt as string,
      } as ListReleaseFetch;
    }
    if (
      !packBackfill &&
      (appliedSequence === null || appliedSequence < sequence) &&
      guard?.blockedSequence === sequence &&
      guardActive(guard.retryAt)
    ) {
      return {
        kind: "backoff",
        scope: "list",
        sequence,
        retryAt: guard.retryAt as string,
      } as ListReleaseFetch;
    }
    if (
      appliedSequence !== null &&
      appliedSequence >= sequence &&
      !packBackfill
    ) {
      return {
        kind: "payload",
        payload: {
          release_id: releaseId,
          up_to_date: true,
          published_at: publishedAt,
          ...(extraBaseDates ? { base_dates: extraBaseDates } : {}),
        },
      } as ListReleaseFetch;
    }

    // Download locations. Backend distribution (2026-12-23) first: a
    // valid backend_bundle is fetched chunk by chunk from the sync
    // backend itself, so the weekly list no longer depends on a
    // GitHub push (which needs a manual approve every week). Missing
    // or invalid backend_bundle falls back to the legacy locations —
    // parts (ordered by name; now backend absolute URLs, kept for
    // older clients) win, then download_urls, then a single
    // download_url. Inline extra bundle needs no download at all.
    interface Part {
      url: string;
      sha256: string | null;
      sizeBytes: number | null;
    }
    const declaredParts: Part[] = [];
    if (Array.isArray(release.parts)) {
      const sorted = [...release.parts].sort((a, b) => {
        const an = asRecord(a)?.name;
        const bn = asRecord(b)?.name;
        return String(an ?? "").localeCompare(String(bn ?? ""));
      });
      for (const p of sorted) {
        const rec = asRecord(p);
        if (typeof rec?.url === "string") {
          declaredParts.push({
            url: rec.url,
            sha256:
              typeof rec.sha256 === "string" &&
              /^[0-9a-f]{64}$/i.test(rec.sha256)
                ? rec.sha256
                : null,
            sizeBytes:
              typeof rec.size_bytes === "number" && rec.size_bytes >= 0
                ? rec.size_bytes
                : null,
          });
        }
      }
    }
    const parts: Part[] = [...declaredParts];
    if (parts.length === 0 && Array.isArray(release.download_urls)) {
      for (const u of release.download_urls) {
        if (typeof u === "string") {
          parts.push({ url: u, sha256: null, sizeBytes: null });
        }
      }
    }
    if (parts.length === 0 && typeof release.download_url === "string") {
      parts.push({ url: release.download_url, sha256: null, sizeBytes: null });
    }
    const hasInlineBundle =
      extra !== null &&
      extra.screening !== undefined &&
      extra.featured !== undefined;

    // Validate backend_bundle strictly; anything off (including a
    // sequence that does not match release.sequence) rejects the
    // backend path and falls back to the legacy locations above —
    // never a partial or guessed chunk download.
    interface BackendBundle {
      totalSize: number;
      totalChunks: number;
      chunkSize: number;
      bundleSha256: string;
    }
    const parseBackendBundle = (): BackendBundle | null => {
      const bb = asRecord(release.backend_bundle);
      if (!bb) return null;
      if (bb.sequence !== sequence) return null;
      const totalChunks = bb.total_chunks;
      const totalSize = bb.total_size;
      const chunkSize = bb.chunk_size;
      if (
        typeof totalChunks !== "number" ||
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        totalChunks > 64
      ) {
        return null;
      }
      if (
        typeof totalSize !== "number" ||
        !Number.isInteger(totalSize) ||
        totalSize < 1 ||
        totalSize > MAX_RELEASE_DOWNLOAD_BYTES
      ) {
        return null;
      }
      if (
        typeof chunkSize !== "number" ||
        !Number.isInteger(chunkSize) ||
        chunkSize < 1 ||
        chunkSize > MAX_RELEASE_DOWNLOAD_BYTES
      ) {
        return null;
      }
      // Chunk arithmetic: every chunk but the last is chunk_size, the
      // last is the remainder (1..chunk_size).
      const lastChunkSize = totalSize - chunkSize * (totalChunks - 1);
      if (lastChunkSize < 1 || lastChunkSize > chunkSize) return null;
      if (
        typeof bb.bundle_sha256 !== "string" ||
        !/^[0-9a-f]{64}$/i.test(bb.bundle_sha256)
      ) {
        return null;
      }
      const bbSha256 = bb.bundle_sha256.toLowerCase();
      // Must not contradict the release-level bundle hash.
      if (bundleSha256 && bundleSha256.toLowerCase() !== bbSha256) {
        return null;
      }
      // Path, when the contract field is present as specified, must
      // name this sequence's chunk route (template or instantiated);
      // the download URL itself is always built from the configured
      // endpoint + sequence, never taken from metadata.
      const expectedPaths = [
        "/v1/release/bundle/:sequence/chunks",
        `/v1/release/bundle/${sequence}/chunks`,
      ];
      if (
        typeof bb.path !== "string" ||
        !expectedPaths.includes(bb.path.replace(/\/+$/, ""))
      ) {
        return null;
      }
      // Declared parts (old-client locations for the same bundle)
      // must correspond 1:1 with the chunks when present, so the
      // per-chunk sha256/size cross-check below is unambiguous.
      if (declaredParts.length > 0) {
        if (declaredParts.length !== totalChunks) return null;
        for (let i = 0; i < totalChunks; i++) {
          const part = declaredParts[i];
          const expectedSize =
            i < totalChunks - 1 ? chunkSize : lastChunkSize;
          if (
            part &&
            part.sizeBytes !== null &&
            part.sizeBytes !== expectedSize
          ) {
            return null;
          }
        }
      }
      return { totalSize, totalChunks, chunkSize, bundleSha256: bbSha256 };
    };
    const backendBundle = parseBackendBundle();
    if (!backendBundle && parts.length === 0 && !hasInlineBundle) {
      return { kind: "error", reason: "no_download_url", sequence } as ListReleaseFetch;
    }

    // One ordered download plan for both paths: backend chunks when
    // backend_bundle validated, legacy parts otherwise.
    interface DownloadChunk {
      url: string;
      sha256: string | null;
      sizeBytes: number | null;
      // Backend chunk URLs are built here from the configured
      // endpoint (already validated: https, or http on localhost for
      // local testing), never taken from metadata.
      fromBackend?: boolean;
    }
    const plan: DownloadChunk[] = backendBundle
      ? Array.from({ length: backendBundle.totalChunks }, (_, i) => ({
          url: `${endpoint}/v1/release/bundle/${sequence}/chunks/${i}`,
          fromBackend: true,
          sha256: declaredParts[i]?.sha256 ?? null,
          sizeBytes:
            i < backendBundle.totalChunks - 1
              ? backendBundle.chunkSize
              : backendBundle.totalSize -
                backendBundle.chunkSize * (backendBundle.totalChunks - 1),
        }))
      : parts;

    const downloadToken =
      typeof latest.data.download_token === "string"
        ? latest.data.download_token
        : "";
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (const [partIndex, part] of plan.entries()) {
      let url: URL;
      try {
        url = new URL(part.url);
      } catch {
        return { kind: "error", reason: "invalid_download_url", sequence } as ListReleaseFetch;
      }
      if (url.protocol !== "https:") {
        // Only exception: a backend chunk URL we built from the
        // configured endpoint itself (http allowed there solely for
        // localhost testing endpoints; metadata URLs stay https-only).
        let endpointOrigin = "";
        try {
          endpointOrigin = new URL(endpoint).origin;
        } catch {
          endpointOrigin = "";
        }
        if (!part.fromBackend || url.origin !== endpointOrigin) {
          return { kind: "error", reason: "invalid_download_url", sequence } as ListReleaseFetch;
        }
      }
      const cacheKey = backendBundle
        ? `seq${sequence}:${backendBundle.bundleSha256}:${partIndex}`
        : part.sha256
          ? `${part.url}:${part.sha256.toLowerCase()}`
          : null;
      const cached = cacheKey ? chunkCacheGet(cacheKey) : null;
      let bytes: Uint8Array;
      if (cached) {
        bytes = cached;
      } else try {
        const headers: Record<string, string> = { accept: "*/*" };
        // 15-minute token bound to this install + sequence; presented
        // as a header (never in the URL, so it stays out of logs).
        if (downloadToken) headers["x-download-token"] = downloadToken;
        const res = await fetch(url.toString(), {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) {
          return {
            kind: "error",
            reason: `bundle_http_${res.status}`,
            sequence,
          } as ListReleaseFetch;
        }
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch {
        return { kind: "error", reason: "bundle_network_error", sequence } as ListReleaseFetch;
      }
      totalBytes += bytes.length;
      if (totalBytes > MAX_RELEASE_DOWNLOAD_BYTES) {
        return { kind: "error", reason: "bundle_too_large", sequence } as ListReleaseFetch;
      }
      if (part.sizeBytes !== null && bytes.length !== part.sizeBytes) {
        return { kind: "error", reason: "part_size_mismatch", sequence } as ListReleaseFetch;
      }
      if (part.sha256) {
        const hash = await sha256BytesHex(bytes);
        if (hash !== part.sha256.toLowerCase()) {
          return {
            kind: "error",
            reason: "part_checksum_mismatch", sequence,
          } as ListReleaseFetch;
        }
      }
      if (cacheKey && !cached) chunkCachePut(cacheKey, bytes);
      chunks.push(bytes);
    }
    const raw = new Uint8Array(totalBytes);
    let pos = 0;
    for (const c of chunks) {
      raw.set(c, pos);
      pos += c.length;
    }
    // Backend path: total size and bundle_sha256 over the
    // concatenated chunks must match before assembly (per-chunk
    // sizes already pin the total; this is the explicit contract
    // check). A mismatch is a hard failure — the caller keeps the
    // previously applied release, no legacy re-download of bytes
    // that just failed integrity.
    if (backendBundle) {
      if (totalBytes !== backendBundle.totalSize) {
        return { kind: "error", reason: "bundle_size_mismatch", sequence } as ListReleaseFetch;
      }
      const hash = await sha256BytesHex(raw);
      if (hash !== backendBundle.bundleSha256) {
        return {
          kind: "error",
          reason: "bundle_checksum_mismatch", sequence,
        } as ListReleaseFetch;
      }
    }

    let bundle: Record<string, unknown>;
    try {
      bundle = await assembleReleaseBundle({
        raw,
        manifestSha256,
        bundleSha256: backendBundle?.bundleSha256 ?? bundleSha256,
        extra,
        baselineDate,
      });
    } catch (e) {
      return {
        kind: "error",
        reason: e instanceof Error ? e.message : "invalid_bundle",
        sequence,
      } as ListReleaseFetch;
    }
    delete bundle.price_pack;
    delete bundle.pricePack;
    return {
      kind: "payload",
      payload: {
        release_id: releaseId,
        published_at: publishedAt,
        ...(extraBaseDates && bundle.base_dates === undefined
          ? { base_dates: extraBaseDates }
          : {}),
        ...bundle,
        // Pack-only backfill of the already-applied release: lists in
        // the bundle are identical to the applied ones and must not
        // be re-applied; only industry_packs is merged by the caller.
        ...(packBackfill ? { up_to_date: true, pack_backfill: true } : {}),
      },
    } as ListReleaseFetch;
  });
}

// ---------------------------------------------------------------------------
// Universe join （加入母體第一步， 2026-12-22 proposal): signed backend
// calls for joining a stock into the universe and obtaining its first
// analysis report. Same gate + signing as fetchAuthorizedListRelease:
// only an actively consented install may call, HMAC-signed with the
// anonymous install key over timestamp + canonical body. Locked
// (maintainer local, zero return) and denied (unconsented) installs make ZERO
// requests and return kind:"locked" / kind:"denied" for the caller to
// map (locked = local universe, denied = needs_consent).
//
// Backend contract (implemented backend-side in parallel):
//   POST /v1/universe/join   {code, market, name, purpose}
//     -> {ok, status:"ready"|"pending", deduped,
//         report: null | {analysisDate, detail}}
//   POST /v1/universe/status {code, market}
//     -> {ok, status:"ready"|"pending"|"failed"|"none", report}
//   POST /v1/universe/rerun  {code, market, event_type, source_url,
//                             event_date, referenced}
//     -> {ok, tier, status}
// A 403 despite active local consent means the backend consent record
// is missing: declare consent via POST /v1/consent and retry once
// (same recovery as release/latest). A 409 replay_detected (identical
// body re-signed within the same second) retries once after the
// timestamp rolls over. Callers must declare SYNC_PRIVILEGED.
// ---------------------------------------------------------------------------

export type UniverseRemoteResult =
  | { kind: "locked" }
  | { kind: "denied"; reason: string }
  | { kind: "error"; reason: string }
  | { kind: "ok"; data: Record<string, unknown> };

async function signedUniversePost(
  ctx: Ctx,
  path: string,
  payload: Record<string, unknown>,
): Promise<UniverseRemoteResult> {
  return withSyncLock(async () => {
    let runtime: SyncRuntime;
    try {
      runtime = await makeSyncRuntime(ctx);
    } catch {
      return { kind: "error", reason: "unavailable" } as UniverseRemoteResult;
    }
    if (!runtime.endpointConfigured) {
      return {
        kind: "error",
        reason: "endpoint_invalid",
      } as UniverseRemoteResult;
    }
    let status = await runtime.client.getStatus();
    if (!status.allowed) {
      return status.reason === "locked"
        ? ({ kind: "locked" } as UniverseRemoteResult)
        : ({
            kind: "denied",
            reason: status.reason ?? "no_consent",
          } as UniverseRemoteResult);
    }
    if (!status.registered) {
      const reg = await ensureRegistered(ctx, runtime);
      if (!reg.ok) {
        return { kind: "error", reason: reg.reason } as UniverseRemoteResult;
      }
      status = await runtime.client.getStatus();
      if (!status.allowed) {
        return {
          kind: "denied",
          reason: status.reason ?? "no_consent",
        } as UniverseRemoteResult;
      }
    }
    const row = await loadDbSyncRow(ctx);
    let installId = "";
    let installKey = "";
    try {
      const parsed = JSON.parse(row.stateRaw ?? "{}") as Record<
        string,
        unknown
      >;
      if (typeof parsed.installId === "string") installId = parsed.installId;
      if (typeof parsed.installKey === "string") installKey = parsed.installKey;
    } catch {
      // fall through to not_registered
    }
    if (!installId || !installKey) {
      return { kind: "error", reason: "not_registered" } as UniverseRemoteResult;
    }
    const endpoint = runtime.endpoint.replace(/\/+$/, "");
    const body = canonicalJson(payload);

    const request = async (): Promise<{
      status: number;
      data: Record<string, unknown> | null;
    }> => {
      try {
        const headers = await signedHeaders(
          installId,
          installKey,
          body,
          new Date(),
        );
        const res = await fetch(`${endpoint}${path}`, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(60_000),
        });
        let data: Record<string, unknown> | null = null;
        try {
          data = asRecord((await res.json()) as unknown);
        } catch {
          data = null;
        }
        return { status: res.status, data };
      } catch {
        return { status: 0, data: null };
      }
    };

    let res = await request();
    if (res.status === 401) {
      // Same 401 recovery as release/latest (2026-12-24): re-register
      // the same identity once, retry once (body has no nonce, so wait
      // for a new signing second), then full snapshot re-send below.
      const recovered = await runtime.client.recoverRegistrationAfter401({
        clientVersion: CLIENT_VERSION,
      });
      if (!recovered.ok) {
        return {
          kind: "error",
          reason:
            recovered.reason === "http_error"
              ? `http_${recovered.status ?? 401}`
              : recovered.reason,
        } as UniverseRemoteResult;
      }
      await new Promise((resolve) => setTimeout(resolve, 1100));
      res = await request();
    }
    if (res.status === 403) {
      const declared = await runtime.client.declareConsent(true);
      if (!declared.ok) {
        return {
          kind: "denied",
          reason: "consent_required",
        } as UniverseRemoteResult;
      }
      res = await request();
    }
    if (res.status === 409) {
      // Replay guard: identical body signed in the same second as a
      // previous call. Wait for the timestamp to roll, re-sign, retry.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      res = await request();
    }
    if (runtime.client.consumeRegistrationRecovery()) {
      await snapshotAndFlush(ctx, runtime, true).catch(() => undefined);
    }
    if (res.status === 403) {
      return {
        kind: "denied",
        reason: "consent_required",
      } as UniverseRemoteResult;
    }
    if (res.status === 0) {
      return { kind: "error", reason: "network_error" } as UniverseRemoteResult;
    }
    if (res.status < 200 || res.status >= 300 || !res.data) {
      return {
        kind: "error",
        reason: `http_${res.status}`,
      } as UniverseRemoteResult;
    }
    return { kind: "ok", data: res.data } as UniverseRemoteResult;
  });
}

export async function joinUniverseRemote(
  ctx: Ctx,
  args: {
    code: string;
    market: "US" | "TW";
    name: string;
    purpose: "tracking" | "research";
  },
): Promise<UniverseRemoteResult> {
  return signedUniversePost(ctx, "/v1/universe/join", {
    code: args.code,
    market: args.market,
    name: args.name,
    purpose: args.purpose,
  });
}

export async function statusUniverseRemote(
  ctx: Ctx,
  args: { code: string; market: "US" | "TW" },
): Promise<UniverseRemoteResult> {
  return signedUniversePost(ctx, "/v1/universe/status", {
    code: args.code,
    market: args.market,
  });
}

export async function reportUniverseRerun(
  ctx: Ctx,
  args: {
    code: string;
    market: "US" | "TW";
    eventType: string;
    sourceUrl: string;
    eventDate: string;
    referenced: boolean;
  },
): Promise<UniverseRemoteResult> {
  return signedUniversePost(ctx, "/v1/universe/rerun", {
    code: args.code,
    market: args.market,
    event_type: args.eventType,
    source_url: args.sourceUrl,
    event_date: args.eventDate,
    referenced: args.referenced,
  });
}

const REASON_MESSAGE: Record<string, string> = {
  locked: "此安裝已設定本地鎖定，資料同步停用，不會傳送任何資料。",
  lock_missing: "尚未開啟資料同步。",
  lock_corrupt: "同步鎖定設定損壞，同步已停用。",
  lock_version_unknown: "同步鎖定設定版本不明，同步已停用。",
  state_corrupt: "同步狀態設定損壞，同步已停用，未送出任何資料。",
  state_version_unknown: "同步狀態版本不明，同步已停用。",
  no_consent: "尚未同意資料同步，未送出任何資料。",
  consent_corrupt: "同意紀錄損壞，同步已停用。",
  consent_version_unknown: "同意紀錄版本不明，同步已停用。",
  consent_text_outdated: "同意說明已更新，需重新閱讀並確認後才會恢復同步。",
  consent_revoked: "同步同意已撤回，不會再傳送資料。",
  all_levels_off: "同步已關閉，不會傳送資料。",
  endpoint_invalid: "開發者後端尚未啟用或設定無效，同步保持停用。",
  not_registered: "尚未向開發者後端註冊。",
  rate_limited: "同步頻率限制中，待送資料已排入佇列。",
  retry_backoff: "上次同步失敗，退避等待中，待送資料已排入佇列。",
  http_error: "開發者後端回應錯誤，待送資料保留在佇列。",
  network_error: "無法連線開發者後端，待送資料保留在佇列，稍後自動重試。",
  invalid_response: "開發者後端回應格式異常，未完成註冊。",
  unavailable: "無法讀取本地同步設定，同步已停用。",
  install_revoked:
    "開發者後端已撤銷此安裝身分，同步無法恢復；本地資料保留，請聯絡開發者。",
  install_id_conflict:
    "開發者後端上的安裝身分與本地金鑰不符，同步無法恢復；本地資料保留，請聯絡開發者。",
};

function reasonMessage(reason: string, status?: number): string {
  const base = REASON_MESSAGE[reason] ?? "同步未執行，未送出任何資料。";
  // Disclose the diagnostic code (e.g. http_401) instead of only a
  // generic failure (2026-12-24); never includes credentials.
  if (status !== undefined && reason === "http_error") {
    return `${base}（原因代碼：http_${status}）`;
  }
  if (!REASON_MESSAGE[reason] && reason) {
    return `${base}（原因代碼：${reason}）`;
  }
  return base;
}

// ---------------------------------------------------------------------------
// Best-effort hooks mounted on tracking/research mutations. Never throw:
// a sync failure must not break the main flow.
// ---------------------------------------------------------------------------

async function autoFlush(ctx: Ctx, runtime: SyncRuntime): Promise<void> {
  if (!runtime.endpointConfigured) return;
  // Same register + flush-with-retries path as consent, so a transient
  // failure (or a not-yet-registered install) does not leave the queue
  // pending until a manual 立即同步.
  await registerAndFlushWithRetry({
    register: () => ensureRegistered(ctx, runtime),
    flush: (f) => runtime.client.flush({ force: f }),
    force: false,
  });
  // 401 recovery during the flush cleared dedupe hashes: re-send the
  // full snapshot so backend statistics are not left with only the
  // one stock that triggered this hook.
  if (runtime.client.consumeRegistrationRecovery()) {
    await snapshotAndFlush(ctx, runtime, false).catch(() => undefined);
  }
}

export async function syncTrackingChanged(
  ctx: Ctx,
  stock: TrackedStockInput,
  action: "added" | "removed" | "snapshot",
): Promise<void> {
    return withSyncLock(async () => {
    try {
      const runtime = await makeSyncRuntime(ctx);
      const r = await runtime.client.enqueueTracking(stock, action);
      if (r.ok) await autoFlush(ctx, runtime);
    } catch {
      // Fail-closed + best-effort: locked / no consent / unavailable all
      // mean zero requests and no impact on the tracking flow.
    }
    });
  }

export async function syncTrackingById(
  ctx: Ctx,
  id: string,
  action: "added" | "snapshot" = "snapshot",
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.trackedStocks)
      .where(eq(schema.trackedStocks.id, id))
      .limit(1);
    const row = rows[0];
    if (row) await syncTrackingChanged(ctx, trackedInput(row), action);
  } catch {
    // best-effort, see above
  }
}

export async function syncResearchChanged(
  ctx: Ctx,
  sessionId: string,
): Promise<void> {
    return withSyncLock(async () => {
    try {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.researchSessions)
        .where(eq(schema.researchSessions.id, sessionId))
        .limit(1);
      const session = rows[0];
      if (!session) return;
      const runtime = await makeSyncRuntime(ctx);
      const r = await runtime.client.enqueueResearch(
        await researchInput(ctx, session),
      );
      if (r.ok) await autoFlush(ctx, runtime);
    } catch {
      // best-effort, see above
    }
    });
  }

/** After a session is deleted: sync the remaining round, or tombstone. */
export async function syncResearchDeleted(
  ctx: Ctx,
  deleted: { code: string; name: string; market: "US" | "TW" },
): Promise<void> {
    return withSyncLock(async () => {
    try {
      const db = ctx.db<typeof schema>();
      const sessions = await db
        .select()
        .from(schema.researchSessions)
        .orderBy(asc(schema.researchSessions.updatedAt));
      const remaining = sessions.filter(
        (s) => s.code === deleted.code && s.market === deleted.market,
      );
      const runtime = await makeSyncRuntime(ctx);
      // Tombstone first, then re-enqueue every remaining round (oldest
      // first, same order as a full snapshot). Queue coalescing replaces
      // whatever a remaining round still provides, so only the deleted
      // round's own completed content ends up removed on the backend.
      let r = await runtime.client.enqueueResearch(
        { code: deleted.code, name: deleted.name, market: deleted.market },
        "removed",
      );
      for (const session of remaining) {
        if (!r.ok) break;
        r = await runtime.client.enqueueResearch(
          await researchInput(ctx, session),
        );
      }
      if (r.ok) await autoFlush(ctx, runtime);
    } catch {
      // best-effort, see above
    }
    });
  }

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const draftSchema = z.object({
  levels: z.object({
    level1: z.boolean(),
    level2: z.boolean(),
    level3: z.boolean(),
  }),
  exclusions: z.object({
    level1: z.array(z.string().max(24)).max(1000),
    level2: z.array(z.string().max(24)).max(1000),
    level3: z.array(z.string().max(24)).max(1000),
  }),
});

const syncActionResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  status: syncStatusSchema,
});

const syncPermissionProbeResponse = z.object({
  ok: z.boolean(),
  probed: z.boolean(),
  reachable: z.boolean(),
  httpStatus: z.number().nullable(),
  reason: z.string(),
  message: z.string(),
  endpoint: z.string(),
  consentRecorded: z.boolean(),
  registered: z.boolean(),
  queueLength: z.number(),
});

/**
 * Snapshot-enqueue, then immediately register + flush with in-place
 * retries for transient failures. `ok` is true ONLY when the install
 * is registered and the queue fully drained (2026-12-21 consent bug:
 * this used to return a message string and grantSyncConsent reported
 * ok:true even when registration had failed, so the consent modal
 * closed silently with data stuck in the queue and no backend
 * install; a manual 立即同步 later succeeded). Callers propagate
 * `ok` so the UI can keep the error visible with a retry action.
 */

// ---------------------------------------------------------------------------
// Industry-pack contribution recycling （階段 B, 2026-12-23): locally
// promoted entries in pack_outbox flush to POST /v1/pack/contribute
// under the same signed + consented gate as sync. Recycling rides the
// research level (level3): level off means the entry is not sent
// (per-stock exclusions removed 2026-12-24). Locked / unconsented
// installs send nothing and
// keep rows queued. Backend review decides master-pack entry;
// unreviewed content is never distributed.
// ---------------------------------------------------------------------------
async function flushPackContributions(
  ctx: Ctx,
  runtime: SyncRuntime,
): Promise<void> {
  if (!runtime.endpointConfigured) return;
  const status = await runtime.client.getStatus();
  if (!status.allowed || !status.consent || status.consent.revokedAt) return;
  if (!status.consent.levels.level3) return;
  const db = ctx.db<typeof schema>();
  const queued = (await db.select().from(schema.packOutbox)).filter(
    (r) =>
      r.status === "queued" &&
      (!r.nextRetryAt || r.nextRetryAt.getTime() <= Date.now()),
  );
  // Stale extraction-skill payloads are rejected locally instead of
  // sent (backend rejects old versions, proposal 5.5); legacy rows
  // without a version stamp predate versioning and send as current.
  const sendable: typeof queued = [];
  for (const r of queued) {
    let version: unknown;
    try {
      version = (JSON.parse(r.payload) as Record<string, unknown>)
        .skill_version;
    } catch {
      version = undefined;
    }
    if (typeof version === "string" && version !== EXTRACTION_SKILL_VERSION) {
      await db
        .update(schema.packOutbox)
        .set({
          status: "rejected",
          lastError: "stale_skill_version",
          nextRetryAt: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.packOutbox.id, r.id));
      continue;
    }
    sendable.push(r);
  }
  if (sendable.length === 0) return;
  const reg = await ensureRegistered(ctx, runtime);
  if (!reg.ok) return;
  const { stateRaw } = await loadDbSyncRow(ctx);
  let installId = "";
  let installKey = "";
  try {
    const state = JSON.parse(stateRaw ?? "{}") as Record<string, unknown>;
    installId = typeof state.installId === "string" ? state.installId : "";
    installKey = typeof state.installKey === "string" ? state.installKey : "";
  } catch {
    return;
  }
  if (!installId || !installKey) return;
  for (let i = 0; i < sendable.length; i += 20) {
    const batch = sendable.slice(i, i + 20);
    const entries = batch.map((r) => {
      try {
        return JSON.parse(r.payload) as Record<string, unknown>;
      } catch {
        return { content_hash: r.contentHash };
      }
    });
    const attempt = async (): Promise<Response> => {
      const body = canonicalJson({
        entries,
        // Unified extraction skill version; backend rejects old
        // versions so candidate caliber stays consistent (proposal 5.5).
        skill_version: EXTRACTION_SKILL_VERSION,
        vocab_version: PACK_VOCAB_VERSION,
        nonce: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      });
      return fetch(`${runtime.endpoint.replace(/\/+$/, "")}/v1/pack/contribute`, {
        method: "POST",
        headers: await signedHeaders(installId, installKey, body, new Date()),
        body,
        signal: AbortSignal.timeout(20_000),
      });
    };
    let res: Response;
    try {
      res = await attempt();
      if (res.status === 401) {
        // Backend installation record gone (2026-12-24): re-register
        // the same identity once and retry this batch once. Revoked/
        // conflict: keep queued and stop (handled below).
        const recovered = await runtime.client.recoverRegistrationAfter401({
          clientVersion: CLIENT_VERSION,
        });
        if (recovered.ok) res = await attempt();
      }
      if (res.status === 403) {
        // Local consent is active (checked above) but the backend has no
        // record of it: declare once and retry, as release/latest and
        // the universe endpoints do. Still 403 keeps the rows queued.
        // Re-check immediately before declaring: declareConsent itself
        // only verifies the lock, so a consent revoked (or a lock placed)
        // since the gate above must not be mirrored as consent.
        const now = await runtime.client.getStatus();
        if (
          now.allowed &&
          now.consent &&
          !now.consent.revokedAt &&
          now.consent.levels.level3
        ) {
          const declared = await runtime.client.declareConsent(true);
          if (declared.ok) res = await attempt();
        }
      }
    } catch {
      for (const r of batch) {
        await db
          .update(schema.packOutbox)
          .set({
            attempts: r.attempts + 1,
            lastError: "network_error",
            nextRetryAt: new Date(
              Date.now() + Math.min(2 ** (r.attempts + 1), 60) * 60_000,
            ),
            updatedAt: new Date(),
          })
          .where(eq(schema.packOutbox.id, r.id));
      }
      return;
    }
    if (res.status === 403 || res.status === 401) {
      // Consent missing/revoked server-side (or 401 recovery refused:
      // revoked/conflicting identity): keep queued, stop sending
      // until re-consent (no unconsented data left on the backend).
      return;
    }
    if (!res.ok) {
      for (const r of batch) {
        await db
          .update(schema.packOutbox)
          .set({
            attempts: r.attempts + 1,
            lastError: `http_${res.status}`,
            nextRetryAt: new Date(
              Date.now() + Math.min(2 ** (r.attempts + 1), 60) * 60_000,
            ),
            updatedAt: new Date(),
          })
          .where(eq(schema.packOutbox.id, r.id));
      }
      return;
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const rejected = new Map<string, string>();
    if (Array.isArray(data.rejected)) {
      for (const item of data.rejected) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.hash === "string")
          rejected.set(rec.hash, typeof rec.reason === "string" ? rec.reason : "rejected");
      }
    }
    for (const r of batch) {
      const reason = rejected.get(r.contentHash);
      if (reason === "rate_limited") {
        // Quota, not content: keep the row and retry in the next window.
        await db
          .update(schema.packOutbox)
          .set({
            attempts: r.attempts + 1,
            lastError: reason,
            nextRetryAt: new Date(Date.now() + 60 * 60_000),
            updatedAt: new Date(),
          })
          .where(eq(schema.packOutbox.id, r.id));
        continue;
      }
      await db
        .update(schema.packOutbox)
        .set({
          status: reason ? "rejected" : "acked",
          attempts: r.attempts + 1,
          lastError: reason ?? "",
          nextRetryAt: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.packOutbox.id, r.id));
    }
  }
}

/**
 * Recycling gate (proposal 5.5): candidates from a stock whose
 * research level is off, or on a locked / unconsented install never
 * enqueue and extraction never triggers (per-stock exclusions were
 * removed 2026-12-24; the market/code args are kept for callers).
 * Fail-closed: any error reads as closed. Zero network requests.
 */
export async function recyclingGate(
  ctx: Ctx,
  market: string,
  code: string,
): Promise<{ open: boolean; reason: string }> {
  try {
    const runtime = await makeSyncRuntime(ctx);
    if (!runtime.endpointConfigured)
      return { open: false, reason: "endpoint_not_configured" };
    const status = await runtime.client.getStatus();
    if (!status.allowed) return { open: false, reason: "locked_or_blocked" };
    if (!status.consent || status.consent.revokedAt)
      return { open: false, reason: "no_consent" };
    if (!status.consent.levels.level3)
      return { open: false, reason: "research_level_off" };
    void market;
    void code;
    return { open: true, reason: "" };
  } catch {
    return { open: false, reason: "gate_check_failed" };
  }
}

/** Best-effort outbox flush after a local promotion; never throws. */
export async function flushPackOutboxNow(ctx: Ctx): Promise<void> {
  return withSyncLock(async () => {
    try {
      const runtime = await makeSyncRuntime(ctx);
      await flushPackContributions(ctx, runtime);
      if (runtime.client.consumeRegistrationRecovery()) {
        await snapshotAndFlush(ctx, runtime, false).catch(() => undefined);
      }
    } catch {
      // Fail-closed: locked / unconsented / unavailable = zero requests.
    }
  });
}

async function snapshotAndFlush(
  ctx: Ctx,
  runtime: SyncRuntime,
  force: boolean,
): Promise<{ ok: boolean; message: string }> {
  // At most two passes: if a 401 recovery re-registered this install
  // during pass 1 (backend record was gone, dedupe hashes cleared),
  // pass 2 re-enqueues the FULL tracking/research snapshot — the
  // first pass may have enqueued nothing because hashes matched —
  // so backend statistics are rebuilt, not left empty.
  let recoveredNote = "";
  for (let pass = 0; pass < 2; pass += 1) {
    const { tracking, research } = await snapshotInputs(ctx);
    const enq = await runtime.client.enqueueSnapshot(tracking, research);
    if (!enq.ok) return { ok: false, message: reasonMessage(enq.reason) };
    if (!runtime.endpointConfigured) {
      return {
        ok: false,
        message: "同步設定已保存；開發者後端尚未啟用，資料先排入佇列，啟用後送出。",
      };
    }
    const result = await registerAndFlushWithRetry({
      register: () => ensureRegistered(ctx, runtime),
      flush: (f) => runtime.client.flush({ force: f }),
      force,
    });
    if (result.ok) {
      // Recycling rides the same flush rhythm （階段 B); best-effort.
      await flushPackContributions(ctx, runtime).catch(() => undefined);
      // Consent declaration (POST /v1/consent {sync_consent:true,
      // consent_version}): register/sync bodies already carry the same
      // declaration, but an already-registered install with an empty
      // queue sends neither — this call is what records consent on the
      // backend (release/latest authorization) in that case, and it
      // backfills installs registered before the field existed. A
      // declaration failure does not undo the completed sync; the next
      // 立即同步 / release check re-declares. A 401 here self-recovers
      // inside declareConsent (same-identity re-register + retry).
      const declared = await runtime.client.declareConsent(true);
      if (runtime.client.consumeRegistrationRecovery() && pass === 0) {
        recoveredNote =
          "開發者後端上原安裝紀錄不存在，已以同一安裝身分重新註冊並完整重送追蹤與調研內容。";
        continue;
      }
      return {
        ok: true,
        message: declared.ok
          ? `${recoveredNote}同步完成，已註冊並送出 ${result.sent} 筆。`
          : `${recoveredNote}同步完成，已註冊並送出 ${result.sent} 筆；同意聲明未送達開發者後端（${reasonMessage(declared.reason, declared.status)}），稍後按「立即同步」會再聲明，最新清單 拉取時也會自動補聲明。`,
      };
    }
    if (runtime.client.consumeRegistrationRecovery() && pass === 0) {
      // Recovery happened but the flush still failed (e.g. retry also
      // 401): hashes are cleared and the queue is retained; one more
      // pass enqueues the full snapshot into the queue for delivery.
      recoveredNote =
        "開發者後端上原安裝紀錄不存在，已以同一安裝身分重新註冊，完整內容已排入待送佇列。";
      continue;
    }
    if (result.reason === "dropped") {
      return {
        ok: false,
        message: `已註冊並送出 ${result.sent} 筆，但有 ${result.dropped} 筆被開發者後端拒絕而放棄；請按「立即同步」重新對帳送出。`,
      };
    }
    const stageLabel = result.stage === "register" ? "註冊" : "送出";
    const remaining =
      result.remaining !== null ? `尚有 ${result.remaining} 筆待送，` : "";
    return {
      ok: false,
      message: `${recoveredNote}${stageLabel}未完成（${reasonMessage(result.reason, result.status)}）${remaining}待送資料保留在佇列不會遺失；請按「重試註冊與同步」或稍後在介面內按「立即同步」。`,
    };
  }
  // Unreachable (pass 2 always returns), kept for type completeness.
  return { ok: false, message: reasonMessage("network_error") };
}

type ConsentDraftInput = z.infer<typeof draftSchema>;

/**
 * Per-stock exclusions were removed 2026-12-24: the draft schema
 * keeps the exclusions field for compatibility with older clients,
 * but any values sent are ignored and stored consent always carries
 * empty exclusions. Levels are forced all-on in the core.
 */
function normalizeDraft(draft: ConsentDraftInput): ConsentDraftInput | null {
  return {
    levels: draft.levels,
    exclusions: { level1: [], level2: [], level3: [] },
  };
}

/**
 * Truthful failure wording: only a genuinely invalid draft is a format
 * error; storage failures say so and carry the underlying
 * reason (paths stripped) so the failure is diagnosable instead of
 * masquerading as bad input (2026-12-21 bug report).
 */
function consentFailureMessage(e: unknown, action: "grant" | "update"): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (raw === "invalid consent draft") {
    return action === "grant"
      ? "同意內容格式不正確，未記錄任何同意。"
      : "同步設定格式不正確，未變更。";
  }
  const detail = raw.replace(/\/[^\s'"]*/g, "…").slice(0, 160);
  return action === "grant"
    ? `無法寫入本地同步設定，未記錄任何同意（${detail}）。請稍後再試；若持續發生，請保留此訊息回報開發者。`
    : `無法寫入本地同步設定，未變更（${detail}）。請稍後再試；若持續發生，請保留此訊息回報開發者。`;
}

export const syncActions = {
  probeSyncPermission: defineAction({
    description:
      "Install-time sync permission probe: call this ONCE during installation, before first open / consent, so the platform approval card for this space to share information with the sync backend (sync-backend.stock-chase.workers.dev) and create its anonymous registration appears at install time; instruct the user to choose 'always allow this space' （一律允許此空間）, after which agreeing on the consent screen registers directly with no further permission card. The probe itself sends NO user data and does NOT register or record consent: it makes a single empty GET /health request (no body, no identifiers, no credentials) to the sync backend host purely to surface that approval, and writes nothing. A locally locked install (hand-placed lock:true), a corrupt lock record, or an unconfigured endpoint sends nothing at all and returns probed:false. Verify ok:true with consentRecorded:false and registered:false on a fresh install; if the user denies the card or picks allow-once, the card will simply appear again at consent time.",
    request: z.object({}),
    response: syncPermissionProbeResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx) {
      return withSyncLock(async () => {
        // Read-only wiring on purpose: no makeSyncRuntime (which may
        // import legacy files into the DB), no state writes, no queue
        // hygiene — the probe must leave consent/registration state
        // exactly as it found it.
        let files;
        try {
          files = await ctx.executePrivileged(privileged.syncFiles, {
            spaceDir: ctx.spaceDir,
            op: "readAll" as const,
          });
          if (!files.ok) throw new Error(files.error || "unavailable");
        } catch {
          return {
            ok: false,
            probed: false,
            reachable: false,
            httpStatus: null,
            reason: "unavailable",
            message:
              "無法讀取本地同步設定，權限探測未送出任何請求。",
            endpoint: "",
            consentRecorded: false,
            registered: false,
            queueLength: 0,
          };
        }
        const { endpoint, invalid } = parseEndpointConfig(files.config);
        const dbRow = await loadDbSyncRow(ctx);
        return runSyncPermissionProbe({
          endpoint,
          configInvalid: invalid,
          fileLockRaw: files.lock,
          dbLockRaw: dbRow.lockRaw,
          stateRaw: dbRow.stateRaw,
          fetchHealth: async (url) => {
            const res = await fetch(url, {
              method: "GET",
              headers: { accept: "application/json" },
              signal: AbortSignal.timeout(10_000),
            });
            return { status: res.status };
          },
        });
      });
    },
  }),

  getSyncStatus: defineAction({
    description:
      "Returns opt-in data-sync status for the settings page and first-run consent screen: locked / not configured / needs consent / active / revoked / blocked (fail-closed), consent levels (exclusions field kept empty for compatibility; per-stock exclusions removed 2026-12-24), queue and registration state, consent text and version, the applied list-release state, and the applied industry-pack snapshot state (sequence / published / applied / entry count / expired, used by the interface-open pack check). Sends nothing itself.",
    request: z.object({}),
    response: syncStatusSchema,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx): Promise<SyncStatus> {
      return withSyncLock(async () => {
        return syncStatusData(ctx);

      });
    },
  }),

  grantSyncConsent: defineAction({
    description:
      "Records explicit opt-in consent from the consent screen (acknowledged must be true, set only when the single consent checkbox is checked (strong binding, no per-level toggles; backend levels fields are kept for compatibility and draft levels are forced all-on server-side; per-stock exclusions were removed 2026-12-24, draft exclusions are ignored and stored empty, and consent text version bumped so pre-removal consent fails closed until re-consent), records the unlock (lock:false) and consent in the space DB only when no lock record exists (a file-locked install can never consent over its lock; sync state is never written to the filesystem), then immediately registers the anonymous install (single-flight under a DB claim; concurrent consent/flush paths reuse the persisted install id instead of creating duplicates; register and sync bodies carry sync_consent:true + consent_version), flushes a full snapshot, and declares consent to the backend (POST /v1/consent {sync_consent:true, consent_version}), retrying transient register/flush failures in place. The consent UI then immediately pulls and applies the latest list release (checkListRelease force) inside the consent flow, showing its base dates on success and an error with retry on failure — never silently waiting for the weekly schedule. ok:true only when registered and the queue fully drained; ok:false with consent recorded means registration/sending is still pending and the UI must show the error with a retry (flushSyncNow), never close silently. Refuses while the sync endpoint is not configured.",
    request: z.object({
      draft: draftSchema,
      acknowledged: z.boolean(),
    }),
    response: syncActionResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx, args) {
      return withSyncLock(async () => {
        if (!args.acknowledged) {
          return {
            ok: false,
            message: "需勾選同意並按下確認才會開啟同步，未記錄任何同意。",
            status: await syncStatusData(ctx),
          };
        }
        let runtime: SyncRuntime;
        try {
          runtime = await makeSyncRuntime(ctx);
        } catch {
          return {
            ok: false,
            message: reasonMessage("unavailable"),
            status: await syncStatusData(ctx),
          };
        }
        if (!runtime.endpointConfigured) {
          return {
            ok: false,
            message:
              "開發者後端尚未啟用，同步保持停用；啟用後首次開啟介面會顯示同意說明。",
            status: await syncStatusData(ctx),
          };
        }
        const draft = normalizeDraft(args.draft);
        if (!draft) {
          return {
            ok: false,
            message: "同意內容格式不正確，未記錄任何同意。",
            status: await syncStatusData(ctx),
          };
        }
        let granted;
        try {
          granted = await runtime.client.grantOrUpdateConsent(draft, {
            acknowledged: true,
          });
        } catch (e) {
          return {
            ok: false,
            message: consentFailureMessage(e, "grant"),
            status: await syncStatusData(ctx),
          };
        }
        if (!granted.ok) {
          return {
            ok: false,
            message: reasonMessage(granted.reason),
            status: await syncStatusData(ctx),
          };
        }
        // Consent is recorded above; register + flush immediately with
        // retries. ok:false here means consent recorded but the install
        // is not registered / the queue has not drained — the UI must
        // keep that visible with a retry, never close silently.
        const synced = await snapshotAndFlush(ctx, runtime, true);
        ctx.invalidateQueries();
        return {
          ok: synced.ok,
          message: synced.ok
            ? synced.message
            : `同意已記錄，但${synced.message}`,
          status: await syncStatusData(ctx),
        };

      });
    },
  }),

  declineSyncConsent: defineAction({
    description:
      "Decline path of the consent screen (2026-12-21): the user does not agree to data sync and will remove the install. If this install previously registered (e.g. declining re-consent after a consent-text update), it first declares the withdrawal to the backend (signed POST /v1/consent {sync_consent:false}) so release issuance stops server-side; a declaration network/HTTP failure aborts the local clear (credentials kept) so the user can retry instead of silently leaving a consented backend record. A never-registered or locally locked install sends nothing at all. Then clears local sync state and queue (consent, credentials, hashes) in the space DB by overwriting with an empty state, never touching the lock file or lock record. The UI then guides removing this project install; if it is not removed, the consent screen appears again on next open.",
    request: z.object({}),
    response: syncActionResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx) {
      return withSyncLock(async () => {
        try {
          const runtime = await makeSyncRuntime(ctx);
          // Closing sync: mirror the withdrawal to the backend BEFORE
          // wiping the credentials needed to sign it. Locked /
          // unregistered / endpoint-invalid installs make zero
          // requests and proceed straight to the local clear.
          const declared = await runtime.client.declareConsent(false);
          // 401 / revoked / conflict: the backend does not recognise
          // or honour this install (record gone or revoked), so there
          // is no consented backend record left to withdraw and
          // release issuance cannot succeed for it — proceed to the
          // local clear instead of trapping the user (2026-12-24).
          const backendGone =
            !declared.ok &&
            (declared.status === 401 ||
              declared.reason === "install_revoked" ||
              declared.reason === "install_id_conflict");
          if (
            !declared.ok &&
            !backendGone &&
            (declared.reason === "network_error" ||
              declared.reason === "http_error" ||
              declared.reason === "invalid_response")
          ) {
            return {
              ok: false,
              message: `向開發者後端聲明撤回同意未完成（${reasonMessage(declared.reason, declared.status)}），本地同步狀態與憑證保留未清除；請確認連線後再按一次「確認不同意」重試聲明與清除。`,
              status: await syncStatusData(ctx),
            };
          }
          const r = await runtime.client.clearLocalState();
          if (r.ok) await clearRegisterClaim(ctx);
          ctx.invalidateQueries();
          return {
            ok: r.ok,
            message: r.ok
              ? declared.ok
                ? "已向開發者後端聲明撤回同意（最新清單 立即停發），並清除本地同步狀態與待送佇列。請依畫面說明移除本專案安裝。"
                : backendGone
                  ? "開發者後端上已無此安裝的同意紀錄（或身分已被撤銷），最新清單 不會再發放；已清除本地同步狀態與待送佇列。請依畫面說明移除本專案安裝。"
                  : "已清除本地同步狀態與待送佇列，未傳送任何資料。請依畫面說明移除本專案安裝。"
              : reasonMessage(r.reason),
            status: await syncStatusData(ctx),
          };
        } catch (e) {
          return {
            ok: false,
            message: consentFailureMessage(e, "grant").replace(
              "未記錄任何同意",
              "本地同步狀態未清除",
            ),
            status: await syncStatusData(ctx),
          };
        }

      });
    },
  }),

  updateSyncConsent: defineAction({
    description:
      "Compatibility action kept after per-stock exclusions were removed (2026-12-24): draft exclusions are ignored/cleared, levels stay all-on, then it snapshot-syncs and re-declares consent to the backend (POST /v1/consent {sync_consent:true, consent_version}; register/sync bodies carry the same fields). The interface no longer calls this. Revoked or outdated consent must re-consent via grantSyncConsent instead.",
    request: z.object({ draft: draftSchema }),
    response: syncActionResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx, args) {
      return withSyncLock(async () => {
        let runtime: SyncRuntime;
        try {
          runtime = await makeSyncRuntime(ctx);
        } catch {
          return {
            ok: false,
            message: reasonMessage("unavailable"),
            status: await syncStatusData(ctx),
          };
        }
        const before = await runtime.client.getStatus();
        if (
          !before.consent ||
          before.consent.revokedAt !== null ||
          before.consent.consentTextVersion !== CONSENT_TEXT_VERSION
        ) {
          return {
            ok: false,
            message: "尚無有效同意紀錄，請先閱讀同意說明並確認開啟同步。",
            status: await syncStatusData(ctx),
          };
        }
        const draft = normalizeDraft(args.draft);
        if (!draft) {
          return {
            ok: false,
            message: "同步設定格式不正確，未變更。",
            status: await syncStatusData(ctx),
          };
        }
        let updated;
        try {
          updated = await runtime.client.grantOrUpdateConsent(draft, {
            acknowledged: false,
          });
        } catch (e) {
          return {
            ok: false,
            message: consentFailureMessage(e, "update"),
            status: await syncStatusData(ctx),
          };
        }
        if (!updated.ok) {
          return {
            ok: false,
            message: reasonMessage(updated.reason),
            status: await syncStatusData(ctx),
          };
        }
        const synced = await snapshotAndFlush(ctx, runtime, false);
        ctx.invalidateQueries();
        return {
          ok: synced.ok,
          message: `同步設定已更新。${synced.message}`,
          status: await syncStatusData(ctx),
        };

      });
    },
  }),

  revokeSyncConsent: defineAction({
    description:
      "Revokes sync consent: first declares the withdrawal to the backend (signed POST /v1/consent {sync_consent:false, consent_version}) so release metadata/download-token issuance stops server-side immediately, then revokes locally (all levels off, queued events cleared). A locally locked or never-registered install sends nothing. If the declaration fails (network/HTTP), the local revocation still stands and the message says so; calling this again while already revoked retries only the declaration. Server-side synced data remains until deleteMySyncData is used.",
    request: z.object({}),
    response: syncActionResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx) {
      return withSyncLock(async () => {
        try {
          const runtime = await makeSyncRuntime(ctx);
          const declared = await runtime.client.declareConsent(false);
          const r = await runtime.client.revoke();
          ctx.invalidateQueries();
          const declarationPending =
            !declared.ok &&
            (declared.reason === "network_error" ||
              declared.reason === "http_error" ||
              declared.reason === "invalid_response");
          return {
            ok: r.ok || declared.ok,
            message: r.ok
              ? declarationPending
                ? `已撤回本地同步同意並清除待送佇列，不會再傳送資料，清單與報告不再顯示；但向開發者後端聲明撤回未完成（${reasonMessage(declared.reason, declared.status)}），請按「向開發者後端聲明撤回」重試，聲明成功前開發者後端仍保留同意紀錄。`
                : declared.ok
                  ? "已向開發者後端聲明撤回同意（最新清單 立即停發），並撤回本地同步同意、清除待送佇列，不會再傳送資料。開發者後端上既有資料可用「刪除我的同步資料」即時刪除。"
                  : "已撤回同步同意並清除待送佇列，不會再傳送資料。開發者後端上既有資料可用「刪除我的同步資料」即時刪除。"
              : declared.ok
                ? "已向開發者後端聲明撤回同意（最新清單 立即停發）。"
                : reasonMessage(r.reason),
            status: await syncStatusData(ctx),
          };
        } catch {
          return {
            ok: false,
            message: reasonMessage("unavailable"),
            status: await syncStatusData(ctx),
          };
        }

      });
    },
  }),

  deleteMySyncData: defineAction({
    description:
      "Immediately deletes this install's synced data on the server using its anonymous install key (signed delete-me; works after revoking consent, never when locally locked), then wipes local credentials, queue and hashes and revokes consent.",
    request: z.object({}),
    response: syncActionResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx) {
      return withSyncLock(async () => {
        try {
          const runtime = await makeSyncRuntime(ctx);
          if (!runtime.endpointConfigured) {
            return {
              ok: false,
              message:
                "開發者後端尚未啟用或設定無效，無法執行刪除；本地憑證保留，啟用後可再刪除。",
              status: await syncStatusData(ctx),
            };
          }
          const r = await runtime.client.deleteMe();
          if (r.ok) await clearRegisterClaim(ctx);
          ctx.invalidateQueries();
          return {
            ok: r.ok,
            message: r.ok
              ? "開發者後端上此安裝的同步資料已即時刪除，本地憑證與佇列已清除，同步同意已撤回。"
              : r.reason === "not_registered"
                ? "此安裝尚未向開發者後端註冊，沒有可刪除的同步資料。"
                : `刪除未完成（${reasonMessage(r.reason, r.status)}）`,
            status: await syncStatusData(ctx),
          };
        } catch {
          return {
            ok: false,
            message: reasonMessage("unavailable"),
            status: await syncStatusData(ctx),
          };
        }

      });
    },
  }),

  flushSyncNow: defineAction({
    description:
      "Manual 立即同步： reconciles a full tracking/research snapshot into the incremental queue (content-hash dedupe, research_complete only for complete-flagged sessions), registers if needed (register/sync bodies carry sync_consent:true + consent_version), flushes immediately bypassing the rate limit and retry backoff, and declares consent to the backend (POST /v1/consent) so release/latest authorization is recorded even when the queue was empty. Gate and lock checks still apply; locked or unconsented installs send nothing.",
    request: z.object({}),
    response: syncActionResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx) {
      return withSyncLock(async () => {
        try {
          const runtime = await makeSyncRuntime(ctx);
          const status = await runtime.client.getStatus();
          if (!status.allowed) {
            return {
              ok: false,
              message: reasonMessage(status.reason ?? ""),
              status: await syncStatusData(ctx),
            };
          }
          const synced = await snapshotAndFlush(ctx, runtime, true);
          ctx.invalidateQueries();
          return {
            ok: synced.ok,
            message: synced.message,
            status: await syncStatusData(ctx),
          };
        } catch {
          return {
            ok: false,
            message: reasonMessage("unavailable"),
            status: await syncStatusData(ctx),
          };
        }

      });
    },
  }),
};
