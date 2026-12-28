import {
grantConsent,
isLevelEnabled,
revokeConsent,
updateConsent,
type ConsentDraft,
} from "./consent";
import {
evaluateDeleteGate,
evaluateGate,
isValidEndpoint,
parseLockFile,
parseSyncState,
serializeLockFile,
unlockedLockFile,
} from "./lock";
import {
assertNoSensitiveKeys,
buildResearchCompleteDeleteEvent,
buildResearchCompleteEvent,
buildResearchListDeleteEvent,
buildResearchListEvent,
buildTrackingContentDeleteEvent,
buildTrackingContentEvent,
buildTrackingListEvent,
makeEventFactory,
toWireEvent,
type ResearchInput,
type TrackedStockInput,
} from "./payload";
import { canonicalJson, contentHash, signedHeaders } from "./signing";
import {
CONSENT_TEXT_VERSION,
EVENT_LEVEL,
emptyState,
type BlockReason,
type SyncEvent,
type SyncState,
} from "./types";

export interface FetchResponseLike {
  status: number;
  headers?: { get(name: string): string | null };
  json?: () => Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<FetchResponseLike>;

export interface SyncClientDeps {
  /** Backend base URL, e.g. https://sync.example.workers.dev */
  endpoint: string;
  fetch: FetchLike;
  /** Read the effective lock record fresh on every operation (hand-placed
   *  lock file takes precedence over the DB record); null = none exists. */
  readLockRaw: () => Promise<string | null>;
  /** Persist the lock record (consent flow only, space DB; never
   *  overwrites an existing lock, never writes the filesystem). */
  writeLockRaw?: (raw: string) => Promise<void>;
  /** Read persisted client state (space DB); null = no state yet. */
  loadStateRaw: () => Promise<string | null>;
  saveStateRaw: (raw: string) => Promise<void>;
  now?: () => Date;
  newId?: () => string;
  random?: () => number;
  /** Injectable delay (401-recovery re-sign waits for a new second). */
  sleep?: (ms: number) => Promise<void>;
  config?: Partial<SyncClientConfig>;
}

export interface SyncClientConfig {
  /** Minimum ms between flush attempts (frequency limit). */
  minIntervalMs: number;
  maxBatchEvents: number;
  maxBatchBytes: number;
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  maxQueueEvents: number;
}

const DEFAULT_CONFIG: SyncClientConfig = {
  minIntervalMs: 5 * 60_000,
  maxBatchEvents: 20,
  maxBatchBytes: 512 * 1024,
  maxAttempts: 8,
  baseBackoffMs: 30_000,
  maxBackoffMs: 6 * 60 * 60_000,
  maxQueueEvents: 500,
};

export type OpResult<T = object> =
  | ({ ok: true } & T)
  | {
      ok: false;
      reason:
        | BlockReason
        | "http_error"
        | "network_error"
        | "invalid_response"
        // Backend register verdicts on the EXISTING credentials
        // (2026-12-24 401 recovery): revoked installs and key
        // conflicts are permanent for this identity — never bypassed
        // by minting a new one, and disclosed with these codes.
        | "install_revoked"
        | "install_id_conflict";
      status?: number;
    };

interface Loaded {
  lockRaw: string | null;
  stateRaw: string | null;
  state: SyncState | null;
  gate: ReturnType<typeof evaluateGate>;
}

/**
 * In-process operation lock: serializes whole sync operations
 * (consent grant, snapshot/flush, tracking/research hooks, status)
 * across the separate SyncClient instances each server action builds.
 * Without it, concurrent actions each snapshot state with
 * installId=null and every one POSTs /v1/register, creating duplicate
 * backend installs (2026-12-21: one consent produced 3 installs, only
 * one of which ever synced). The DB registration claim below covers
 * the cross-process case; this lock covers read-modify-write of the
 * persisted state within one process.
 */
export function createOperationLock(): <T>(
  fn: () => Promise<T>,
) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    // Keep the chain alive after a failure; the caller still sees it.
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * Atomic registration claim persisted beside the sync state (space DB
 * in the artifact). tryClaim must be a compare-and-set: it succeeds
 * for exactly one caller until the claim is cleared or expires
 * (ttlMs), so a crashed registration cannot wedge sync forever.
 */
export interface RegisterClaimStore {
  tryClaim(token: string, ttlMs: number): Promise<boolean>;
  clearClaim(token: string): Promise<void>;
  /**
   * Heartbeat: extend a live claim. Registration can block far
   * longer than the TTL on the platform permission card (user has
   * not allowed sharing yet); without renewal the claim expires
   * mid-flight and a queued repeat consent registers a duplicate
   * (2026-12-22). The winner renews until it finishes.
   */
  renewClaim?(token: string, ttlMs: number): Promise<void>;
}

export type RegisterResult = OpResult<{
  installId: string;
  alreadyRegistered: boolean;
}>;

/**
 * Idempotent registration across concurrent consent/flush paths and
 * across processes: only the claim winner may POST /v1/register;
 * losers poll the persisted state and reuse the install id the
 * winner saved. An already-persisted install id is always reused —
 * registration never creates a second install for the same state.
 */
export async function ensureRegisteredSingleFlight(
  client: Pick<SyncClient, "getStatus" | "ensureRegistered">,
  claimStore: RegisterClaimStore,
  opts: {
    clientVersion?: string;
    claimTtlMs?: number;
    waitMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    newToken?: () => string;
  } = {},
): Promise<RegisterResult> {
  const claimTtlMs = opts.claimTtlMs ?? 30_000;
  const pollMs = opts.pollMs ?? 250;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.waitMs ?? 40_000);
  for (;;) {
    const status = await client.getStatus();
    if (status.registered && status.installId) {
      return { ok: true, installId: status.installId, alreadyRegistered: true };
    }
    if (!status.allowed) {
      // Gate blocks (locked / no consent / corrupt / ...): delegate so
      // the caller gets the precise reason; this never registers.
      return client.ensureRegistered({ clientVersion: opts.clientVersion });
    }
    const token = (opts.newToken ?? (() => crypto.randomUUID()))();
    if (await claimStore.tryClaim(token, claimTtlMs)) {
      // Renew the claim while registration is in flight so a long
      // permission-card wait cannot expire it and let a queued
      // repeat consent start a second registration.
      const heartbeat = claimStore.renewClaim
        ? setInterval(() => {
            void claimStore.renewClaim!(token, claimTtlMs).catch(
              () => undefined,
            );
          }, Math.max(250, Math.floor(claimTtlMs / 3)))
        : null;
      try {
        // Re-check inside the claim: another process may have
        // registered and released its claim since our status read.
        const inside = await client.getStatus();
        if (inside.registered && inside.installId) {
          return {
            ok: true,
            installId: inside.installId,
            alreadyRegistered: true,
          };
        }
        return await client.ensureRegistered({
          clientVersion: opts.clientVersion,
        });
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        await claimStore.clearClaim(token).catch(() => undefined);
      }
    }
    if (Date.now() >= deadline) {
      // Another registration is still in flight (or its claim has not
      // expired yet): do NOT register a duplicate. The queue persists
      // and the next flush reuses the winner's install id.
      return { ok: false, reason: "network_error" };
    }
    await sleep(pollMs);
  }
}

export type RegisterFlushResult =
  | { ok: true; sent: number; remaining: 0; dropped: number; attempts: number }
  | {
      ok: false;
      stage: "register" | "flush";
      reason: string;
      status?: number;
      sent: number;
      remaining: number | null;
      dropped: number;
      attempts: number;
    };

const RETRYABLE_SYNC_REASONS = new Set([
  "network_error",
  "http_error",
  "invalid_response",
]);

/**
 * Register (if needed) then flush until the queue is empty, retrying
 * transient register/flush failures in place (2026-12-21 consent bug:
 * consent was recorded and the snapshot queued, but the one-shot
 * registration attempt failed — e.g. the platform sharing-approval
 * card had not taken effect yet — and nothing retried, so the install
 * sat unregistered with a pending queue until a manual 立即同步）.
 * Non-retryable gate reasons (locked / no consent / endpoint invalid /
 * rate limited / backoff) return immediately. `ok: true` only when
 * registered AND the queue fully drained with nothing dropped, so
 * callers can never report success while data is still pending.
 * Registration itself stays single-flight/idempotent via the
 * caller-supplied register function (DB claim in the artifact).
 */
export async function registerAndFlushWithRetry(args: {
  register: () => Promise<RegisterResult>;
  flush: (
    force: boolean,
  ) => Promise<
    OpResult<{ sent: number; remaining: number; dropped: number }>
  >;
  force?: boolean;
  /** Total register/flush attempts for transient failures. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
}): Promise<RegisterFlushResult> {
  const maxAttempts = Math.max(1, args.maxAttempts ?? 3);
  const sleep =
    args.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const baseDelay = args.retryDelayMs ?? 1200;
  let sent = 0;
  let dropped = 0;
  let attempts = 0;
  let failures = 0;
  // Bounded loop: each pass registers (no-op once registered) and
  // flushes one batch; a large queue drains batch by batch, transient
  // failures consume the retry budget.
  for (let pass = 0; pass < 50; pass += 1) {
    attempts += 1;
    const reg = await args.register();
    if (!reg.ok) {
      failures += 1;
      if (RETRYABLE_SYNC_REASONS.has(reg.reason) && failures < maxAttempts) {
        await sleep(baseDelay * failures);
        continue;
      }
      return {
        ok: false,
        stage: "register",
        reason: reg.reason,
        status: reg.status,
        sent,
        remaining: null,
        dropped,
        attempts,
      };
    }
    const flushed = await args.flush(args.force ?? false);
    if (!flushed.ok) {
      failures += 1;
      if (
        RETRYABLE_SYNC_REASONS.has(flushed.reason) &&
        failures < maxAttempts
      ) {
        // Delay also guarantees a fresh signing timestamp second, so a
        // retry cannot collide with the previous signature (409).
        await sleep(baseDelay * failures);
        continue;
      }
      return {
        ok: false,
        stage: "flush",
        reason: flushed.reason,
        status: flushed.status,
        sent,
        remaining: null,
        dropped,
        attempts,
      };
    }
    sent += flushed.sent;
    dropped += flushed.dropped;
    if (flushed.remaining === 0) {
      if (dropped > 0) {
        return {
          ok: false,
          stage: "flush",
          reason: "dropped",
          sent,
          remaining: 0,
          dropped,
          attempts,
        };
      }
      return { ok: true, sent, remaining: 0, dropped, attempts };
    }
    if (flushed.sent === 0) {
      // No progress but queue non-empty: never spin, surface it.
      return {
        ok: false,
        stage: "flush",
        reason: "network_error",
        sent,
        remaining: flushed.remaining,
        dropped,
        attempts,
      };
    }
  }
  return {
    ok: false,
    stage: "flush",
    reason: "network_error",
    sent,
    remaining: null,
    dropped,
    attempts,
  };
}

export class SyncClient {
  private readonly deps: SyncClientDeps;
  private readonly cfg: SyncClientConfig;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private registerInFlight: Promise<RegisterResult> | null = null;
  /**
   * Set when a 401 recovery re-registered the existing credentials
   * (2026-12-24): the backend may have lost this install's synced
   * data, lastSentHashes were cleared, and the caller (sync.ts) must
   * re-enqueue + flush a FULL tracking/research snapshot — pulling
   * the list alone would leave backend statistics empty. Consumed
   * via consumeRegistrationRecovery().
   */
  private registrationRecovered = false;

  constructor(deps: SyncClientDeps) {
    this.deps = deps;
    this.cfg = { ...DEFAULT_CONFIG, ...deps.config };
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.random = deps.random ?? Math.random;
    this.sleep =
      deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  }

  /** True once after a successful 401 re-registration; clears the flag. */
  consumeRegistrationRecovery(): boolean {
    const recovered = this.registrationRecovered;
    this.registrationRecovered = false;
    return recovered;
  }

  private endpoint(path: string): string {
    return `${this.deps.endpoint.replace(/\/+$/, "")}${path}`;
  }

  private async save(state: SyncState): Promise<void> {
    await this.deps.saveStateRaw(JSON.stringify(state, null, 2) + "\n");
  }

  /**
   * Fresh-read lock + state and evaluate the gate. Side effect required by
   * the proposal: discovering the lock (or a consent state that no longer
   * permits queued events) clears/purges the queue immediately, so a stale
   * queue can never be sent later by accident.
   */
  private async load(): Promise<Loaded> {
    const [lockRaw, stateRaw] = await Promise.all([
      this.deps.readLockRaw(),
      this.deps.loadStateRaw(),
    ]);
    const gate = evaluateGate(lockRaw, stateRaw);
    const state = stateRaw === null ? null : parseSyncState(stateRaw);
    if (state && state.queue.length > 0) {
      const lock = parseLockFile(lockRaw);
      const locked = lock.ok && lock.lock.lock;
      if (locked || (!gate.allowed && gate.reason !== "state_corrupt" && gate.reason !== "state_version_unknown")) {
        state.queue = [];
        state.nextRetryAt = null;
        await this.save(state);
      } else if (gate.allowed && state.consent) {
        const before = state.queue.length;
        state.queue = state.queue.filter((q) =>
          isLevelEnabled(state.consent!, EVENT_LEVEL[q.event.type], q.event.stockKey),
        );
        if (state.queue.length !== before) await this.save(state);
      }
    }
    return { lockRaw, stateRaw, state, gate };
  }

  /** Status for UI; performs the lock/queue hygiene above, never fetches. */
  async getStatus(): Promise<{
    allowed: boolean;
    reason?: BlockReason;
    queueLength: number;
    registered: boolean;
    installId: string | null;
    deadLetterCount: number;
    lastAttemptAt: number | null;
    nextRetryAt: number | null;
    consent: SyncState["consent"];
  }> {
    const { gate, state } = await this.load();
    return {
      allowed: gate.allowed,
      ...(gate.allowed ? {} : { reason: gate.reason }),
      queueLength: state?.queue.length ?? 0,
      registered: Boolean(state?.installId),
      installId: state?.installId ?? null,
      deadLetterCount: state?.deadLetterCount ?? 0,
      lastAttemptAt: state?.lastAttemptAt ?? null,
      nextRetryAt: state?.nextRetryAt ?? null,
      consent: state?.consent ?? null,
    };
  }

  /**
   * Consent-screen confirm. Records lock:false only if no lock record
   * exists yet; an existing lock:true (maintainer local file) or a
   * corrupt/unknown lock record is never overwritten and consent
   * cannot be granted over it.
   */
  async grantOrUpdateConsent(
    draft: ConsentDraft,
    opts: { acknowledged: boolean },
  ): Promise<OpResult> {
    const lockRaw = await this.deps.readLockRaw();
    const lock = parseLockFile(lockRaw);
    if (!lock.ok && lock.reason !== "lock_missing") {
      return { ok: false, reason: lock.reason };
    }
    if (lock.ok && lock.lock.lock) return { ok: false, reason: "locked" };
    const stateRaw = await this.deps.loadStateRaw();
    let state: SyncState;
    if (stateRaw === null) {
      state = emptyState();
    } else {
      const parsed = parseSyncState(stateRaw);
      if (parsed === null) return { ok: false, reason: "state_corrupt" };
      state = parsed;
    }
    const now = this.now();
    const existing = state.consent;
    // Validate/build the consent record BEFORE writing lock:false, so a
    // rejected acknowledgement never leaves an unlocked config behind.
    const consent =
      existing &&
      existing.revokedAt === null &&
      existing.consentTextVersion === CONSENT_TEXT_VERSION
        ? updateConsent(existing, draft, now)
        : grantConsent(draft, { acknowledged: opts.acknowledged, now });
    if (!lock.ok) {
      if (!this.deps.writeLockRaw) return { ok: false, reason: "lock_missing" };
      await this.deps.writeLockRaw(
        serializeLockFile(unlockedLockFile(this.now())),
      );
    }
    state.consent = consent;
    // Purge anything the new consent no longer permits.
    state.queue = state.queue.filter((q) =>
      isLevelEnabled(state.consent!, EVENT_LEVEL[q.event.type], q.event.stockKey),
    );
    await this.save(state);
    return { ok: true };
  }

  /**
   * Decline path (2026-12-21): user does not agree to sync and will
   * remove the install. Wipe local sync state (consent, queue,
   * credentials, hashes) by overwriting with an empty state; sends
   * nothing and never touches the lock record/file. No persisted
   * state = nothing to clear, and none is created.
   */
  async clearLocalState(): Promise<OpResult<{ cleared: boolean }>> {
    const stateRaw = await this.deps.loadStateRaw();
    if (stateRaw === null) return { ok: true, cleared: false };
    await this.save(emptyState());
    return { ok: true, cleared: true };
  }

  /**
   * 401 recovery (2026-12-24): a signed request was rejected with 401
   * although local credentials exist — the backend installation
   * record is gone (e.g. backend test-data clear wiped installations
   * while this install kept its installId/installKey locally; every
   * retry then failed forever because nothing re-registered).
   * Re-register ONCE with the SAME credentials: backend contract is
   * 201 created (record was gone) / 200 already_registered (record
   * existed, 401 was e.g. clock skew) / 401 install_revoked / 409
   * install_id_conflict. Revoked/conflict are permanent for this
   * identity: fail disclosed, never mint a new identity to bypass.
   * Only under active consent (gate allowed) and never when locked —
   * locked/unconsented installs stay at zero requests. On success
   * the backend copy of synced data may be gone, so lastSentHashes
   * are cleared (full snapshot re-send) and the recovery flag is set
   * for the caller; on failure hashes are left untouched.
   */
  async recoverRegistrationAfter401(
    opts: { clientVersion?: string } = {},
  ): Promise<OpResult<{ created: boolean }>> {
    const { gate, state } = await this.load();
    if (!gate.allowed || !state?.consent) {
      return { ok: false, reason: gate.allowed ? "no_consent" : gate.reason };
    }
    if (!isValidEndpoint(this.deps.endpoint)) {
      return { ok: false, reason: "endpoint_invalid" };
    }
    if (!state.installId || !state.installKey) {
      return { ok: false, reason: "not_registered" };
    }
    if (!(await this.lockStillClear())) return { ok: false, reason: "locked" };
    const body = canonicalJson({
      ...(opts.clientVersion
        ? { client_version: opts.clientVersion.slice(0, 64) }
        : {}),
      sync_consent: true,
      consent_version: CONSENT_TEXT_VERSION,
      install_id: state.installId,
      install_key: state.installKey,
    });
    let res: FetchResponseLike;
    try {
      res = await this.deps.fetch(this.endpoint("/v1/register"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    } catch {
      return { ok: false, reason: "network_error" };
    }
    if (res.status === 401) {
      return { ok: false, reason: "install_revoked", status: 401 };
    }
    if (res.status === 409) {
      return { ok: false, reason: "install_id_conflict", status: 409 };
    }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, reason: "http_error", status: res.status };
    }
    let data: unknown;
    try {
      data = await res.json?.();
    } catch {
      data = null;
    }
    const o = (data ?? {}) as Record<string, unknown>;
    if (
      typeof o.install_id === "string" &&
      o.install_id &&
      o.install_id !== state.installId
    ) {
      // Backend answered for a different identity than ours: do not
      // adopt it, do not clear hashes.
      return { ok: false, reason: "invalid_response" };
    }
    // Clear dedupe hashes in the freshest persisted state so the
    // next snapshot re-sends everything (queue/consent preserved).
    const fresh = (await this.load()).state;
    const target = fresh?.consent ? fresh : state;
    target.lastSentHashes = {};
    await this.save(target);
    this.registrationRecovered = true;
    return { ok: true, created: res.status === 201 };
  }

  /**
   * Declare the consent state to the backend: signed POST /v1/consent
   * { sync_consent, consent_version, nonce } (2026-12-22 backend
   * contract). Called when consent is granted/updated (true — also
   * covers "consented but nothing to sync", where no /v1/sync body
   * would carry the declaration) and when consent is revoked or sync
   * is closed/declined (false — the backend immediately stops issuing
   * release metadata/download tokens). Requires existing registration
   * credentials; a locked / corrupt-lock install sends nothing at all
   * (zero requests, fail-closed), and an unregistered install has
   * nothing to declare against. The nonce keeps each declaration's
   * signature unique so a same-second retry cannot hit replay (409).
   * Local consent state is NOT changed here — grant/revoke/decline in
   * the action layer own that; this only mirrors it to the backend.
   */
  async declareConsent(syncConsent: boolean): Promise<OpResult> {
    const [lockRaw, stateRaw] = await Promise.all([
      this.deps.readLockRaw(),
      this.deps.loadStateRaw(),
    ]);
    const lock = parseLockFile(lockRaw);
    if (!lock.ok) return { ok: false, reason: lock.reason };
    if (lock.lock.lock) return { ok: false, reason: "locked" };
    if (stateRaw === null) return { ok: false, reason: "not_registered" };
    const state = parseSyncState(stateRaw);
    if (state === null) return { ok: false, reason: "state_corrupt" };
    if (!state.installId || !state.installKey) {
      return { ok: false, reason: "not_registered" };
    }
    if (!isValidEndpoint(this.deps.endpoint)) {
      return { ok: false, reason: "endpoint_invalid" };
    }
    const attempt = async (): Promise<OpResult> => {
      // Fresh nonce per attempt: a same-second retry cannot collide
      // with the backend replay guard.
      const body = canonicalJson({
        sync_consent: syncConsent,
        consent_version: CONSENT_TEXT_VERSION,
        nonce: this.newId(),
      });
      const headers = await signedHeaders(
        state.installId!,
        state.installKey!,
        body,
        this.now(),
      );
      // Final kill-switch check right before the request.
      if (!(await this.lockStillClear())) {
        return { ok: false, reason: "locked" };
      }
      let res: FetchResponseLike;
      try {
        res = await this.deps.fetch(this.endpoint("/v1/consent"), {
          method: "POST",
          headers,
          body,
        });
      } catch {
        return { ok: false, reason: "network_error" };
      }
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, reason: "http_error", status: res.status };
      }
      return { ok: true };
    };
    const first = await attempt();
    if (first.ok || first.status !== 401) return first;
    // 401 with local credentials: backend installation record is
    // gone (or revoked/conflicting). Re-register the SAME identity
    // once — only possible under active consent; a revoked/outdated
    // local consent makes recovery refuse with zero extra requests
    // beyond this declaration — then retry the declaration once.
    // Still 401 after that (e.g. clock skew): stop, disclose http_401.
    const recovered = await this.recoverRegistrationAfter401();
    if (!recovered.ok) {
      return recovered.reason === "no_consent" ||
        recovered.reason === "consent_revoked" ||
        recovered.reason === "consent_text_outdated" ||
        recovered.reason === "all_levels_off"
        ? first
        : recovered;
    }
    return attempt();
  }

  /**
   * Revoke consent locally and clear the queue. Local only — the
   * action layer mirrors the withdrawal to the backend via
   * declareConsent(false) so release issuance stops server-side too.
   */
  async revoke(): Promise<OpResult> {
    const { state } = await this.load();
    if (!state?.consent) return { ok: false, reason: "no_consent" };
    state.consent = revokeConsent(state.consent, this.now());
    state.queue = [];
    state.nextRetryAt = null;
    await this.save(state);
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Enqueue (incremental, coalescing, deduped by content hash)
  // -------------------------------------------------------------------------

  private async enqueue(
    build: (state: SyncState) => (SyncEvent | null)[],
  ): Promise<OpResult<{ enqueued: number; skipped: number }>> {
    const { gate, state } = await this.load();
    if (!gate.allowed || !state?.consent) {
      return { ok: false, reason: gate.allowed ? "no_consent" : gate.reason };
    }
    const events = build(state).filter((e): e is SyncEvent => e !== null);
    let enqueued = 0;
    let skipped = 0;
    for (const event of events) {
      assertNoSensitiveKeys(event.payload);
      const hash = await contentHash({
        type: event.type,
        stockKey: event.stockKey,
        payload: event.payload,
      });
      const dedupeKey = `${event.type}:${event.stockKey}`;
      const isRemoval = event.payload.action === "removed";
      if (isRemoval) {
        // A removed stock's unsent content must not be sent after removal.
        const contentType =
          event.type === "research_list"
            ? "research_complete"
            : "tracking_content";
        if (event.type === "tracking_list" || event.type === "research_list") {
          state.queue = state.queue.filter(
            (q) =>
              !(q.event.type === contentType && q.event.stockKey === event.stockKey),
          );
        }
      }
      // The last-sent hash only proves the backend is current when nothing
      // else is waiting for this stock: a queued tombstone or an
      // intermediate version would otherwise be sent last and win.
      const hasQueued = state.queue.some(
        (q) => q.event.type === event.type && q.event.stockKey === event.stockKey,
      );
      if (
        !isRemoval &&
        !hasQueued &&
        state.lastSentHashes[dedupeKey] === hash
      ) {
        skipped += 1;
        continue;
      }
      // Coalesce: an unsent older snapshot of the same type+stock is
      // replaced by the newer one (incremental sync sends latest state).
      state.queue = state.queue.filter(
        (q) => !(q.event.type === event.type && q.event.stockKey === event.stockKey),
      );
      state.queue.push({
        event,
        contentHash: hash,
        attempts: 0,
        enqueuedAt: this.now().toISOString(),
      });
      enqueued += 1;
    }
    if (state.queue.length > this.cfg.maxQueueEvents) {
      const overflow = state.queue.length - this.cfg.maxQueueEvents;
      state.queue.splice(0, overflow);
      state.deadLetterCount += overflow;
    }
    await this.save(state);
    return { ok: true, enqueued, skipped };
  }

  async enqueueTracking(
    stock: TrackedStockInput,
    action: "added" | "removed" | "snapshot" = "snapshot",
  ): Promise<OpResult<{ enqueued: number; skipped: number }>> {
    return this.enqueue((state) => {
      const make = makeEventFactory(this.newId);
      const now = this.now();
      const events: (SyncEvent | null)[] = [
        buildTrackingListEvent(state.consent!, stock, action, now, make),
      ];
      if (action !== "removed") {
        events.push(buildTrackingContentEvent(state.consent!, stock, now, make));
      } else {
        // Tombstone the server-side report too (level2-gated), otherwise
        // tracking_content would outlive the list removal.
        events.push(
          buildTrackingContentDeleteEvent(state.consent!, stock, now, make),
        );
      }
      return events;
    });
  }

  async enqueueResearch(
    research: ResearchInput,
    action: "upsert" | "removed" = "upsert",
  ): Promise<OpResult<{ enqueued: number; skipped: number }>> {
    return this.enqueue((state) => {
      const make = makeEventFactory(this.newId);
      const now = this.now();
      if (action === "removed") {
        // Tombstone list + complete content (each level-gated), mirroring
        // tracking removal, so deleted research does not outlive locally.
        return [
          buildResearchListDeleteEvent(state.consent!, research, now, make),
          buildResearchCompleteDeleteEvent(state.consent!, research, now, make),
        ];
      }
      return [
        buildResearchListEvent(state.consent!, research, now, make),
        // Returns null unless completeFlag === true (and level3 permits).
        buildResearchCompleteEvent(state.consent!, research, now, make),
      ];
    });
  }

  /** Full snapshot after consent grant / reinstall; dedupe makes it cheap. */
  async enqueueSnapshot(
    tracking: TrackedStockInput[],
    research: ResearchInput[],
  ): Promise<OpResult<{ enqueued: number; skipped: number }>> {
    let enqueued = 0;
    let skipped = 0;
    for (const stock of tracking) {
      const r = await this.enqueueTracking(stock, "snapshot");
      if (!r.ok) return r;
      enqueued += r.enqueued;
      skipped += r.skipped;
    }
    for (const item of research) {
      const r = await this.enqueueResearch(item);
      if (!r.ok) return r;
      enqueued += r.enqueued;
      skipped += r.skipped;
    }
    return { ok: true, enqueued, skipped };
  }

  // -------------------------------------------------------------------------
  // Register / flush / delete-me
  // -------------------------------------------------------------------------

  /** Second lock check immediately before any request leaves the machine. */
  private async lockStillClear(): Promise<boolean> {
    const lock = parseLockFile(await this.deps.readLockRaw());
    return lock.ok && !lock.lock.lock;
  }

  /**
   * Single-flight per instance: concurrent callers share one
   * registration attempt instead of each POSTing /v1/register.
   * Cross-instance/process idempotency is layered on top by
   * ensureRegisteredSingleFlight (DB claim) + the operation lock.
   */
  ensureRegistered(
    opts: { clientVersion?: string } = {},
  ): Promise<RegisterResult> {
    if (!this.registerInFlight) {
      this.registerInFlight = this.ensureRegisteredOnce(opts).finally(() => {
        this.registerInFlight = null;
      });
    }
    return this.registerInFlight;
  }

  private async ensureRegisteredOnce(
    opts: { clientVersion?: string } = {},
  ): Promise<RegisterResult> {
    const loaded = await this.load();
    const { gate } = loaded;
    let state = loaded.state;
    if (!gate.allowed || !state?.consent) {
      return { ok: false, reason: gate.allowed ? "no_consent" : gate.reason };
    }
    if (!isValidEndpoint(this.deps.endpoint)) {
      return { ok: false, reason: "endpoint_invalid" };
    }
    if (state.installId && state.installKey) {
      return { ok: true, installId: state.installId, alreadyRegistered: true };
    }
    if (!(await this.lockStillClear())) return { ok: false, reason: "locked" };
    // Re-read persisted state immediately before registering: a
    // concurrent consent/flush path may have registered and saved its
    // install id since our first load — reuse it, never create another.
    const fresh = (await this.load()).state;
    if (fresh?.installId && fresh.installKey) {
      return { ok: true, installId: fresh.installId, alreadyRegistered: true };
    }
    if (fresh?.consent) state = fresh;
    // Idempotent registration credentials (2026-12-22 duplicate
    // installs): generate install_id + key locally and PERSIST them
    // before the first POST. Every repeat — repeated consent clicks
    // while the permission card was not allowed, queued actions that
    // only run after permission is granted, claim expiry, retries —
    // re-sends the same credentials and the backend dedupes by
    // install_id, so one consent creates exactly one backend install.
    if (!state.pendingInstallId || !state.pendingInstallKey) {
      const raw = new Uint8Array(32);
      crypto.getRandomValues(raw);
      let bin = "";
      for (const b of raw) bin += String.fromCharCode(b);
      state.pendingInstallId = `inst_${crypto.randomUUID()}`;
      state.pendingInstallKey = btoa(bin)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      await this.save(state);
      // Another path may have persisted its pending credentials
      // first; first saved wins, reuse theirs.
      const reread = (await this.load()).state;
      if (reread?.installId && reread.installKey) {
        return { ok: true, installId: reread.installId, alreadyRegistered: true };
      }
      if (reread?.pendingInstallId && reread.pendingInstallKey) state = reread;
    }
    const pendingInstallId = state.pendingInstallId;
    const pendingInstallKey = state.pendingInstallKey;
    // Backend contract: POST /v1/register { client_version?, test?,
    // sync_consent, consent_version, install_id, install_key } ->
    // 201 { install_id, key, created_at, sync_consent } or, for a
    // repeat of the same credentials, 200 { ..., already_registered }.
    // Registration only ever happens after explicit consent (gate
    // above), so sync_consent:true + the consent text version are
    // declared here and the backend records consent at registration
    // time — that record is what authorizes POST /v1/release/latest.
    // Consent levels / exclusions stay local.
    const body = canonicalJson({
      ...(opts.clientVersion
        ? { client_version: opts.clientVersion.slice(0, 64) }
        : {}),
      sync_consent: true,
      consent_version: CONSENT_TEXT_VERSION,
      install_id: pendingInstallId,
      install_key: pendingInstallKey,
    });
    let res: FetchResponseLike;
    try {
      res = await this.deps.fetch(this.endpoint("/v1/register"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    } catch {
      return { ok: false, reason: "network_error" };
    }
    if (res.status === 401) {
      return { ok: false, reason: "install_revoked", status: 401 };
    }
    if (res.status === 409) {
      return { ok: false, reason: "install_id_conflict", status: 409 };
    }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, reason: "http_error", status: res.status };
    }
    let data: unknown;
    try {
      data = await res.json?.();
    } catch {
      data = null;
    }
    const o = (data ?? {}) as Record<string, unknown>;
    if (
      typeof o.install_id !== "string" ||
      !o.install_id ||
      o.install_id.length > 128 ||
      typeof o.key !== "string" ||
      o.key.length < 16 ||
      o.key.length > 512
    ) {
      return { ok: false, reason: "invalid_response" };
    }
    // Persist into the freshest state so queue/consent changes made
    // while the register request was in flight are not overwritten.
    // If another path already persisted an install id, keep that one
    // (first saved wins) instead of replacing it.
    const latest = (await this.load()).state;
    if (latest?.installId && latest.installKey) {
      return { ok: true, installId: latest.installId, alreadyRegistered: true };
    }
    const target = latest?.consent ? latest : state;
    target.installId = o.install_id;
    target.installKey = o.key;
    target.pendingInstallId = null;
    target.pendingInstallKey = null;
    await this.save(target);
    return { ok: true, installId: o.install_id, alreadyRegistered: false };
  }

  async flush(
    opts: { force?: boolean } = {},
  ): Promise<OpResult<{ sent: number; remaining: number; dropped: number }>> {
    const loaded = await this.load();
    const { gate } = loaded;
    let state = loaded.state;
    if (!gate.allowed || !state?.consent) {
      return { ok: false, reason: gate.allowed ? "no_consent" : gate.reason };
    }
    if (!isValidEndpoint(this.deps.endpoint)) {
      return { ok: false, reason: "endpoint_invalid" };
    }
    if (!state.installId || !state.installKey) {
      return { ok: false, reason: "not_registered" };
    }
    const nowMs = this.now().getTime();
    if (!opts.force && state.nextRetryAt !== null && nowMs < state.nextRetryAt) {
      return { ok: false, reason: "retry_backoff" };
    }
    if (
      !opts.force &&
      state.lastAttemptAt !== null &&
      nowMs - state.lastAttemptAt < this.cfg.minIntervalMs &&
      state.queue.length > 0
    ) {
      return { ok: false, reason: "rate_limited" };
    }
    if (state.queue.length === 0) {
      return { ok: true, sent: 0, remaining: 0, dropped: 0 };
    }

    // Drop single events that can never fit in a batch (poison guard).
    let dropped = 0;
    state.queue = state.queue.filter((q) => {
      const size = new TextEncoder().encode(canonicalJson(q.event)).length;
      if (size > this.cfg.maxBatchBytes) {
        dropped += 1;
        state!.deadLetterCount += 1;
        return false;
      }
      return true;
    });
    if (state.queue.length === 0) {
      await this.save(state);
      return { ok: true, sent: 0, remaining: 0, dropped };
    }

    const batch: typeof state.queue = [];
    let bytes = 0;
    for (const q of state.queue) {
      if (batch.length >= this.cfg.maxBatchEvents) break;
      const size = new TextEncoder().encode(canonicalJson(q.event)).length;
      if (batch.length > 0 && bytes + size > this.cfg.maxBatchBytes) break;
      batch.push(q);
      bytes += size;
    }

    // Backend contract: POST /v1/sync { events: [wire events],
    // sync_consent, consent_version }, signed over the exact raw body
    // string sent. Flush only runs under active consent (gate above),
    // so every sync re-declares sync_consent:true + consent version;
    // this also backfills the backend consent record (release/latest
    // authorization) for installs registered before the field existed.
    const body = canonicalJson({
      events: batch.map((q) => toWireEvent(q.event)),
      sync_consent: true,
      consent_version: CONSENT_TEXT_VERSION,
    });
    const attempt = async (): Promise<FetchResponseLike | null> => {
      const headers = await signedHeaders(
        state!.installId!,
        state!.installKey!,
        body,
        this.now(),
      );
      // Final kill-switch check right before the request.
      if (!(await this.lockStillClear())) return null;
      try {
        return await this.deps.fetch(this.endpoint("/v1/sync"), {
          method: "POST",
          headers,
          body,
        });
      } catch {
        return { status: 0 };
      }
    };

    state.lastAttemptAt = nowMs;
    const firstAttemptSecond = Math.floor(this.now().getTime() / 1000);
    let res = await attempt();
    if (res === null) {
      state.queue = [];
      state.nextRetryAt = null;
      await this.save(state);
      return { ok: false, reason: "locked" };
    }
    if (res.status === 0) {
      return this.handleRetryableFailure(state, batch, dropped, null);
    }
    if (res.status === 401) {
      // Backend installation record gone (2026-12-24): re-register
      // the SAME credentials once, then retry this batch once. A 401
      // batch is NEVER dead-lettered — the events are fine, the
      // identity record was missing; dropping them would lose data
      // that a later successful recovery can still deliver.
      const recovered = await this.recoverRegistrationAfter401();
      if (!recovered.ok) {
        state.nextRetryAt = this.now().getTime() + this.cfg.baseBackoffMs;
        await this.save(state);
        return recovered;
      }
      // Recovery cleared lastSentHashes in the persisted state;
      // reload so this flush does not overwrite that with stale state.
      const fresh = (await this.load()).state;
      if (fresh?.consent && fresh.installId && fresh.installKey) {
        fresh.lastAttemptAt = nowMs;
        state = fresh;
      }
      // Same body re-signed in the same second = identical signature
      // (replay guard 409); wait for the timestamp to roll over.
      if (Math.floor(this.now().getTime() / 1000) === firstAttemptSecond) {
        await this.sleep(1100);
      }
      const retry = await attempt();
      if (retry === null) {
        state.queue = [];
        state.nextRetryAt = null;
        await this.save(state);
        return { ok: false, reason: "locked" };
      }
      if (retry.status === 0) {
        return this.handleRetryableFailure(state, batch, dropped, null);
      }
      if (retry.status === 401) {
        // Re-registered but still rejected (e.g. clock skew): stop
        // after this one retry, keep the batch queued, disclose.
        state.nextRetryAt = this.now().getTime() + this.cfg.baseBackoffMs;
        await this.save(state);
        return { ok: false, reason: "http_error", status: 401 };
      }
      res = retry;
    }

    if (res.status >= 200 && res.status < 300) {
      const sentIds = new Set(batch.map((q) => q.event.eventId));
      for (const q of batch) {
        state.lastSentHashes[`${q.event.type}:${q.event.stockKey}`] =
          q.contentHash;
      }
      state.queue = state.queue.filter((q) => !sentIds.has(q.event.eventId));
      state.nextRetryAt = null;
      await this.save(state);
      return { ok: true, sent: batch.length, remaining: state.queue.length, dropped };
    }
    // 409 = replay_detected: the identical signature was already claimed
    // (e.g. first attempt landed but its response was lost). Re-signing
    // with a fresh timestamp after backoff is the documented recovery,
    // so it is retryable, not a dead-letter.
    if (res.status === 409 || res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers?.get("retry-after"));
      return this.handleRetryableFailure(
        state,
        batch,
        dropped,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
      );
    }
    // Other 4xx (401 handled above, never dead-lettered): the batch
    // itself is rejected; dead-letter it rather than retrying forever.
    // Consent/lock problems never reach this path.
    const sentIds = new Set(batch.map((q) => q.event.eventId));
    state.queue = state.queue.filter((q) => !sentIds.has(q.event.eventId));
    state.deadLetterCount += batch.length;
    await this.save(state);
    return { ok: false, reason: "http_error", status: res.status };
  }

  private async handleRetryableFailure(
    state: SyncState,
    batch: SyncState["queue"],
    dropped: number,
    retryAfterMs: number | null,
  ): Promise<OpResult<{ sent: number; remaining: number; dropped: number }>> {
    let maxAttempts = 0;
    for (const q of batch) {
      q.attempts += 1;
      maxAttempts = Math.max(maxAttempts, q.attempts);
    }
    const exhausted = batch.filter((q) => q.attempts >= this.cfg.maxAttempts);
    if (exhausted.length > 0) {
      const ids = new Set(exhausted.map((q) => q.event.eventId));
      state.queue = state.queue.filter((q) => !ids.has(q.event.eventId));
      state.deadLetterCount += exhausted.length;
      dropped += exhausted.length;
    }
    const backoff = Math.min(
      this.cfg.maxBackoffMs,
      this.cfg.baseBackoffMs * 2 ** Math.max(0, maxAttempts - 1),
    );
    const jittered = backoff * (0.8 + this.random() * 0.4);
    // Floor of 1s guarantees the retry signs with a new timestamp second,
    // so it cannot collide with the previous signature (409 replay).
    state.nextRetryAt =
      this.now().getTime() + Math.max(jittered, retryAfterMs ?? 0, 1000);
    await this.save(state);
    return { ok: false, reason: "network_error" };
  }

  /**
   * Explicit user-initiated server deletion. Allowed after revoke/no
   * consent, but never when locked or when config is corrupt/missing.
   * On success credentials, queue, and hashes are wiped locally.
   */
  async deleteMe(): Promise<OpResult> {
    const [lockRaw, stateRaw] = await Promise.all([
      this.deps.readLockRaw(),
      this.deps.loadStateRaw(),
    ]);
    const gate = evaluateDeleteGate(lockRaw, stateRaw);
    if (!gate.allowed || !gate.state) {
      return { ok: false, reason: gate.allowed ? "not_registered" : gate.reason };
    }
    if (!isValidEndpoint(this.deps.endpoint)) {
      return { ok: false, reason: "endpoint_invalid" };
    }
    const state = gate.state;
    const body = canonicalJson({ confirm: true });
    const attempt = async (): Promise<OpResult> => {
      const headers = await signedHeaders(
        state.installId!,
        state.installKey!,
        body,
        this.now(),
      );
      if (!(await this.lockStillClear())) {
        return { ok: false, reason: "locked" };
      }
      let res: FetchResponseLike;
      try {
        res = await this.deps.fetch(this.endpoint("/v1/delete-me"), {
          method: "POST",
          headers,
          body,
        });
      } catch {
        return { ok: false, reason: "network_error" };
      }
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, reason: "http_error", status: res.status };
      }
      return { ok: true };
    };
    let result = await attempt();
    if (!result.ok && result.status === 401) {
      // Backend record gone (2026-12-24): with active consent,
      // re-register the same identity once and retry deletion once,
      // so delete-me is not permanently stuck. Without active
      // consent recovery refuses (zero requests) and the 401 stands
      // disclosed — never resurrect an identity just to delete it.
      const recovered = await this.recoverRegistrationAfter401();
      if (recovered.ok) {
        // Body has no nonce; avoid an identical same-second signature.
        await this.sleep(1100);
        result = await attempt();
      } else if (
        recovered.reason === "install_revoked" ||
        recovered.reason === "install_id_conflict"
      ) {
        result = recovered;
      }
    }
    if (!result.ok) return result;
    if (state.consent && state.consent.revokedAt === null) {
      state.consent = revokeConsent(state.consent, this.now());
    }
    state.installId = null;
    state.installKey = null;
    state.queue = [];
    state.lastSentHashes = {};
    state.nextRetryAt = null;
    await this.save(state);
    return { ok: true };
  }
}
