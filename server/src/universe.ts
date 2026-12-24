// Universe join （加入母體第一步， 2026-12-22 proposal): shared local
// state and entry gate for the unified first step of 加入追蹤 / 開新調研.
//
// - universe_joins records the stocks THIS install itself joined
//   (ready = report obtained / already in the local universe, pending
//   = first report still being produced centrally). It is the own-join
//   list getScreening filters on so other installs' joined stocks in
//   the shared weekly release (source="joined") never display here.
// - Local-universe membership: the stored screening universe (official
//   + joined + tracking extras from the applied release / weekly
//   refresh) or, before any snapshot is stored, the bundled baseline
//   universe — the same fallback getScreening serves. A stock present
//   only as source="joined" is NOT membership for this install unless
//   it is in universe_joins or currently tracked: it may be another
//   install's joined stock, and joining it must go through the backend
//   (deduped there) so this install's own join is recorded.
// - Entry gate for startStockAnalysis / startResearch (new joins
//   only; existing tracking/research is never retro-gated — callers
//   return existing rows before consulting the gate):
//     denied   -> needs_consent, nothing is created
//     locked   -> allowed (developer local install is the universe itself,
//                 zero return; reports come from the existing local
//                 analysis flow)
//     consented-> allowed when universe_joins has a ready row or the
//                 stock is already in the local universe / has a
//                 stored screening analysis; otherwise the caller
//                 must first complete joinUniverse and obtain the
//                 report.
// Callers must declare SYNC_PRIVILEGED (the gate reads the sync lock).

import type { Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";
import rawBaselineData from "./baseline-data.json";
import { getListAccess, type ListAccess } from "./sync";

export type UniversePurpose = "tracking" | "research";
export type UniverseJoinStatus = "ready" | "pending";

export interface UniverseJoinRow {
  id: string;
  code: string;
  market: "US" | "TW";
  name: string;
  purpose: UniversePurpose;
  status: UniverseJoinStatus;
}

export function universeKey(market: "US" | "TW", code: string): string {
  return `${market}:${market === "US" ? code.trim().toUpperCase() : code.trim()}`;
}

export function normalizeUniverseCode(
  market: "US" | "TW",
  code: string,
): string {
  return market === "US" ? code.trim().toUpperCase() : code.trim();
}

export async function loadUniverseJoin(
  ctx: Ctx,
  market: "US" | "TW",
  code: string,
): Promise<UniverseJoinRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.universeJoins)
    .where(eq(schema.universeJoins.id, universeKey(market, code)))
    .limit(1);
  const row = rows[0];
  return row
    ? {
        id: row.id,
        code: row.code,
        market: row.market,
        name: row.name,
        purpose: row.purpose,
        status: row.status,
      }
    : null;
}

/** Keys (`US:CODE` / `TW:CODE`) of every stock this install joined. */
export async function loadOwnJoinKeys(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.universeJoins);
  return new Set(rows.map((r: { id: string }) => r.id));
}

/**
 * Record (or update) this install's join. joined_at is preserved on
 * update; a ready row is never downgraded back to pending.
 */
export async function upsertUniverseJoin(
  ctx: Ctx,
  args: {
    code: string;
    market: "US" | "TW";
    name: string;
    purpose: UniversePurpose;
    status: UniverseJoinStatus;
  },
): Promise<UniverseJoinRow> {
  const db = ctx.db<typeof schema>();
  const code = normalizeUniverseCode(args.market, args.code);
  const id = universeKey(args.market, code);
  const existing = await loadUniverseJoin(ctx, args.market, code);
  const status: UniverseJoinStatus =
    existing?.status === "ready" ? "ready" : args.status;
  const now = new Date();
  await db
    .insert(schema.universeJoins)
    .values({
      id,
      code,
      market: args.market,
      name: args.name,
      purpose: args.purpose,
      status,
      joinedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.universeJoins.id,
      set: { name: args.name, purpose: args.purpose, status, updatedAt: now },
    });
  return {
    id,
    code,
    market: args.market,
    name: args.name,
    purpose: args.purpose,
    status,
  };
}

interface BaselineUniverseFile {
  universe: { code: string; market: string; source?: string }[];
  analyses: { code?: unknown; market?: unknown }[];
}
const BASELINE = rawBaselineData as unknown as BaselineUniverseFile;
const BASELINE_UNIVERSE_KEYS = new Set(
  (BASELINE.universe ?? [])
    .filter((s) => s.source !== "joined")
    .map((s) =>
      universeKey(s.market === "TW" ? "TW" : "US", String(s.code)),
    ),
);
const BASELINE_ANALYSIS_KEYS = new Set(
  (BASELINE.analyses ?? [])
    .filter(
      (a) => typeof a.code === "string" && typeof a.market === "string",
    )
    .map((a) =>
      universeKey(
        a.market === "TW" ? "TW" : "US",
        String(a.code),
      ),
    ),
);

interface StoredStockRef {
  code?: unknown;
  market?: unknown;
  source?: unknown;
}

/**
 * Whether the stock is already in this install's local universe:
 * stored screening universe / tracking extras (source="joined" only
 * counts when it is this install's own join or currently tracked),
 * the bundled baseline universe before any snapshot is stored, or a
 * stored screening analysis report already on hand.
 */
export async function isInLocalUniverse(
  ctx: Ctx,
  market: "US" | "TW",
  code: string,
): Promise<boolean> {
  const key = universeKey(market, code);
  const db = ctx.db<typeof schema>();

  const analyses = await db
    .select({ id: schema.screeningAnalyses.id })
    .from(schema.screeningAnalyses)
    .where(eq(schema.screeningAnalyses.id, key))
    .limit(1);
  if (analyses.length > 0) return true;

  const stateRows = await db
    .select()
    .from(schema.screeningState)
    .where(eq(schema.screeningState.id, 1))
    .limit(1);
  let universe: StoredStockRef[] | null = null;
  let trackingExtras: StoredStockRef[] = [];
  if (stateRows[0]) {
    try {
      const parsed = JSON.parse(stateRows[0].value) as {
        universe?: unknown;
        trackingExtras?: unknown;
      };
      universe = Array.isArray(parsed.universe)
        ? (parsed.universe as StoredStockRef[])
        : null;
      trackingExtras = Array.isArray(parsed.trackingExtras)
        ? (parsed.trackingExtras as StoredStockRef[])
        : [];
    } catch {
      universe = null;
    }
  }

  const matches = (s: StoredStockRef): boolean =>
    typeof s.code === "string" &&
    (s.market === "US" || s.market === "TW") &&
    universeKey(s.market, s.code) === key;

  if (trackingExtras.some(matches)) return true;

  if (universe === null) {
    // No stored snapshot yet: getScreening serves the bundled baseline
    // universe (and its analyses), so membership follows it.
    return BASELINE_UNIVERSE_KEYS.has(key) || BASELINE_ANALYSIS_KEYS.has(key);
  }

  const hit = universe.find(matches);
  if (!hit) return false;
  if (hit.source !== "joined") return true;
  // Present only as a joined stock: membership only when this install
  // joined it itself or currently tracks it.
  const own = await loadUniverseJoin(ctx, market, code);
  if (own) return true;
  const trackedRows = await db.select().from(schema.trackedStocks);
  return trackedRows.some(
    (r: { market: string; code: string }) => r.market === market && universeKey(r.market, r.code) === key,
  );
}

export type UniverseGate =
  | { allowed: true; access: ListAccess }
  | {
      allowed: false;
      access: ListAccess;
      status: "needs_consent" | "needs_universe_join";
      message: string;
    };

/**
 * Gate for a NEW tracking/research entry. Existing tracking/research
 * must be returned by the caller before this is consulted (never
 * retro-gated). Only US/TW reach here (market enums upstream).
 */
export async function gateUniverseEntry(
  ctx: Ctx,
  market: "US" | "TW",
  code: string,
): Promise<UniverseGate> {
  const access = await getListAccess(ctx);
  if (access === "locked") return { allowed: true, access };
  if (access === "denied") {
    return {
      allowed: false,
      access,
      status: "needs_consent",
      message:
        "尚未同意資料同步：加入追蹤／開新調研的第一步是加入母體取得分析報告，需先同意同步（回傳追蹤／調研清單與內容）後才能繼續；未同意期間無法加入追蹤或開新調研，未建立任何紀錄、未回傳任何資料。",
    };
  }
  const join = await loadUniverseJoin(ctx, market, code);
  if (join?.status === "ready") return { allowed: true, access };
  if (await isInLocalUniverse(ctx, market, code)) {
    return { allowed: true, access };
  }
  return {
    allowed: false,
    access,
    status: "needs_universe_join",
    message:
      join?.status === "pending"
        ? "此檔加入母體的分析報告產出中：請先完成加入母體取得報告（checkUniverseJoin 確認 ready）後，再加入追蹤／開新調研；未建立追蹤／調研紀錄。"
        : "此檔尚未加入母體：請先完成加入母體取得分析報告（joinUniverse）後，再加入追蹤／開新調研；未建立追蹤／調研紀錄。",
  };
}
