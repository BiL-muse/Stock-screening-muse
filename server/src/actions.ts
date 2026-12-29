// Actions for the 美股台股跌深標的篩選與分析 artifact.
//
// The screening universe (721 stocks: the original US S&P 500 ∪ Nasdaq-100
// and Taiwan top-200-by-market-cap universe plus tracked stocks that are
// not in it — PATH, U, 6209, marked source="tracking" — per 方案一） and
// the bundled deep analyses (empty in this repo; list/report data
// arrives only from the backend release after sync consent), so
// filtering and re-screening happen instantly on the device. The weekly
// refresh re-fetches the original universe plus the then-current tracking
// list, so tracked additions/removals sync into the universe on refresh.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
emptyDetail,
trackedDetailSchema,
type TrackedDetail,
} from "./tracking";
import {
BASELINE_DATA_DATE,
BASELINE_MATCHED_KEYS,
TRACKING_UNIVERSE_EXTRAS,
} from "./baseline";
import {
researchActions,
maybeTriggerExtraction,
registerReportSedimentation,
} from "./research";
import { applyIndustryPackSnapshot } from "./pack";
import rawBaselineData from "./baseline-data.json";
import rawFeaturedBaseline from "./featured-baseline.json";
import {
SYNC_PRIVILEGED,
fetchAuthorizedListRelease,
getListAccess,
joinUniverseRemote,
reportUniverseRerun as reportUniverseRerunRemote,
statusUniverseRemote,
syncActions,
syncTrackingById,
syncTrackingChanged,
} from "./sync";
import {
gateUniverseEntry,
isInLocalUniverse,
loadOwnJoinKeys,
loadUniverseJoin,
normalizeUniverseCode,
upsertUniverseJoin,
} from "./universe";

// Download-burst guard (2026-12-29): serialize checkListRelease so a
// queued caller re-reads applied/pack state AFTER the previous caller
// finishes (previously every concurrent caller read the stale state up
// front and each re-downloaded the whole bundle), and persist failure
// backoff in list_release_state.release_guard_state so force/manual/
// scheduled retries cannot re-download a failing sequence in a loop.
let releaseCheckQueue: Promise<unknown> = Promise.resolve();
function withReleaseCheckLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = releaseCheckQueue.then(fn, fn);
  releaseCheckQueue = run.catch(() => undefined);
  return run;
}
interface ReleaseGuard {
  failures: number;
  blockedSequence: number | null;
  nextRetryAt: string | null;
  reason: string;
  packFailures: number;
  packBlockedSequence: number | null;
  packNextRetryAt: string | null;
  packReason: string;
}
const emptyReleaseGuard = (): ReleaseGuard => ({
  failures: 0,
  blockedSequence: null,
  nextRetryAt: null,
  reason: "",
  packFailures: 0,
  packBlockedSequence: null,
  packNextRetryAt: null,
  packReason: "",
});
function parseReleaseGuard(raw: string | null | undefined): ReleaseGuard {
  try {
    const g = JSON.parse(raw ?? "") as Partial<ReleaseGuard>;
    const base = emptyReleaseGuard();
    return {
      failures: Number.isInteger(g.failures) ? (g.failures as number) : 0,
      blockedSequence:
        typeof g.blockedSequence === "number" ? g.blockedSequence : null,
      nextRetryAt: typeof g.nextRetryAt === "string" ? g.nextRetryAt : null,
      reason: typeof g.reason === "string" ? g.reason : "",
      packFailures: Number.isInteger(g.packFailures)
        ? (g.packFailures as number)
        : base.packFailures,
      packBlockedSequence:
        typeof g.packBlockedSequence === "number"
          ? g.packBlockedSequence
          : null,
      packNextRetryAt:
        typeof g.packNextRetryAt === "string" ? g.packNextRetryAt : null,
      packReason: typeof g.packReason === "string" ? g.packReason : "",
    };
  } catch {
    return emptyReleaseGuard();
  }
}
// List/download failures: 5m,10m,20m,... capped 6h (applies even to
// force; a newer sequence bypasses via the metadata check in sync.ts).
const listBackoffMs = (failures: number) =>
  Math.min(6 * 3600 * 1000, 5 * 60 * 1000 * 2 ** Math.max(0, failures - 1));
// Pack-only failures: 24h,48h,... capped 7d; a bundle without a pack
// snapshot blocks the same sequence for 7d (new sequence re-checks).
const packBackoffMs = (failures: number) =>
  Math.min(7 * 24 * 3600 * 1000, 24 * 3600 * 1000 * 2 ** Math.max(0, failures - 1));
const retryAtIso = (ms: number) => new Date(Date.now() + ms).toISOString();

// Custom screening conditions. The first six fields are price-snapshot
// fields available immediately; the rest are technical indicators computed
// by the weekly refresh and stored per stock (see indicatorsSchema below).
// `between` uses value..value2; the categorical maAlignment field uses
// op "eq" with textValue bullish/bearish/tangled.
export const TECHNICAL_FIELDS = [
  "rsi14",
  "macdHist",
  "macdHistPct",
  "macdDiff",
  "kdK",
  "kdD",
  "biasMa20",
  "biasMa60",
  "biasMa200",
  "maAlignment",
  "bollingerPctB",
  "bollingerDistLower",
  "atrPct",
  "volumeRatio",
  "drawdown52w",
  "dist52wLow",
  "relativeStrength3m",
] as const;

const customConditionSchema = z.object({
  id: z.string().min(1).max(64),
  field: z.enum([
    "drawdownAbs",
    "distFromLow",
    "price",
    "lowAgeDays",
    "ddLowAgeDays",
    "mktcapRank",
    ...TECHNICAL_FIELDS,
  ]),
  op: z.enum(["gte", "lte", "gt", "lt", "between", "eq"]),
  value: z.number().finite(),
  value2: z.number().finite().nullable().optional(),
  textValue: z.enum(["bullish", "bearish", "tangled"]).nullable().optional(),
  enabled: z.boolean(),
});

const dimensionSchema = z.object({
  id: z.string().min(1).max(64),
  // Built-in dimensions map to a field of the bundled analysis; custom ones
  // added by the user have key = null and no analysis content yet.
  key: z
    .enum([
      "financials",
      "earningsCalls",
      "industryCycle",
      "productPositioning",
      "operatingStrategy",
      "challenges",
      "opportunities",
      "verification",
      "investmentTags",
    ])
    .nullable(),
  name: z.string().trim().min(1).max(60),
  note: z.string().max(1200),
  enabled: z.boolean(),
});

// Skill-trigger analysis conditions, managed on the 管理頁 page and
// actually carried into every spawned analysis task's instructions.
const analysisConditionsSchema = z.object({
  // Months of bull/bear views to search when no source is provided.
  searchMonths: z.number().int().min(1).max(24),
  // False = critique only, do not set up scheduled tracking.
  createTracking: z.boolean(),
  trackingFrequency: z.enum(["skill", "daily", "weekly", "monthly", "event"]),
});

export type AnalysisConditions = z.infer<typeof analysisConditionsSchema>;

const DEFAULT_ANALYSIS_CONDITIONS: AnalysisConditions = {
  searchMonths: 6,
  createTracking: true,
  trackingFrequency: "skill",
};

const settingsSchema = z.object({
  step1: z.object({
    cond1Enabled: z.boolean(),
    drawdownThresholdPct: z.number().min(0).max(95),
    drawdownWindowDays: z.number().int().min(7).max(730),
    cond2Enabled: z.boolean(),
    lowWindowDays: z.number().int().min(7).max(730),
    lowRecencyDays: z.number().int().min(1).max(365),
    distFromLowPct: z.number().min(0).max(200),
    combine: z.enum(["any", "both"]),
    custom: z.array(customConditionSchema).max(20),
  }),
  step2: z.object({
    dimensions: z.array(dimensionSchema).min(1).max(30),
    // Default keeps settings saved before this field existed parseable.
    analysis: analysisConditionsSchema.default(DEFAULT_ANALYSIS_CONDITIONS),
  }),
});

export type Settings = z.infer<typeof settingsSchema>;

const getSettingsResponse = z.object({
  settings: settingsSchema.nullable(),
  updatedAt: z.string().nullable(),
});


// ---------------------------------------------------------------------------
// Tracked stocks helpers
// ---------------------------------------------------------------------------

const trackedStockSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  market: z.enum(["US", "TW"]),
  currency: z.string(),
  source: z.enum(["existing", "article", "synthesized"]),
  status: z.enum(["queued", "analyzing", "done", "failed"]),
  detail: trackedDetailSchema,
  // Daily latest close overlay (migration 0029): null/"" until the
  // first refreshTrackingPrices / updateTrackingPrices write. Never
  // the 風報比／安全邊際 basis (that stays detail.basePrice/baseDate).
  latestPrice: z.number().nullable().default(null),
  latestPriceDate: z.string().default(""),
  latestPriceSource: z.string().default(""),
  latestPriceUpdatedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const scheduleOpSchema = z.object({
  id: z.string(),
  stockId: z.string(),
  code: z.string(),
  name: z.string(),
  market: z.enum(["US", "TW"]),
  operation: z.enum(["create", "remove", "restore", "repair"]),
  // Outbox desired state (2026-12-22): present = full 4-job set must
  // exist, absent = no job of the stock may remain.
  desired: z.enum(["present", "absent"]).default("present"),
  status: z.enum(["pending", "claimed", "verified", "failed", "superseded"]),
  attempts: z.number().int().min(0).default(0),
  // Anchor/first job id (backward compatible) plus the full multi-job
  // set (skill unified market type: anchor + trading-check
  // windows). The ops table
  // stores the set comma-joined in cron_id; no migration needed.
  cronId: z.string(),
  cronIds: z.array(z.string()).default([]),
  error: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const trackingResponse = z.object({
  stocks: z.array(trackedStockSchema),
  // Recent schedule operations (create/remove/restore/repair) so the
  // tracking page can show pending/failed schedule changes with retry
  // instead of fire-and-forget. Default keeps older clients parseable.
  scheduleOps: z.array(scheduleOpSchema).default([]),
});

function parseDetail(raw: string): TrackedDetail {
  try {
    const parsed = trackedDetailSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through to empty detail
  }
  return emptyDetail();
}

// Schedule state comes only from each stock's own record and actual
// verification reports (reportTrackingScheduleOp /
// recordScheduleVerification) — never from a hardcoded table
// (2026-12-21 audit: a shipped known-schedule table presented other
// installs' stocks as verified with job ids that do not exist there,
// and leaked the owner's tracking list into the code). Unknown or
// incomplete records present as such, with a repair/retry path.
/** Split a comma/space-joined cron id list into distinct ids. */
function parseCronIds(
  cronId: string,
  cronIds: string[] = [],
): string[] {
  const out: string[] = [];
  for (const raw of [...cronIds, ...cronId.split(/[\s,、]+/)]) {
    const id = raw.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Jobs in each fixed market set (anchor + 3 checks). */
const EXPECTED_JOB_COUNT = 4;

// ---------------------------------------------------------------------------
// Market-level tracking dispatch (2026-12-24 定案市場任務派工、
// 取消客製化): ONE fixed job set per market (not per stock, no user
// customization — the 管理 page rows/preset/dense config UI and
// setTrackingConfig are removed). TW: anchor daily 07:35 + checks
// Mon-Fri 14:00/17:00/21:00. US: anchor daily 07:35 + checks
// Mon-Fri 22:00, Tue-Sat 01:00/05:30 (Asia/Taipei; US winter time,
// DST one hour earlier, noted in job bodies). Each market job body
// carries that market's tracked-stock list; adding/removing a stock
// edits the corresponding market task's list. The outbox op is a
// market op: market tw/us + a snapshot of that market's tracking
// list + the fixed schedule, stored in config_json (legacy per-stock
// ops / stored configs are read as market ops against the current
// list; the tracking_schedule_config table is left untouched).
// ---------------------------------------------------------------------------

export type ScheduleRowType = "anchor" | "check";

export interface ScheduleRow {
  time: string;
  type: ScheduleRowType;
}

export const FIXED_MARKET_SCHEDULE: Record<"TW" | "US", ScheduleRow[]> = {
  TW: [
    { time: "07:35", type: "anchor" },
    { time: "14:00", type: "check" },
    { time: "17:00", type: "check" },
    { time: "21:00", type: "check" },
  ],
  US: [
    { time: "01:00", type: "check" },
    { time: "05:30", type: "check" },
    { time: "07:35", type: "anchor" },
    { time: "22:00", type: "check" },
  ],
};

const scheduleRowSchema = z.object({
  time: z.string(),
  type: z.enum(["anchor", "check"]),
});

/** Canonical market job ids: tracking-<tw|us>-daily-anchor and
 *  tracking-<tw|us>-trading-check-HHMM. */
export function marketJobIds(market: "US" | "TW"): string[] {
  const key = market.toLowerCase();
  return FIXED_MARKET_SCHEDULE[market].map((r) =>
    r.type === "anchor"
      ? `tracking-${key}-daily-anchor`
      : `tracking-${key}-trading-check-${r.time.replace(":", "")}`,
  );
}

export interface MarketOpStock {
  id: string;
  code: string;
  name: string;
}

export interface MarketOpSnapshot {
  kind: "market";
  market: "tw" | "us";
  schedule: ScheduleRow[];
  stocks: MarketOpStock[];
  trigger: { code: string; name: string; operation: string };
}

/** Pure snapshot builder (sandbox-testable): fixed schedule + the
 *  market's tracked-stock list snapshot. No rows customization. */
export function buildMarketOpSnapshot(
  market: "US" | "TW",
  stocks: MarketOpStock[],
  trigger: { code: string; name: string; operation: string },
): MarketOpSnapshot {
  return {
    kind: "market",
    market: market.toLowerCase() as "tw" | "us",
    schedule: FIXED_MARKET_SCHEDULE[market].map((r) => ({ ...r })),
    stocks: stocks.map((x) => ({ id: x.id, code: x.code, name: x.name })),
    trigger,
  };
}

/** Parse a market op snapshot; null for legacy per-stock ops. */
export function parseMarketOpSnapshot(raw: string): MarketOpSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.kind !== "market") return null;
    if (obj.market !== "tw" && obj.market !== "us") return null;
    if (!Array.isArray(obj.stocks)) return null;
    const stocks: MarketOpStock[] = [];
    for (const x of obj.stocks as Record<string, unknown>[]) {
      if (typeof x?.code !== "string" || typeof x?.name !== "string")
        return null;
      stocks.push({
        id: typeof x.id === "string" ? x.id : "",
        code: x.code,
        name: x.name,
      });
    }
    const market = obj.market === "tw" ? "TW" : "US";
    const trig = (obj.trigger ?? {}) as Record<string, unknown>;
    return buildMarketOpSnapshot(market, stocks, {
      code: typeof trig.code === "string" ? trig.code : "",
      name: typeof trig.name === "string" ? trig.name : "",
      operation: typeof trig.operation === "string" ? trig.operation : "",
    });
  } catch {
    return null;
  }
}

/** Current tracked-stock list of one market (list membership, any
 *  analysis status), oldest first — the market task's stock list. */
async function marketTrackedStocks(
  ctx: Ctx,
  market: "US" | "TW",
): Promise<MarketOpStock[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.trackedStocks)
    .where(eq(schema.trackedStocks.market, market))
    .orderBy(asc(schema.trackedStocks.createdAt));
  return rows.map((r) => ({ id: r.id, code: r.code, name: r.name }));
}

/** Count unfinished outbox ops (pending/claimed/failed). */
async function countPendingScheduleOps(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ id: schema.trackingScheduleOps.id })
    .from(schema.trackingScheduleOps)
    .where(
      inArray(schema.trackingScheduleOps.status, [
        "pending",
        "claimed",
        "failed",
      ]),
    );
  return rows.length;
}

/** Market-type mode for a listing market (other markets follow the
 *  same anchor + trading-window shape; this artifact lists US/TW). */
function marketScheduleMode(market: "US" | "TW"): "tw" | "us" {
  return market === "TW" ? "tw" : "us";
}

/** A verified claim is only complete with the full fixed market
 *  job set for the stock's listing market （缺一不可）: mode must be
 *  the market type (tw/us matching the market — weekly/monthly/
 *  undeclared never counts) and exactly the 4 market jobs must be
 *  listed; extra jobs also fail, so a stale larger set never
 *  presents as verified. */
function scheduleSetComplete(
  schedule: TrackedDetail["schedule"],
  market?: "US" | "TW",
  expectedCount: number = EXPECTED_JOB_COUNT,
): boolean {
  if (schedule.mode !== "tw" && schedule.mode !== "us") return false;
  if (market && schedule.mode !== marketScheduleMode(market)) return false;
  const ids = parseCronIds(schedule.cronId, schedule.cronIds);
  return ids.length === expectedCount;
}

function toTrackedStock(row: typeof schema.trackedStocks.$inferSelect) {
  const detail = parseDetail(row.detail);
  // A stored "verified" that is not a complete market-type set (legacy
  // weekly/monthly, missing windows, wrong-market mode) is never shown
  // as verified: it presents as pending with the gap disclosed and a
  // retry, so list and tasks cannot silently desync.
  const presented: TrackedDetail =
    detail.schedule.status === "verified" &&
    !scheduleSetComplete(detail.schedule, row.market, EXPECTED_JOB_COUNT)
      ? {
          ...detail,
          schedule: {
            ...detail.schedule,
            status: "pending",
            error:
              detail.schedule.error ||
              `市場任務未完整核對（固定市場時程需 4 個 job，週節點／低頻例外已取消），請點「重試建立排程」補建／核對市場任務。`,
          },
        }
      : detail;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    market: row.market,
    currency: row.currency,
    source: row.source,
    status: row.status,
    detail: presented,
    latestPrice: row.latestPrice ?? null,
    latestPriceDate: row.latestPriceDate ?? "",
    latestPriceSource: row.latestPriceSource ?? "",
    latestPriceUpdatedAt: row.latestPriceUpdatedAt
      ? row.latestPriceUpdatedAt.toISOString()
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type SourceKind = "article" | "video" | "synthesized";

// Audio/video sources (YouTube etc., podcasts, media files) must go through
// the video viewpoint reconstruction skill before the critique skill.
const VIDEO_URL_RE =
  /(?:youtube\.com|youtu\.be|vimeo\.com|bilibili\.com|b23\.tv|twitch\.tv|dailymotion\.com|soundcloud\.com|spotify\.com\/episode|podcasts\.apple\.com|player\.fm|\.(?:mp4|mov|webm|mkv|mp3|m4a|wav|aac|ogg)(?:[?#]|$))/i;

export function detectSourceKind(
  declared: "auto" | "article" | "video",
  articleText: string,
  articleUrl: string,
): SourceKind {
  const hasText = articleText.trim().length > 0;
  if (!hasText && !articleUrl) return "synthesized";
  if (declared === "video") return "video";
  if (declared === "article") return "article";
  if (articleUrl && VIDEO_URL_RE.test(articleUrl)) return "video";
  return "article";
}

// 投資屬性維度描述（管理頁→分析條件）：固定 12 類詞彙與判讀標準，
// 與 INVESTMENT_TAGS 分類邏輯及排程寫入的 investment_tags 完全一致；
// 改詞彙須同步此描述（client/src/App.tsx 有同一份常數，修改須同步）。
const INVESTMENT_TAG_DIMENSION_NOTE =
  "依深度分析事實分類，每檔 2–3 個標籤、每標籤附一句分類依據（引用具體事實），顯示於精選（每檔最多 3 個代表標籤）、篩選清單（每檔最多 3 個代表標籤）與個股頁（全部標籤附依據）、可依標籤多選篩選；排程分析以 investment_tags＋investment_tag_basis 寫入。固定 12 類與判讀標準：成長型＝營收年增／季增雙位數、毛利率擴張或指引上修；價值型＝估值偏低（低本益比／淨值折價）且現金流穩定；景氣循環型＝獲利受景氣、供需、報價、信用或利率週期位置驅動；轉機修復型＝虧損收窄、轉盈、重組或低谷回升；現金牛型＝自由現金流持續為正／充沛、淨現金或大規模回購；股息型＝穩定現金股利／配息與殖利率；題材敘事型＝股價與論點主要由題材、敘事或加密資產等想像空間驅動；高波動型＝股價／獲利波動劇烈或公允價值變動主導損益；客戶集中風險＝單一／少數客戶占營收高（約三成以上）或單一合約集中；槓桿/現金流風險＝自由現金流為負、高負債／槓桿、股權稀釋或再融資壓力；估值偏高＝本益比／市銷率明顯偏高、估值容錯低；基本面穩健＝高毛利率與正營業利益率、龍頭市占／護城河、獲利穩定。詞彙與判讀標準與介面分類邏輯及 investment_tags 完全一致，改詞彙須同步此描述。研究分類，不是買賣建議。";

// Ensure the built-in 投資屬性 analysis dimension exists with the canonical
// description, preserving the user's enabled state and position (an older
// custom dimension named 投資屬性 is upgraded in place). Applied on every
// settings read and save so the description never drifts from the tag
// vocabulary actually used.
function canonicalizeSettings(settings: Settings): Settings {
  const dims = settings.step2.dimensions;
  const idx = dims.findIndex(
    (d) => d.key === "investmentTags" || d.name === "投資屬性",
  );
  const canonical = {
    id: idx >= 0 ? (dims[idx]?.id ?? "d-investment-tags") : "d-investment-tags",
    key: "investmentTags" as const,
    name: "投資屬性",
    note: INVESTMENT_TAG_DIMENSION_NOTE,
    enabled: idx >= 0 ? (dims[idx]?.enabled ?? true) : true,
  };
  const next =
    idx >= 0
      ? dims.map((d, i) => (i === idx ? canonical : d))
      : [...dims, canonical];
  return {
    ...settings,
    step2: {
      ...settings.step2,
      dimensions: next,
      // Standing rule (2026-12-18, reaffirmed 2026-12-19): a stock on
      // the tracking list must have a corresponding scheduled tracking
      // task — list and tasks never desync. The old createTracking=false
      // "critique only, still listed" mode is therefore retired: any
      // stored false is canonicalized to true on read/save, and the
      // 管理頁 toggle is shown locked on.
      analysis: { ...settings.step2.analysis, createTracking: true },
    },
  };
}

async function loadSettings(ctx: Ctx): Promise<Settings | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.id, 1))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const parsed = settingsSchema.safeParse(JSON.parse(row.value));
  return parsed.success ? canonicalizeSettings(parsed.data) : null;
}

// ---------------------------------------------------------------------------
// Weekly screening refresh: re-fetch the universe, re-apply the step-1
// conditions saved in 管理頁， diff the matched list against the previous
// snapshot, and mark newcomers NEW (only the latest refresh's newcomers).
// A failed refresh keeps the previous list and records the failure.
// ---------------------------------------------------------------------------

type Step1 = Settings["step1"];

const DEFAULT_STEP1: Step1 = {
  cond1Enabled: true,
  drawdownThresholdPct: 30,
  drawdownWindowDays: 92,
  cond2Enabled: true,
  lowWindowDays: 183,
  lowRecencyDays: 30,
  distFromLowPct: 5,
  combine: "any",
  custom: [],
};

// Technical indicators computed by the weekly refresh from Yahoo adjclose
// daily bars (OHLC adjusted by the adjclose/close ratio, raw volume) plus
// the market index (^GSPC / ^TWII) for relative strength. A null field means
// insufficient history for that indicator; the whole object is absent on the
// bundled 2026-12-16 baseline, in which case technical-indicator conditions
// stay pending until the next refresh instead of screening on invented data.
const nullableNum = z.number().finite().nullable().optional();
const indicatorsSchema = z.object({
  indicator_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rsi14: nullableNum,
  macd_diff: nullableNum,
  macd_signal: nullableNum,
  macd_hist: nullableNum,
  macd_hist_pct: nullableNum,
  kd_k: nullableNum,
  kd_d: nullableNum,
  ma20: nullableNum,
  ma60: nullableNum,
  ma200: nullableNum,
  bias_ma20_pct: nullableNum,
  bias_ma60_pct: nullableNum,
  bias_ma200_pct: nullableNum,
  ma_alignment: z.enum(["bullish", "bearish", "tangled"]).nullable().optional(),
  bollinger_pct_b: nullableNum,
  bollinger_dist_lower_pct: nullableNum,
  atr14: nullableNum,
  atr_pct: nullableNum,
  volume_ratio: nullableNum,
  high_52w: nullableNum,
  low_52w: nullableNum,
  drawdown_52w_pct: nullableNum,
  dist_52w_low_pct: nullableNum,
  relative_strength_3m_pp: nullableNum,
});

export type StockIndicators = z.infer<typeof indicatorsSchema>;

const screeningStockSchema = z.object({
  code: z.string().min(1).max(20),
  ticker: z.string().min(1).max(20),
  name: z.string().min(1).max(80),
  market: z.enum(["US", "TW"]),
  industry: z.string().max(80),
  // "tracking" = in the universe only because it is on the tracking list
  // （方案一：母體 = 原母體 + 追蹤清單個股）; "joined" = a user-joined
  // universe stock （加入母體， source B) carried by the shared weekly
  // release — getScreening filters out joined stocks this install did
  // not itself join (universe_joins) and does not track, so other
  // users' joined stocks never display here; absent = original
  // universe (US S&P 500 ∪ Nasdaq-100 / TW top-200 by market cap). A
  // tracked stock already in the original universe (e.g. 鴻海 2317)
  // carries no mark and is never duplicated. The source field is for
  // server-side filtering/management only; the interface must not
  // display an official/joined source label.
  source: z.enum(["tracking", "joined"]).optional(),
  // null tolerated: TW rows historically shipped sub_industry=null,
  // which rejected the whole release bundle (seq4 fix, keep).
  sub_industry: z.string().max(120).nullable().optional(),
  indices: z.array(z.string().max(40)).max(4).optional(),
  listing: z.string().max(20).optional(),
  mktcap_rank: z.number().int().min(1).max(1000).optional(),
  market_cap_yi_twd: z.number().finite().optional(),
  price: z.number().finite(),
  price_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  max_drawdown_3m_pct: z.number().finite(),
  dd_high_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dd_high_price: z.number().finite(),
  dd_low_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dd_low_price: z.number().finite(),
  low_6m: z.number().finite(),
  low_6m_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dist_from_6m_low_pct: z.number().finite(),
  indicators: indicatorsSchema.nullable().optional(),
});

export type ScreeningStock = z.infer<typeof screeningStockSchema>;

const screeningMetaSchema = z.object({
  generated: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  price_dates: z.object({
    US: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    TW: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  universe: z
    .object({ US: z.string().max(200), TW: z.string().max(200) })
    .optional(),
  sources: z.array(z.string().max(200)).max(10).optional(),
});

const screeningSnapshotFileSchema = z.object({
  meta: screeningMetaSchema,
  universe: z.array(screeningStockSchema).min(500).max(1000),
});

interface ScreeningState {
  status: "idle" | "running" | "done" | "failed";
  universe: ScreeningStock[] | null;
  meta: z.infer<typeof screeningMetaSchema> | null;
  matchedKeys: string[];
  newKeys: string[];
  firstSeen: Record<string, string>;
  addedCount: number | null;
  removedCount: number | null;
  lastUpdatedAt: string | null;
  lastAttemptAt: string | null;
  error: string;
  conditionsUsed: Step1 | null;
  // Window口徑 of the universe currently stored (updated only on a
  // successful refresh, so a failed attempt does not mislabel old data).
  dataWindows: { drawdownWindowDays: number; lowWindowDays: number };
  taskId: string | null;
  // Tracked stocks added to the universe between weekly refreshes (manual
  // add from the tracking page): the analysis task fetches their prices
  // and writes them here via saveTrackingUniverseExtra, marked
  // source="tracking". Merged into the displayed universe at read time
  // (only while still tracked); a successful weekly refresh supersedes
  // and clears them.
  trackingExtras: ScreeningStock[];
}

function baselineScreeningState(): ScreeningState {
  return {
    status: "idle",
    universe: null,
    meta: null,
    matchedKeys: [...BASELINE_MATCHED_KEYS],
    newKeys: [],
    firstSeen: {},
    addedCount: null,
    removedCount: null,
    lastUpdatedAt: null,
    lastAttemptAt: null,
    error: "",
    conditionsUsed: null,
    dataWindows: { drawdownWindowDays: 92, lowWindowDays: 183 },
    taskId: null,
    trackingExtras: [],
  };
}

async function loadScreeningState(ctx: Ctx): Promise<ScreeningState> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.screeningState)
    .where(eq(schema.screeningState.id, 1))
    .limit(1);
  const row = rows[0];
  if (!row) return baselineScreeningState();
  try {
    const parsed = JSON.parse(row.value) as Partial<ScreeningState>;
    return { ...baselineScreeningState(), ...parsed };
  } catch {
    return baselineScreeningState();
  }
}

async function saveScreeningState(
  ctx: Ctx,
  state: ScreeningState,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.screeningState)
    .values({ id: 1, value: JSON.stringify(state), updatedAt: now })
    .onConflictDoUpdate({
      target: schema.screeningState.id,
      set: { value: JSON.stringify(state), updatedAt: now },
    });
  ctx.invalidateQueries();
}

const TECHNICAL_FIELD_SET = new Set<string>(TECHNICAL_FIELDS);

export function isTechnicalField(field: string): boolean {
  return TECHNICAL_FIELD_SET.has(field);
}

// Share of the universe carrying indicator data; technical conditions only
// take effect once at least half the universe has them, so a snapshot
// without indicators never screens on invented values.
export function indicatorsReady(universe: ScreeningStock[]): boolean {
  if (universe.length === 0) return false;
  const withIndicators = universe.filter(
    (s) => s.indicators && s.indicators.rsi14 != null,
  ).length;
  return withIndicators / universe.length >= 0.5;
}

function indicatorValue(
  s: ScreeningStock,
  field: string,
): number | null {
  const ind = s.indicators;
  if (!ind) return null;
  switch (field) {
    case "rsi14": return ind.rsi14 ?? null;
    case "macdHist": return ind.macd_hist ?? null;
    case "macdHistPct": return ind.macd_hist_pct ?? null;
    case "macdDiff": return ind.macd_diff ?? null;
    case "kdK": return ind.kd_k ?? null;
    case "kdD": return ind.kd_d ?? null;
    case "biasMa20": return ind.bias_ma20_pct ?? null;
    case "biasMa60": return ind.bias_ma60_pct ?? null;
    case "biasMa200": return ind.bias_ma200_pct ?? null;
    case "bollingerPctB": return ind.bollinger_pct_b ?? null;
    case "bollingerDistLower": return ind.bollinger_dist_lower_pct ?? null;
    case "atrPct": return ind.atr_pct ?? null;
    case "volumeRatio": return ind.volume_ratio ?? null;
    case "drawdown52w": return ind.drawdown_52w_pct ?? null;
    case "dist52wLow": return ind.dist_52w_low_pct ?? null;
    case "relativeStrength3m": return ind.relative_strength_3m_pp ?? null;
    default: return null;
  }
}

// Mirrors the client's evalStock so the server-side matched list (used for
// the NEW diff) is computed exactly like the list the user sees.
function screeningPass(
  s: ScreeningStock,
  step1: Step1,
  indicatorsAvailable = true,
): boolean {
  const daysBetween = (from: string, to: string) =>
    Math.round(
      (new Date(`${to}T00:00:00`).getTime() -
        new Date(`${from}T00:00:00`).getTime()) /
        86400000,
    );
  const cond1 = Math.abs(s.max_drawdown_3m_pct) > step1.drawdownThresholdPct;
  const lowAgeDays = daysBetween(s.low_6m_date, s.price_date);
  const cond2 =
    lowAgeDays <= step1.lowRecencyDays ||
    s.dist_from_6m_low_pct <= step1.distFromLowPct;
  const enabled: boolean[] = [];
  if (step1.cond1Enabled) enabled.push(cond1);
  if (step1.cond2Enabled) enabled.push(cond2);
  let pass =
    enabled.length === 0
      ? true
      : step1.combine === "any"
        ? enabled.some(Boolean)
        : enabled.every(Boolean);
  if (pass) {
    for (const c of step1.custom) {
      if (!c.enabled) continue;
      if (isTechnicalField(c.field)) {
        // No indicator data yet (bundled baseline): the condition is saved
        // but pending — it must not filter the list until a refresh
        // computes real indicator values.
        if (!indicatorsAvailable) continue;
        if (c.field === "maAlignment") {
          if ((s.indicators?.ma_alignment ?? null) !== (c.textValue ?? null)) {
            pass = false;
            break;
          }
          continue;
        }
        const v = indicatorValue(s, c.field);
        if (v === null) {
          pass = false;
          break;
        }
        const ok =
          c.op === "gte" ? v >= c.value
          : c.op === "lte" ? v <= c.value
          : c.op === "gt" ? v > c.value
          : c.op === "lt" ? v < c.value
          : c.op === "between"
            ? v >= Math.min(c.value, c.value2 ?? c.value) &&
              v <= Math.max(c.value, c.value2 ?? c.value)
            : Math.abs(v - c.value) <= 0.01;
        if (!ok) {
          pass = false;
          break;
        }
        continue;
      }
      const v =
        c.field === "drawdownAbs"
          ? Math.abs(s.max_drawdown_3m_pct)
          : c.field === "distFromLow"
            ? s.dist_from_6m_low_pct
            : c.field === "price"
              ? s.price
              : c.field === "lowAgeDays"
                ? lowAgeDays
                : c.field === "ddLowAgeDays"
                  ? daysBetween(s.dd_low_date, s.price_date)
                  : (s.mktcap_rank ?? null);
      if (v === null) {
        pass = false;
        break;
      }
      const ok =
        c.op === "gte" ? v >= c.value
        : c.op === "lte" ? v <= c.value
        : c.op === "gt" ? v > c.value
        : c.op === "lt" ? v < c.value
        : c.op === "between"
          ? v >= Math.min(c.value, c.value2 ?? c.value) &&
            v <= Math.max(c.value, c.value2 ?? c.value)
          : Math.abs(v - c.value) <= 0.01;
      if (!ok) {
        pass = false;
        break;
      }
    }
  }
  return pass;
}

function taipeiDateString(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

const screeningResponse = z.object({
  status: z.enum(["idle", "running", "done", "failed"]),
  // Null universe/meta = still on the bundled 2026-12-16 baseline snapshot.
  universe: z.array(screeningStockSchema).nullable(),
  meta: screeningMetaSchema.nullable(),
  newKeys: z.array(z.string()),
  firstSeen: z.record(z.string(), z.string()),
  addedCount: z.number().nullable(),
  removedCount: z.number().nullable(),
  matchedCount: z.number(),
  baselineDataDate: z.string(),
  lastUpdatedAt: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  error: z.string(),
  dataWindows: z.object({
    drawdownWindowDays: z.number(),
    lowWindowDays: z.number(),
  }),
  // Tracked additions to merge into the displayed universe (bundled
  // PATH/U/6209 plus manual adds written between refreshes), each marked
  // source="tracking"; the client dedupes against the base universe.
  trackingExtras: z.array(screeningStockSchema),
});

function toScreeningResponse(
  state: ScreeningState,
): z.infer<typeof screeningResponse> {
  return {
    status: state.status,
    universe: state.universe,
    meta: state.meta,
    newKeys: state.newKeys,
    firstSeen: state.firstSeen,
    addedCount: state.addedCount,
    removedCount: state.removedCount,
    matchedCount: state.matchedKeys.length,
    baselineDataDate: BASELINE_DATA_DATE,
    lastUpdatedAt: state.lastUpdatedAt,
    lastAttemptAt: state.lastAttemptAt,
    error: state.error,
    dataWindows: state.dataWindows,
    trackingExtras: state.trackingExtras,
  };
}

// If a refresh task ended without writing back, surface it as a failure and
// keep the previous list (never clear it).
async function syncScreeningTask(
  ctx: Ctx,
  state: ScreeningState,
): Promise<ScreeningState> {
  if (state.status !== "running" || !state.taskId) return state;
  try {
    const st = await ctx.agent.status(state.taskId);
    if (st.status === "failed" || st.status === "completed") {
      const next: ScreeningState = {
        ...state,
        status: "failed",
        error:
          st.failureReason ??
          "更新任務已結束但未寫回新清單，已保留上次清單。",
        taskId: null,
      };
      await saveScreeningState(ctx, next);
      return next;
    }
  } catch {
    // Status lookup is best-effort; the stored status still renders.
  }
  return state;
}

// Keys (`US:CODE` / `TW:CODE`) of the stocks currently on the tracking
// list. The screening universe is the original universe plus these stocks
// （方案一）; the weekly refresh reads this list at spawn time, so tracking
// additions/removals sync into the universe on the next refresh.
async function loadTrackedKeys(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.trackedStocks);
  return new Set(
    rows.map(
      (r) => `${r.market}:${r.market === "US" ? r.code.toUpperCase() : r.code}`,
    ),
  );
}

// Resolve the tracked additions to the screening universe （方案一）:
// bundled extras (PATH/U/6209) missing from a stored universe that
// predates the feature, plus manual adds written between refreshes via
// saveTrackingUniverseExtra. Only stocks still tracked are kept. When a
// stored universe exists the extras are merged into it; on the bundled
// baseline the client merges response.trackingExtras into the bundled
// universe. Matched keys are augmented for extras passing the conditions
// the stored list was computed with; NEW marks are untouched (these are
// not weekly newcomers). Read-time only, not persisted.
async function withTrackingExtras(
  ctx: Ctx,
  state: ScreeningState,
): Promise<ScreeningState> {
  const trackedKeys = await loadTrackedKeys(ctx);
  const byKey = new Map<string, ScreeningStock>();
  for (const s of state.trackingExtras ?? []) {
    const key = `${s.market}:${s.code}`;
    if (trackedKeys.has(key)) byKey.set(key, { ...s, source: "tracking" });
  }
  for (const s of TRACKING_UNIVERSE_EXTRAS) {
    const key = `${s.market}:${s.code}`;
    if (trackedKeys.has(key) && !byKey.has(key)) {
      byKey.set(key, screeningStockSchema.parse(s));
    }
  }
  const extras = [...byKey.values()];
  const present = new Set(
    (state.universe ?? []).map((s) => `${s.market}:${s.code}`),
  );
  const missing = extras.filter((s) => !present.has(`${s.market}:${s.code}`));
  const universe = state.universe ? [...state.universe, ...missing] : null;
  const step1 = state.conditionsUsed ?? DEFAULT_STEP1;
  const ready = universe ? indicatorsReady(universe) : false;
  const matchedKeys = [...state.matchedKeys];
  for (const s of missing) {
    const key = `${s.market}:${s.code}`;
    if (screeningPass(s, step1, ready) && !matchedKeys.includes(key)) {
      matchedKeys.push(key);
    }
  }
  return { ...state, universe, matchedKeys, trackingExtras: extras };
}

// ---------------------------------------------------------------------------
// Scheduled deep analysis of pending screening-list stocks （陸續排程分析待分析
// 個股）: the scheduling task analyzes pending stocks in batches and writes
// results back through
// saveScreeningAnalysis. Content follows the analysis dimensions enabled in
// 管理頁 (settings.step2.dimensions); the nine built-in dimensions map to
// the fields below (same shape as the bundled 20 analyses), and any custom
// dimension's content goes in dimension_contents under that dimension's name.
// The queue status and usage percentage are reported by the scheduling task
// (saveAnalysisProgress, or the progress field of saveScreeningAnalysis); the
// interface only displays them and never queries the subscription itself.
// ---------------------------------------------------------------------------

// Stocks deep-analyzed in the bundled baseline snapshot (empty in
// this repo). The key set is derived from the bundled
// baseline data itself — see BUNDLED_ANALYSES below, next to
// BASELINE_DATA — so applying a newer baseline bundle updates the
// analyzed list without a hand-maintained key list drifting behind it.

const httpUrlSchema = z
  .string()
  .trim()
  .max(2000)
  .regex(/^https?:\/\//, "來源連結須為 http(s) 網址");

// 投資屬性標籤：固定詞彙，依深度分析結果分類（每檔已分析個股 2–3 個，
// 每個標籤附一句分類依據），顯示在篩選清單與個股頁（兩處一致）並可
// 篩選。排程分析寫入時應附 investment_tags 與 investment_tag_basis；
// 舊格式分析無標籤時，介面與伺服器以同一套規則依分析文字推導並擷取
// 依據句（client/src/App.tsx 有一份相同邏輯供打包的初始 20 檔使用，
// 修改須同步），證據較弱時以最新一期財報事實補齊至 2 個，不留空白。
// 研究分類，不是買賣建議。
export const INVESTMENT_TAGS = [
  "成長型",
  "價值型",
  "景氣循環型",
  "轉機修復型",
  "現金牛型",
  "股息型",
  "題材敘事型",
  "高波動型",
  "客戶集中風險",
  "槓桿/現金流風險",
  "估值偏高",
  "基本面穩健",
] as const;
export type InvestmentTag = (typeof INVESTMENT_TAGS)[number];

const screeningAnalysisSchema = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().max(80).optional(),
  market: z.enum(["US", "TW"]),
  industry: z.string().trim().max(120).optional(),
  // Date the analysis was performed (YYYY-MM-DD); kept on overwrite.
  analysis_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // 過去一年財報趨勢
  financials_1y: z.object({
    summary: z.string().trim().min(1).max(8000),
    metrics: z
      .array(
        z.object({
          period: z.string().trim().min(1).max(80),
          revenue: z.string().trim().min(1).max(80),
          gross_margin_pct: z.number().finite().nullable().optional(),
          operating_margin_pct: z.number().finite().nullable().optional(),
          eps: z.string().trim().min(1).max(120),
          fcf: z.string().trim().max(120).nullable().optional(),
          ocf: z.string().trim().max(120).nullable().optional(),
          note: z.string().max(500).optional(),
        }),
      )
      .min(1)
      .max(8),
  }),
  // 法說會關鍵訊息 (empty only when no earnings call / 法說 was found)
  earnings_calls: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        key_messages: z.union([
          z.array(z.string().trim().min(1).max(2000)).min(1).max(12),
          z.string().trim().min(1).max(4000),
        ]),
        source_url: httpUrlSchema.optional(),
      }),
    )
    .max(6),
  industry_cycle: z.string().trim().min(1).max(8000),
  product_positioning_rd: z.string().trim().min(1).max(8000),
  operating_strategy: z.string().trim().min(1).max(8000),
  challenges: z.array(z.string().trim().min(1).max(2000)).min(1).max(12),
  opportunities: z.array(z.string().trim().min(1).max(2000)).min(1).max(12),
  key_verification_indicators: z
    .array(z.string().trim().min(1).max(2000))
    .min(1)
    .max(12),
  sources: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(300),
        url: httpUrlSchema,
        date: z.string().trim().max(30).optional(),
      }),
    )
    .min(1)
    .max(20),
  // 投資屬性標籤（固定詞彙 INVESTMENT_TAGS，每檔 2–3 個）：依分析結果
  // 分類，如高成長＋毛利擴張=成長型、單一客戶高占比=客戶集中風險、
  // 負 FCF／高負債=槓桿/現金流風險。省略或空陣列時由分析文字規則推導。
  investment_tags: z.array(z.enum(INVESTMENT_TAGS)).max(3).default([]),
  // 每個投資屬性標籤的一句分類依據，須引用分析中的具體事實（如營收
  // 成長率、毛利率、客戶占比、FCF／負債、週期位置）。省略時由分析
  // 文字擷取證據句、或以最新一期財報事實為依據。
  investment_tag_basis: z
    .array(
      z.object({
        tag: z.enum(INVESTMENT_TAGS),
        basis: z.string().trim().min(1).max(300),
      }),
    )
    .max(3)
    .default([]),
  // Content for custom analysis dimensions added in 管理頁， keyed by the
  // dimension's name exactly as configured there.
  dimension_contents: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        content: z.string().trim().min(1).max(8000),
      }),
    )
    .max(20)
    .default([]),
});

export type ScreeningAnalysis = z.infer<typeof screeningAnalysisSchema>;

function analysisKey(market: "US" | "TW", code: string): string {
  return `${market}:${market === "US" ? code.trim().toUpperCase() : code.trim()}`;
}

// Normalize to the exact shape the client renders (same as the bundled 20).
function normalizeScreeningAnalysis(a: ScreeningAnalysis): ScreeningAnalysis {
  return {
    ...a,
    code: a.market === "US" ? a.code.trim().toUpperCase() : a.code.trim(),
    name: a.name ?? "",
    industry: a.industry ?? "",
    financials_1y: {
      summary: a.financials_1y.summary,
      metrics: a.financials_1y.metrics.map((m) => ({
        ...m,
        gross_margin_pct: m.gross_margin_pct ?? null,
        operating_margin_pct: m.operating_margin_pct ?? null,
      })),
    },
    investment_tags: [...new Set(a.investment_tags ?? [])].slice(0, 3),
    investment_tag_basis: [
      ...new Map(
        (a.investment_tag_basis ?? []).map((x) => [x.tag, x]),
      ).values(),
    ].slice(0, 3),
    dimension_contents: a.dimension_contents ?? [],
  };
}

// ---------------------------------------------------------------------------
// Universe join report write-back （加入母體第一步）: the backend returns
// report {analysisDate, detail} where detail is the deep-analysis
// object in the same shape as screeningAnalyses rows (a JSON string of
// that object is also accepted). It is validated against
// screeningAnalysisSchema before anything is stored — an invalid
// report never marks a join ready (the join stays pending, retryable
// via checkUniverseJoin).
// ---------------------------------------------------------------------------

type UniverseReportParse =
  | { kind: "none" }
  | { kind: "invalid"; reason: string }
  | { kind: "ok"; analysis: ScreeningAnalysis };

function parseUniverseReport(
  data: Record<string, unknown>,
  market: "US" | "TW",
  code: string,
  name: string,
): UniverseReportParse {
  const report = data.report;
  if (report === null || report === undefined) return { kind: "none" };
  if (typeof report !== "object" || Array.isArray(report)) {
    return { kind: "invalid", reason: "report 格式不正確" };
  }
  const rec = report as Record<string, unknown>;
  let detail: unknown = rec.detail;
  if (typeof detail === "string") {
    try {
      detail = JSON.parse(detail) as unknown;
    } catch {
      return { kind: "invalid", reason: "report.detail 不是有效 JSON" };
    }
  }
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) {
    return { kind: "invalid", reason: "report.detail 格式不正確" };
  }
  const d = detail as Record<string, unknown>;
  const analysisDate =
    typeof d.analysis_date === "string"
      ? d.analysis_date
      : typeof rec.analysisDate === "string"
        ? rec.analysisDate
        : typeof rec.analysis_date === "string"
          ? rec.analysis_date
          : "";
  const parsed = screeningAnalysisSchema.safeParse({
    ...d,
    code,
    market,
    name: typeof d.name === "string" && d.name.trim() ? d.name : name,
    analysis_date: analysisDate,
  });
  if (!parsed.success) {
    return { kind: "invalid", reason: "report.detail 未通過分析報告格式驗證" };
  }
  return { kind: "ok", analysis: normalizeScreeningAnalysis(parsed.data) };
}

async function saveUniverseReport(
  ctx: Ctx,
  analysis: ScreeningAnalysis,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const key = analysisKey(analysis.market, analysis.code);
  await db
    .insert(schema.screeningAnalyses)
    .values({
      id: key,
      code: analysis.code,
      market: analysis.market,
      name: analysis.name ?? "",
      analysisDate: analysis.analysis_date,
      detail: JSON.stringify(analysis),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.screeningAnalyses.id,
      set: {
        code: analysis.code,
        market: analysis.market,
        name: analysis.name ?? "",
        analysisDate: analysis.analysis_date,
        detail: JSON.stringify(analysis),
        updatedAt: now,
      },
    });
  // Sedimentation trigger （深度報告沉澱提案）: register report hash +
  // industry mapping at write-back; candidates are submitted separately
  // (proposed only, never auto-promoted, never through backend
  // recycling). Registration failure never blocks the report write.
  let sedimentationHint = "";
  try {
    const registration = await registerReportSedimentation(ctx, {
      code: analysis.code,
      market: analysis.market,
      industry: analysis.industry ?? "",
      detailJson: JSON.stringify(analysis),
      trigger: "universe_join",
    });
    sedimentationHint = registration.hint;
  } catch {
    sedimentationHint = "沉澱登記未完成（不影響報告寫入），下次寫入同一報告會重試登記。";
  }
  ctx.invalidateQueries();
  return sedimentationHint;
}

const universeJoinResponse = z.object({
  ok: z.boolean(),
  status: z.enum(["ready", "pending", "needs_consent", "failed"]),
  message: z.string(),
});
type UniverseJoinResponse = z.infer<typeof universeJoinResponse>;

// Rule-based 投資屬性 derivation for analyses written without
// investment_tags (the bundled 20 and queue writes before this field
// existed). Keyword evidence is scored per analysis section — financial
// trend and earnings calls for growth/cash-flow tags, challenges for risk
// tags — plus structured metric signals (margin levels/trend, FCF sign,
// stated revenue growth). Every analyzed stock resolves to 2–3 tags with a
// one-sentence basis quoting the evidencing analysis fragment (or the
// latest-period facts when keyword evidence is thin), so no analyzed stock
// page is left blank. The client carries an identical copy for the bundled
// analyses; keep them in sync.
type TagName = InvestmentTag;
const TAG_LIST: readonly TagName[] = INVESTMENT_TAGS;

type TagSection = "fin" | "cyc" | "prod" | "ops" | "ch" | "op" | "call" | "ind" | "all";
const TAG_RULES: {
  tag: TagName;
  pattern: RegExp;
  weight: number;
  sections: TagSection[];
}[] = [
  { tag: "成長型", pattern: /((?<!持倉)年增|季增|成長)[^0-9%]{0,6}(?:[2-9]\d|\d{3})(?:\.\d+)?\s*(?:[-~～]\s*\d+(?:\.\d+)?\s*)?%/, weight: 3, sections: ["fin", "call"] },
  { tag: "成長型", pattern: /((?<!持倉)年增|季增)[^0-9%]{0,6}1\d(?:\.\d+)?\s*(?:[-~～]\s*\d+(?:\.\d+)?\s*)?%/, weight: 2, sections: ["fin", "call"] },
  { tag: "成長型", pattern: /爆發式成長|高速成長|強勁成長|雙位數成長|營收.{0,10}(翻倍|倍增)|倍增|訂單.{0,10}(大增|創新高|倍增)/, weight: 2, sections: ["fin", "op", "call"] },
  { tag: "成長型", pattern: /毛利率.{0,12}(擴張|跳升|提升|上揚|改善)/, weight: 2, sections: ["fin"] },
  { tag: "成長型", pattern: /指引.{0,10}(上修|調升|上調|優於預期)|上修.{0,8}指引/, weight: 2, sections: ["fin", "op", "call"] },
  { tag: "價值型", pattern: /低估值|估值偏低|評價偏低|本益比.{0,10}(偏低|僅\s*1\d|約\s*1\d\s*倍|個位數)|股價淨值比.{0,10}(低|折價|低於)|undervalued|價值低估|估值.{0,6}((?<!不)便宜|折價)|帳面價值.{0,12}(折價|低於股價)/, weight: 4, sections: ["all"] },
  { tag: "景氣循環型", pattern: /景氣循環|順週期|週期(高峰|低谷|位置|反轉|下行|上行|回升|正常化)|庫存調整|供需(失衡|緊俏|寬鬆|反轉)|報價(上漲|下跌|反轉|走弱|走強|調漲)|油價驅動|商品價格.{0,8}(驅動|波動)|信用週期|利率週期|晚週期|景氣(復甦|下行|回升)/, weight: 3, sections: ["cyc", "ch", "op", "fin"] },
  { tag: "景氣循環型", pattern: /記憶體|航運|鋼鐵|石化|化工|面板|太陽能|水泥|造紙|油氣|矽晶圓|載板|DRAM|NAND|銅箔|玻纖|銀行|保險|能源|半導體|礦業|煤炭|天然氣|信用卡|消費金融/, weight: 2, sections: ["ind"] },
  { tag: "轉機修復型", pattern: /虧損轉盈|轉虧為盈|由虧轉盈|扭虧|虧損收窄|重組計畫|谷底回升|低谷.{0,8}(反彈|反轉|回升)|快速反轉|轉機|turnaround|轉盈|止跌回升|復甦/, weight: 4, sections: ["fin", "ch", "op", "call"] },
  { tag: "轉機修復型", pattern: /淨損.{0,16}淨利|由.{0,6}虧損.{0,10}獲利|虧損.{0,10}(收窄|改善|減少)|整合.{0,10}協同|協同效益/, weight: 3, sections: ["fin", "op", "call"] },
  { tag: "現金牛型", pattern: /自由現金流.{0,12}(為正|充沛|強勁|轉正|創新高)|現金流充沛|淨現金部位|現金牛|營業現金流.{0,12}(強勁|充沛|創新高)/, weight: 4, sections: ["fin", "ops"] },
  { tag: "現金牛型", pattern: /超額現金.{0,8}回購|回購授權|大規模回購|積極回購|現金與有價證券.{0,6}\d/, weight: 2, sections: ["fin", "op", "ops", "call"] },
  { tag: "股息型", pattern: /股息殖利率|現金股利|(?<!每日)配息|(?<!優先股)股息|殖利率|dividend|季股利|每股股利/, weight: 4, sections: ["all"] },
  { tag: "股息型", pattern: /(?<!優先)股利.{0,12}(提高|升至|成長|維持)/, weight: 2, sections: ["all"] },
  { tag: "題材敘事型", pattern: /題材|敘事|概念股|炒作|熱潮|想像空間|迷因|meme/, weight: 4, sections: ["all"] },
  { tag: "題材敘事型", pattern: /比特幣|加密貨幣|加密資產|BTC/, weight: 3, sections: ["all"] },
  { tag: "題材敘事型", pattern: /\bAI\b|人工智慧|生成式/, weight: 1, sections: ["prod", "op", "cyc"] },
  { tag: "高波動型", pattern: /高波動|波動劇烈|股價.{0,10}(劇烈|大幅)波動|暴漲|暴跌|波動度(高|大)|公允價值.{0,8}主導|市值變動主導|大幅波動/, weight: 4, sections: ["all"] },
  { tag: "客戶集中風險", pattern: /單一(終端)?客戶|客戶集中|集中於少數|最大客戶|客戶.{0,14}占.{0,10}(?<![\d.])[3-9]\d(?:\.\d+)?\s*%|占營收.{0,8}(?<![\d.])[3-9]\d(?:\.\d+)?\s*%|前(三大|五大|十大).{0,12}(?<![\d.])[5-9]\d(?:\.\d+)?\s*%/, weight: 4, sections: ["ch", "fin", "call"] },
  { tag: "客戶集中風險", pattern: /集中度.{0,4}(高|極高|風險)|客戶結構集中|合約.{0,24}集中|單一.{0,16}合約.{0,16}(集中|占比|占)/, weight: 3, sections: ["ch", "fin", "call"] },
  { tag: "槓桿/現金流風險", pattern: /自由現金流.{0,10}(為負|流出|轉負|深度為負)|負自由現金流|現金流出|燒錢|淨負債|高負債|負債比.{0,8}(?<![\d.])[6-9]\d(?:\.\d+)?\s*%|槓桿(偏高|風險|過高|融資)|增資稀釋|股權稀釋|現金流壓力|再融資(風險|空間|壓力)|FCF.{0,16}(為負|轉負|深度為負|-[\d.]+\s*億)/, weight: 4, sections: ["ch", "fin", "call"] },
  { tag: "槓桿/現金流風險", pattern: /資本支出.{0,16}(逾|超過|高於).{0,10}營收|資本緩衝變薄|CET1.{0,20}(降至|低於|變薄)|可轉債|借款.{0,10}(增加|上升|壓力)/, weight: 2, sections: ["ch", "fin", "ops"] },
  { tag: "估值偏高", pattern: /估值偏高|估值昂貴|評價偏高|估值.{0,8}(壓力|過高|昂貴)|本益比.{0,10}([5-9]\d|\d{3})\s*倍|市銷率.{0,10}([3-9]\d|\d{3})|溢價過高|評價.{0,6}昂貴/, weight: 4, sections: ["all"] },
  { tag: "估值偏高", pattern: /本益比.{0,10}[3-4]\d\s*倍|估值.{0,6}(偏高|不便宜)/, weight: 2, sections: ["all"] },
  { tag: "基本面穩健", pattern: /基本面穩健|獲利穩定|毛利率穩定|市占.{0,8}(領先|第一|最高)|產業龍頭|市場龍頭|龍頭|護城河(深|強|穩固)?|訂單能見度(高|佳|長)|穩健(成長|獲利|經營)/, weight: 3, sections: ["all"] },
  { tag: "基本面穩健", pattern: /ROTCE|股東權益報酬率|資本報酬率|效率比.{0,10}(改善|降至)/, weight: 2, sections: ["fin", "ops", "call"] },
];

interface TagBasis {
  tag: TagName;
  basis: string;
}

function tagSections(a: ScreeningAnalysis): Record<TagSection, string> {
  const metrics = a.financials_1y.metrics;
  const sections: Record<TagSection, string> = {
    fin: [
      a.financials_1y.summary,
      ...metrics.map(
        (m) => `${m.period} 營收${m.revenue} EPS ${m.eps} ${m.note ?? ""} ${m.fcf ?? ""} ${m.ocf ?? ""}`,
      ),
    ].join("\n"),
    cyc: a.industry_cycle,
    prod: a.product_positioning_rd,
    ops: a.operating_strategy,
    ch: a.challenges.join("\n"),
    op: a.opportunities.join("\n"),
    call: a.earnings_calls
      .map((c) =>
        Array.isArray(c.key_messages)
          ? c.key_messages.join("\n")
          : c.key_messages,
      )
      .join("\n"),
    ind: a.industry ?? "",
    all: "",
  };
  sections.all = [
    sections.fin, sections.cyc, sections.prod, sections.ops,
    sections.ch, sections.op, sections.call, sections.ind,
    ...(a.dimension_contents ?? []).map((d) => d.content),
  ].join("\n");
  return sections;
}

// Latest-period concrete facts, used as the classification basis when no
// keyword sentence in the analysis supports the tag directly.
function latestFactLine(a: ScreeningAnalysis): string {
  const metrics = a.financials_1y.metrics;
  const m = metrics[metrics.length - 1];
  if (!m) return a.financials_1y.summary.slice(0, 90);
  const parts = [`${m.period}營收${m.revenue}`];
  if (typeof m.gross_margin_pct === "number")
    parts.push(`毛利率${m.gross_margin_pct}%`);
  if (typeof m.operating_margin_pct === "number")
    parts.push(`營業利益率${m.operating_margin_pct}%`);
  parts.push(`EPS ${m.eps}`);
  if (m.fcf && !/不適用|未揭露|無此口徑/.test(m.fcf))
    parts.push(`自由現金流${m.fcf}`);
  return parts.join("、");
}

const TAG_MISSING_EVIDENCE: Record<string, string> = {
  "成長型": "營收成長率或指引上修",
  "價值型": "估值倍數或折價幅度",
  "景氣循環型": "週期位置或供需／報價變化",
  "轉機修復型": "虧損收窄或轉盈進度",
  "現金牛型": "自由現金流金額",
  "股息型": "股利金額或殖利率",
  "題材敘事型": "題材／敘事驅動的具體證據",
  "高波動型": "股價或獲利波動幅度",
  "客戶集中風險": "客戶營收占比",
  "槓桿/現金流風險": "負債、槓桿或現金流出數字",
  "估值偏高": "估值倍數",
  "基本面穩健": "毛利率、獲利穩定性或市占證據",
};

// Basis candidates for a tag, best first: analysis fragments with a
// concrete number, then a keyword fragment plus latest-period facts, then
// an explicit missing-evidence note with the latest-period facts (never a
// bare tautology). Callers pick the first candidate not already used by
// another tag so two tags do not share one identical basis sentence when
// distinct evidence exists.
function tagBasisCandidates(
  a: ScreeningAnalysis,
  tag: TagName,
  sections: Record<TagSection, string>,
): string[] {
  const digitFrags: string[] = [];
  let fallback = "";
  for (const rule of TAG_RULES) {
    if (rule.tag !== tag) continue;
    for (const section of rule.sections) {
      const text = sections[section];
      const match = new RegExp(rule.pattern.source, "i").exec(text);
      if (!match) continue;
      const at = match.index;
      const start =
        Math.max(
          text.lastIndexOf("。", at),
          text.lastIndexOf("；", at),
          text.lastIndexOf("\n", at),
        ) + 1;
      const ends = ["。", "；", "\n"]
        .map((sep) => text.indexOf(sep, at))
        .filter((i) => i >= 0);
      const end = ends.length > 0 ? Math.min(...ends) : text.length;
      let frag = text.slice(start, end).replace(/\s+/g, " ").trim();
      if (frag.length > 130) {
        const rel = at - start;
        const from = Math.max(0, rel - 55);
        frag = `${from > 0 ? "…" : ""}${frag.slice(from, from + 125)}…`;
      }
      if (frag.length < 8) continue;
      if (/\d/.test(frag)) {
        const done = frag.endsWith("。") ? frag : `${frag}。`;
        if (!digitFrags.includes(done)) digitFrags.push(done);
      } else if (!fallback) fallback = frag;
    }
  }
  const out = [...digitFrags];
  if (fallback)
    out.push(
      `${fallback.replace(/。$/, "")}（最新一期${latestFactLine(a)}）。`,
    );
  out.push(
    `分析未直接提供${TAG_MISSING_EVIDENCE[tag] ?? "分類關鍵"}證據，暫依最新一期${latestFactLine(a)}歸類為${tag}，待後續分析補齊。`,
  );
  return out;
}

// Pick a distinct basis per tag where distinct evidence exists.
function pickTagBasis(
  a: ScreeningAnalysis,
  tags: TagName[],
  sections: Record<TagSection, string>,
  writtenBasis?: Map<TagName, string>,
): TagBasis[] {
  const used = new Set<string>();
  return tags.map((tag) => {
    const written = writtenBasis?.get(tag);
    const candidates = tagBasisCandidates(a, tag, sections);
    const basis =
      written ?? candidates.find((c) => !used.has(c)) ?? candidates[0] ?? "";
    used.add(basis);
    return { tag, basis };
  });
}

function rankedInvestmentTags(
  a: ScreeningAnalysis,
  sections: Record<TagSection, string>,
): { tag: TagName; score: number }[] {
  const metrics = a.financials_1y.metrics;
  const scores = new Map<TagName, number>(TAG_LIST.map((t) => [t, 0]));
  const bump = (tag: TagName, by: number) =>
    scores.set(tag, (scores.get(tag) ?? 0) + by);
  for (const rule of TAG_RULES) {
    const text = rule.sections.map((s) => sections[s]).join("\n");
    const hits =
      text.match(new RegExp(rule.pattern.source, "gi"))?.length ?? 0;
    bump(rule.tag, rule.weight * Math.min(hits, 2));
  }
  // Structured metric signals.
  const gm = metrics
    .map((m) => m.gross_margin_pct)
    .filter((v): v is number => typeof v === "number");
  const om = metrics
    .map((m) => m.operating_margin_pct)
    .filter((v): v is number => typeof v === "number");
  const lastGm = gm[gm.length - 1];
  const lastOm = om[om.length - 1];
  if (lastGm !== undefined && lastOm !== undefined && lastGm >= 50 && lastOm >= 15)
    bump("基本面穩健", 3);
  else if (lastGm !== undefined && lastOm !== undefined && lastGm >= 30 && lastOm > 0)
    bump("基本面穩健", 2);
  if (lastOm !== undefined && lastOm >= 20) bump("基本面穩健", 2);
  if (gm.length >= 2 && lastGm !== undefined && lastGm - (gm[0] ?? 0) >= 5 && lastGm >= 35)
    bump("成長型", 2);
  if (lastOm !== undefined && lastOm < 0) bump("轉機修復型", 3);
  const lastEps = metrics[metrics.length - 1]?.eps ?? "";
  if (/淨損|虧損|-\s*[\d.]/.test(lastEps)) bump("轉機修復型", 2);
  const fcfTexts = metrics.map((m) => m.fcf ?? "");
  const fcfPos = fcfTexts.filter(
    (f) => f && !/負|流出|不適用|未揭露|無此口徑/.test(f) && !/-\s*[\d.]/.test(f) && /[\d.]+\s*(億|萬)/.test(f),
  ).length;
  const fcfNeg = fcfTexts.filter(
    (f) => /負|流出/.test(f) || /-\s*[\d.]+\s*(億|萬)/.test(f),
  ).length;
  if (fcfPos >= 2 && fcfNeg === 0) bump("現金牛型", 3);
  else if (fcfPos >= 1 && fcfNeg === 0) bump("現金牛型", 2);
  if (fcfNeg >= 2) bump("槓桿/現金流風險", 4);
  else if (fcfNeg === 1) bump("槓桿/現金流風險", 2);
  // Revenue growth percentages stated in the financial summary / calls.
  const growthText = `${sections.fin}\n${sections.call}`;
  let maxGrowth = 0;
  for (const m of growthText.matchAll(
    /(?:(?<!持倉)年增|季增)[^0-9%]{0,8}(\d+(?:\.\d+)?)\s*(?:[-~～]\s*(\d+(?:\.\d+)?)\s*)?%/g,
  )) {
    maxGrowth = Math.max(maxGrowth, Number(m[1] ?? 0), Number(m[2] ?? 0));
  }
  if (maxGrowth >= 20) bump("成長型", 3);
  else if (maxGrowth >= 10) bump("成長型", 2);
  else if (maxGrowth >= 5) bump("成長型", 1);
  return TAG_LIST.map((tag) => ({ tag, score: scores.get(tag) ?? 0 }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score);
}

// Every analyzed stock gets 2–3 tags: strongest evidence first, weaker
// evidence fills to at least two, and metric-based fallbacks guarantee two
// even when keyword evidence is thin (basis then cites latest-period facts).
function deriveInvestmentTagBasis(a: ScreeningAnalysis): TagBasis[] {
  const sections = tagSections(a);
  const ranked = rankedInvestmentTags(a, sections);
  let picked = ranked.filter((x) => x.score >= 3).slice(0, 3);
  if (picked.length < 2) picked = ranked.filter((x) => x.score >= 2).slice(0, 3);
  if (picked.length < 2) picked = ranked.slice(0, 3);
  const tags = picked.map((x) => x.tag);
  if (tags.length < 2) {
    const metrics = a.financials_1y.metrics;
    const lastOm = metrics[metrics.length - 1]?.operating_margin_pct;
    const fallbacks: TagName[] = [
      ...(typeof lastOm === "number" && lastOm < 0
        ? (["轉機修復型"] as TagName[])
        : []),
      "基本面穩健",
      "景氣循環型",
      "成長型",
    ];
    for (const tag of fallbacks) {
      if (tags.length >= 2) break;
      if (!tags.includes(tag)) tags.push(tag);
    }
  }
  return pickTagBasis(a, tags, sections);
}

// Explicit tags written by the analysis task win (filled to 2–3 from the
// derived ranking when fewer were written); a written basis wins over the
// extracted evidence sentence.
function resolveInvestmentTagBasis(a: ScreeningAnalysis): TagBasis[] {
  const explicit = [...new Set(a.investment_tags ?? [])]
    .filter((t): t is TagName => TAG_LIST.includes(t as TagName))
    .slice(0, 3);
  const derived = deriveInvestmentTagBasis(a);
  const tags =
    explicit.length >= 2
      ? explicit
      : [
          ...explicit,
          ...derived.map((x) => x.tag).filter((t) => !explicit.includes(t)),
        ].slice(0, 3);
  const writtenBasis = new Map<TagName, string>(
    (a.investment_tag_basis ?? [])
      .filter((x) => x.basis.trim().length > 0)
      .map((x) => [x.tag as TagName, x.basis.trim()]),
  );
  const sections = tagSections(a);
  return pickTagBasis(a, tags, sections, writtenBasis);
}

function resolveInvestmentTags(a: ScreeningAnalysis): TagName[] {
  return resolveInvestmentTagBasis(a).map((x) => x.tag);
}

const analysisProgressStatusSchema = z.enum([
  "not_started",
  "running",
  "paused_usage",
  "completed",
]);

type AnalysisProgressStatus = z.infer<typeof analysisProgressStatusSchema>;

// Partial update reported by the scheduling task; omitted fields keep their
// previous values. usagePct is the free-plan weekly token usage percentage,
// reported for reference only (no usage stop-loss; usageLimitPct is kept
// for backward compatibility and no longer displayed as a cap).
const analysisProgressInputSchema = z.object({
  status: analysisProgressStatusSchema.optional(),
  usagePct: z.number().min(0).max(100).nullable().optional(),
  usageLimitPct: z.number().min(1).max(100).optional(),
  note: z.string().max(1000).optional(),
  nextRunAt: z.string().max(64).nullable().optional(),
  current: z
    .object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().max(80),
      market: z.enum(["US", "TW"]),
    })
    .nullable()
    .optional(),
});

type AnalysisProgressInput = z.infer<typeof analysisProgressInputSchema>;

interface StoredAnalysisProgress {
  status: AnalysisProgressStatus;
  usagePct: number | null;
  usageLimitPct: number;
  note: string;
  nextRunAt: string | null;
  current: { code: string; name: string; market: "US" | "TW" } | null;
  updatedAt: string | null;
}

function defaultAnalysisProgress(): StoredAnalysisProgress {
  return {
    status: "not_started",
    usagePct: null,
    usageLimitPct: 100,
    note: "",
    nextRunAt: null,
    current: null,
    updatedAt: null,
  };
}

async function loadAnalysisProgress(
  ctx: Ctx,
): Promise<StoredAnalysisProgress> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.analysisProgress)
    .where(eq(schema.analysisProgress.id, 1))
    .limit(1);
  const row = rows[0];
  if (!row) return defaultAnalysisProgress();
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredAnalysisProgress>;
    return { ...defaultAnalysisProgress(), ...parsed };
  } catch {
    return defaultAnalysisProgress();
  }
}

async function mergeAnalysisProgress(
  ctx: Ctx,
  input: AnalysisProgressInput,
): Promise<StoredAnalysisProgress> {
  const prev = await loadAnalysisProgress(ctx);
  const next: StoredAnalysisProgress = {
    status: input.status ?? prev.status,
    usagePct: input.usagePct !== undefined ? input.usagePct : prev.usagePct,
    usageLimitPct: input.usageLimitPct ?? prev.usageLimitPct,
    note: input.note ?? prev.note,
    nextRunAt: input.nextRunAt !== undefined ? input.nextRunAt : prev.nextRunAt,
    current: input.current !== undefined ? input.current : prev.current,
    updatedAt: new Date().toISOString(),
  };
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.analysisProgress)
    .values({ id: 1, value: JSON.stringify(next), updatedAt: now })
    .onConflictDoUpdate({
      target: schema.analysisProgress.id,
      set: { value: JSON.stringify(next), updatedAt: now },
    });
  return next;
}

const analysisProgressResponse = z.object({
  // Counts are against the current screening list: stocks passing the
  // screening conditions (latest weekly refresh, or the 2026-12-16 baseline
  // before the first one) plus every tracked stock in the universe, which
  // is listed and analyzed unconditionally. Includes the bundled 23
  // analyses.
  analyzedCount: z.number(),
  pendingCount: z.number(),
  totalCount: z.number(),
  // Tracked stocks in the list still awaiting deep analysis; the analysis
  // queue should analyze these first.
  pendingTrackedKeys: z.array(z.string()),
  // Analyses written through saveScreeningAnalysis (a stored row overrides
  // the bundled version of the same stock).
  storedCount: z.number(),
  analyzedKeys: z.array(z.string()),
  // Analysis date per stored analysis key, for 待分析 / 已分析 / 已過期
  // freshness labelling (stale = analysis_date more than 28 days before
  // the current list base date; bundled analyses are dated 2026-12-16
  // client-side). staleCount counts stale reports within the current
  // list (bundled + stored), distinct from pendingCount （待分析）.
  analysisDates: z.record(z.string(), z.string()),
  staleCount: z.number(),
  // 投資屬性標籤 by stock key (`US:CODE` / `TW:CODE`) for stored analyses:
  // the tags written with the analysis, or rule-derived from its text when
  // written before investment_tags existed; always 2–3 per analyzed stock,
  // identical to the tags on its detail page. The bundled 23 are derived
  // client-side from the bundled text.
  investmentTags: z.record(z.string(), z.array(z.string())),
  recent: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      market: z.enum(["US", "TW"]),
      analysisDate: z.string(),
      updatedAt: z.string(),
    }),
  ),
  status: analysisProgressStatusSchema,
  usagePct: z.number().nullable(),
  usageLimitPct: z.number(),
  note: z.string(),
  nextRunAt: z.string().nullable(),
  current: z
    .object({
      code: z.string(),
      name: z.string(),
      market: z.enum(["US", "TW"]),
    })
    .nullable(),
  progressUpdatedAt: z.string().nullable(),
});

// Skill: every frequency value resolves to the unified
// market-type set by listing market. The legacy weekly/monthly enum
// values stay parseable for stored settings but no longer create a
// weekly-node or any low-frequency exception schedule.
const FREQUENCY_LABEL: Record<AnalysisConditions["trackingFrequency"], string> = {
  skill:
    "依 skill 市場任務派工（台股／美股各一組固定時程任務，任務內含該市場追蹤清單；無週節點／低頻例外、無客製化）",
  daily: "依市場任務（台股／美股固定時程：每日錨點＋交易日查核窗）",
  weekly: "統一市場任務（週節點例外已取消）",
  monthly: "統一市場任務（低頻例外已取消）",
  event: "統一市場任務（事件日公告窗另行升頻）",
};

/** Fixed schedule plan for one market task set (4 jobs). Times
 *  Asia/Taipei; US check windows are winter time (DST one hour
 *  earlier, noted in job body). */
function schedulePlan(market: "US" | "TW"): {
  mode: "tw" | "us";
  jobs: string;
  count: string;
  expected: number;
  anchor: string;
  jobIds: string[];
} {
  const jobs =
    market === "TW"
      ? "台股市場任務 4 個 job（缺一不可）：錨點每日 07:35（Asia/Taipei，含週末）＋週一至週五 14:00、17:00、21:00 三個盤後查核窗；週末只有 07:35 錨點"
      : "美股市場任務 4 個 job（缺一不可）：錨點每日 07:35（Asia/Taipei，含週末）＋查核窗 22:00（週一至週五，開盤前）、01:00 與 05:30（週二至週六，盤中／收盤後；冬令時間，夏令提前一小時並在排程內文註明）；週末只有 07:35 錨點";
  return {
    mode: marketScheduleMode(market),
    jobs,
    count: "4 個",
    expected: EXPECTED_JOB_COUNT,
    anchor: "07:35",
    jobIds: marketJobIds(market),
  };
}

// ---------------------------------------------------------------------------
// Tracking-schedule contract (2026-12-19 FTNT/群創 root-cause fix;
// multi-job sets added with skill v10; skill cancels the
// weekly-node/low-frequency exception — every stock, on add /
// restore / promote, gets the unified market-type set by listing
// market, and removal deletes every job of the stock).
// Root cause: the analysis task was told in prose to "create tracking
// records and a check schedule", but cron creation from an
// artifact-spawned task was rejected ("execution has no durable
// presentation chat owner"); the agent honestly wrote that into
// detail.trackingSetup free text, yet saveAnalysisResult accepted
// status="done" and the UI showed 追蹤中 with no schedule and no
// warning. Explicit delivery did not fix it either: measured
// 2026-12-22 （聯鈞 3450 / 光聖 6442), cron.add from the dispatched
// environment is rejected under every owner form plus explicit
// delivery. Fix: every add/remove/restore creates a market-level
// tracking_schedule_ops row (2026-12-24 market dispatch; earlier
// per-stock ops converge as market ops against the current list); the spawned task checks the live cron
// list and reports verified itself only when the full anchor +
// trading-check set already exists, otherwise it hands the complete
// creation spec to the main-chat agent in the dispatched task's
// final reply — the task result is delivered to the main chat
// (measured 2026-12-22 APP promotion); the dispatched chat
// namespace has only chat.list/chat.read_messages and NO
// chat.send_message, so that tool must never be attempted. The
// op stays pending until the main chat creates, verifies the full
// set against the cron list （缺一不可）, and reports back via
// reportTrackingScheduleOp (only being unable to find the main-chat
// UUID or to produce the spec itself is failed);
// removal likewise hands off when cron.remove hits the durable-owner
// rejection. The UI surfaces pending/failed with retry, and a done
// write-back without a complete verified set auto-spawns one repair
// task — unless a pending schedule op already exists for the stock
// (e.g. the analysis task's own handoff), in which case no duplicate
// repair/handoff is dispatched.
// Outbox (2026-12-22 schedule-sync repair proposal): the op row is
// the durable desired-state declaration (desired present/absent)
// written with the list change; at most one unfinished op per code
// (a newer change supersedes the older). The main-chat patrol every
// 10 minutes lists unfinished ops (listPendingScheduleOps), claims
// one (claimScheduleOp; a claim older than 30 minutes may be
// re-claimed), converges cron + Goals tracking to desired, verifies
// against the live cron list, and reports back — so a lost handoff
// or an interrupted patrol still converges. The dispatched task
// only accelerates the handoff; failed stays unfinished for retry.
// ---------------------------------------------------------------------------

type ScheduleOperation = "create" | "remove" | "restore" | "repair";

/** Unfinished outbox states: the main-chat patrol (every 10 minutes)
 *  converges these to `desired`; verified/superseded are terminal. */
const UNFINISHED_OP_STATUSES = ["pending", "claimed", "failed"] as const;

function desiredForOperation(
  operation: ScheduleOperation,
): "present" | "absent" {
  return operation === "remove" ? "absent" : "present";
}

/** Parse the cron_ids JSON-array column, tolerating legacy rows. */
function parseStoredCronIds(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // legacy / empty value: fall back to the cron_id mirror
  }
  return [];
}

let scheduleOpSeq = 0;
/** Write one market-level outbox op for the triggering stock's
 *  market. Call AFTER the list change is persisted: the snapshot is
 *  that market's current tracking list + fixed schedule. desired is
 *  present while the market list is non-empty, absent when it
 *  becomes empty (market jobs are then removed). At most one
 *  unfinished op per market: a newer change supersedes older
 *  unfinished ops of the same market (incl. legacy per-stock ops). */
async function createScheduleOp(
  ctx: Ctx,
  stock: { id: string; code: string; name: string; market: "US" | "TW" },
  operation: ScheduleOperation,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const stocks = await marketTrackedStocks(ctx, stock.market);
  const snapshot = buildMarketOpSnapshot(stock.market, stocks, {
    code: stock.code,
    name: stock.name,
    operation,
  });
  scheduleOpSeq += 1;
  const id = `schedop-market-${snapshot.market}-${Date.now().toString(36)}-${scheduleOpSeq.toString(36)}`;
  const now = new Date();
  await db
    .update(schema.trackingScheduleOps)
    .set({ status: "superseded", updatedAt: now })
    .where(
      and(
        eq(schema.trackingScheduleOps.market, stock.market),
        inArray(schema.trackingScheduleOps.status, [
          ...UNFINISHED_OP_STATUSES,
        ]),
      ),
    );
  await db.insert(schema.trackingScheduleOps).values({
    id,
    stockId: `market:${snapshot.market}`,
    code: `MARKET-${stock.market}`,
    name: stock.market === "TW" ? "台股市場追蹤任務" : "美股市場追蹤任務",
    market: stock.market,
    operation,
    desired: stocks.length > 0 ? "present" : "absent",
    configJson: JSON.stringify(snapshot),
    status: "pending",
    cronId: "",
    cronIds: "[]",
    goalId: "",
    goalSlug: "",
    attempts: 0,
    claimedAt: null,
    verifiedAt: null,
    error: "",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function finishScheduleOp(
  ctx: Ctx,
  opId: string,
  status: "verified" | "failed",
  cronId: string,
  error: string,
  opts?: { goalId?: string; goalSlug?: string },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.trackingScheduleOps)
    .where(eq(schema.trackingScheduleOps.id, opId))
    .limit(1);
  const op = rows[0];
  // A superseded op must never be overwritten by a late report: the
  // newer op owns the desired state now.
  if (!op || op.status === "superseded") return;
  const now = new Date();
  const ids = parseCronIds(cronId);
  await db
    .update(schema.trackingScheduleOps)
    .set({
      status,
      cronId,
      cronIds: JSON.stringify(ids),
      // Failed stays unfinished for the patrol to retry; count tries.
      attempts: status === "failed" ? op.attempts + 1 : op.attempts,
      verifiedAt: status === "verified" ? now : op.verifiedAt,
      ...(opts?.goalId ? { goalId: opts.goalId } : {}),
      ...(opts?.goalSlug ? { goalSlug: opts.goalSlug } : {}),
      error,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.trackingScheduleOps.id, opId),
        ne(schema.trackingScheduleOps.status, "superseded"),
      ),
    );
}

/** Mandatory schedule-ensure instructions shared by analysis, restore
 *  and repair tasks. Outbox semantics (2026-12-22 schedule-sync repair
 *  proposal): the op row is already persisted with desired="present"
 *  before this task spawns, and the main-chat patrol converges it
 *  every 10 minutes — this dispatched task only accelerates the
 *  handoff. It must never cron.add (no durable presentation chat
 *  owner; measured rejected under every owner/delivery form) and
 *  never chat.send_message (not present in the dispatched
 *  environment); if the full set already exists it may report
 *  verified itself, otherwise it hands the complete spec to the main
 *  chat in its final reply and leaves the op pending. */
function scheduleEnsureLines(args: {
  opId: string;
  stockId: string;
  code: string;
  name: string;
  market: "US" | "TW";
  frequency: AnalysisConditions["trackingFrequency"];
  trackingSetup: string;
}): string[] {
  const plan = schedulePlan(args.market);
  const key = plan.mode;
  const label = args.market === "TW" ? "台股" : "美股";
  const jobList = plan.jobIds.join("、");
  return [
    `【市場任務 outbox 核對（必做，清單與任務不得脫節）】追蹤派工為市場層級：${label}只有一組固定時程市場任務（${plan.jobs}），每個 job body 內含${label}追蹤清單；增減個股＝編輯對應市場任務的清單，不建立個股專屬 job、無客製化時程。本次操作已持久化寫入介面資料庫為 market op（market="${key}"，快照＝${label}追蹤清單＋固定時程，以 listPendingScheduleOps 該 op 的 stocks 快照為準），主對話巡檢每 10 分鐘讀取未完成 op 並收斂；本派工任務只是加速轉交，不是唯一路徑。頻率設定為「${FREQUENCY_LABEL[args.frequency]}」，不改變固定市場時程。事件日（財報／月營收／法說／預登記政策事件）公告窗另行升頻每小時，事件出現後降回並移除臨時升頻 job。本次操作 id：${args.opId}；觸發個股 ${args.code} ${args.name}（stockId=${args.stockId}）。【關鍵限制】介面派工任務的執行環境沒有 durable presentation chat owner，直接 cron.add／cron.update／cron.remove 會被拒（已實測）；需要建立或編輯 job 時禁止直接操作，一律依第 3 步轉交主對話 agent。`,
    `1. 先呼叫 listPendingScheduleOps 讀取 opId="${args.opId}" 的 stocks 快照（${label}應有追蹤清單），再以 cron.list 核對排程清單，找出${label}市場任務 job（應有 id：${jobList}；既有 id 不同但節奏正確且 body 清單正確者視為同一組）、以及舊制個股專屬 job（<code>-daily-anchor*、<code>-trading-check-*、*-node-watch 等低頻例外）。逐一 cron.view 讀回市場 job，核對節奏（固定時程）與 body 內追蹤清單是否恰等於快照（不多不少）。`,
    `2. 若市場任務 4 個 job 全數存在且啟用、節奏符合固定時程、body 清單恰等於快照、且無舊制個股專屬 job 殘留：呼叫 reportTrackingScheduleOp（opId="${args.opId}"、status="verified"、mode="${key}"、cronId=錨點 job id、cronIds=[市場任務全部 4 個 job id]、error=""）回報完成。未經清單核對不得回報 verified；只完成清單異動不算成功。`,
    "最新收盤價由使用者端開啟介面時自行拉取已收市收盤價（refreshPricesOnOpen）維護，不走中央配送、無每日價格排程，錨點 job 不需逐檔寫價、價格波動不通知。",
    `3. 若市場 job 缺失、節奏不符、body 清單與快照不一致，或有舊制個股專屬 job 待移除：不要直接 cron.add／cron.update／cron.remove。轉交方式＝本派工任務的最終回覆（派工任務結果會送達主對話）：先以 chat.list 找出使用者主對話（直接對話，非側聊／群聊）的 UUID（供 delivery 陣列填入），再把完整規格寫入最終回覆轉交主對話 agent；最終回覆開頭必須寫「【待主對話收斂市場追蹤任務】」。【明文禁止】派工環境 chat 命名空間僅有 chat.list／chat.read_messages，無 chat.send_message，不得嘗試呼叫，也不得因無此工具而回報 failed——規格寫入最終回覆即完成轉交：(a) 識別：opId="${args.opId}"、market="${key}"、觸發個股 ${args.code} ${args.name}；第 1 步核對結果：市場 job 已存在 id 清單、缺失清單、body 清單與快照差異、待移除舊制個股 job id 清單（無則明寫無）；快照清單逐檔寫入（code＋name）。(b) 應有市場任務（${plan.jobs}）：job id 依序 ${jobList}；全部 schedule timezone 用 Asia/Taipei、timing="exact"；既有 job 若 id 不同但節奏正確，保留既有 id 只編輯 body 清單，不重複建立；缺失 job 用上述 id 建立。不得建立個股專屬 job、週節點或任何低頻例外 job，不得客製化時程。(c) 每個缺失 job 的 cron.add 參數：owner="goal:<該市場追蹤 goal slug>"（主對話先以 tracking.search／goal 清單找出對應 goal slug 填入、找不到先依 skill 建立，不得猜 slug）、execution={kind:"agent"}、mode="task"、enabled=true、predicted_connector_permissions=[]、delivery=[{chat_id:"<主對話 UUID>"}]（填 chat.list 找到的主對話 UUID 原文）、title 明示「${label}市場追蹤」與該 job 時段。(d) 每個市場 job body 開頭都必須明文要求：本任務為${label}市場追蹤任務，追蹤清單為快照逐檔清單（code＋name 全列）；執行時逐檔查核清單內每檔、清單外個股不查核；執行當下完整讀取最新版 ~/workspace/custom-skills/stock_article_critique_tracking/SKILL.md（以檔案最新版為準）並註明版本、一手清單直接查核（美股 SEC EDGAR 公司申報清單／台股公開資訊觀測站公告清單逐筆列舉）、競品固定清單逐家列舉、產業主流敘事每日更新（錨點定稿）、只有一級決定性證據才即時通知、二級於錨點（07:35）彙整；一級事件確認後另呼叫 deliverRecheckQuestion（kind=event、eventLevel=1、附事件標題/摘要/一手來源 URL/事件日期）推送延遲複檢題（只限一級、每週最多 2 題、14 天到期，系統強制；該檔無已決策調研或達週上限時系統會拒絕/延後，照實記錄即可，不要改用二級事件湊題）、查核窗自上次成功覆蓋結束往前重疊 15 分鐘起（降頻不漏窗）、搜尋失敗重試上限 1 次且 partial 缺口只在錨點補掃；市場模式（${label}）寫入各檔 state.md。(e) 清單內每檔的基準、門檻與下一個驗證點：轉交規格必須附上觸發個股 ${args.code} 的實際內容（基準價與基準日、三情境／預期價值若有、門檻 positive／warning／exit、下一個驗證點），取自本次點評結果或 getTracking 既有 detail／追蹤紀錄五檔（state/narrative/model/events/check-log），逐字寫入並要求主對話寫入市場 job body 該檔段落與 state.md；不得只寫「見紀錄」帶過，查不到的明寫缺口、不得推估；其餘清單個股沿用既有 body 段落與紀錄，不重寫。(f) 主對話執行步驟：先以 listPendingScheduleOps／getTracking 確認快照仍為${label}現行清單（已變動則以最新未完成 op 為準，本 op 已被取代時不要執行、回報說明）；先 cron.list 核對、不重複建立；缺失 job 補建、既有 job 以 cron.update 編輯 body 清單至恰等於快照（增減個股只改清單段落）；市場任務 4 個 job 全數存在啟用且清單正確後，逐一移除舊制個股專屬 job 與低頻例外 job（只刪${label}舊制個股 job，不刪市場任務、不刪紀錄檔與其他排程）；以 cron.list＋逐一 cron.view 核對後才呼叫 reportTrackingScheduleOp（opId="${args.opId}"、status="verified"、mode="${key}"、cronId=錨點 job id、cronIds=[市場任務全部 4 個 job id]、goalId/goalSlug=對應 goal 識別、error=""）回寫（回寫前同步 Goals tracking：清單內個股 active、已移除個股關閉）；主對話收斂失敗時（failed 仍屬未完成 op，巡檢會再試），呼叫 reportTrackingScheduleOp（status="failed"、mode="${key}"、cronIds=[已確認存在的市場 job id]、error=失敗原因原文＋缺失哪個 job 或清單差異）並通知使用者、標題明示「${label}市場追蹤任務未完整收斂」。`,
    `4. 規格寫入最終回覆即完成轉交：本次操作維持 pending——不要呼叫 reportTrackingScheduleOp（verified 與 failed 都不要），等主對話收斂、核對市場任務 4 個 job 全數存在啟用且清單等於快照後自行回寫 verified；最終回覆開頭「【待主對話收斂市場追蹤任務】」之後明示「市場任務收斂規格已以本最終回覆轉交主對話，opId=${args.opId} 維持 pending，待主對話／巡檢收斂核對回寫 verified」（分析流程另在 detail.schedule 填 pending），不得宣稱排程已建立，也不得把轉交完成寫成失敗。分析本身可照常完成，其摘要寫在轉交規格之後。`,
    `5. 只有無法產出轉交規格本身（chat.list 找不到主對話 UUID、或完整規格無法產出）才立即呼叫 reportTrackingScheduleOp（opId="${args.opId}"、status="failed"、mode="${key}"、cronId=已存在的錨點 id 或 ""、cronIds=[已確認存在的市場 job id]、error=無法產出轉交規格原因原文＋「請使用者在主對話要求收斂${label}市場追蹤任務」），並通知使用者、標題明示「${label}市場追蹤任務未完整收斂」；介面會顯示失敗並可重試（failed 仍屬未完成 op，巡檢會再試）。不得把失敗只寫進 trackingSetup 自由文字或最終回覆帶過。`,
    ...(args.trackingSetup
      ? [`既有追蹤方式紀錄（供核對節奏與紀錄位置）：${args.trackingSetup}`]
      : []),
  ];
}

function scheduleRemoveLines(args: {
  opId: string;
  code: string;
  name: string;
  market: "US" | "TW";
  knownCrons: string[];
}): string[] {
  const plan = schedulePlan(args.market);
  const key = plan.mode;
  const label = args.market === "TW" ? "台股" : "美股";
  return [
    `任務：使用者在「美股台股跌深標的篩選與分析」介面移除追蹤個股 ${args.code} ${args.name}（${label}）。追蹤派工為市場層級：移除個股＝把該股自${label}市場任務（固定時程 4 個 job：${plan.jobIds.join("、")}）的追蹤清單中刪除並編輯每個 job body；快照清單變空時移除${label}市場任務全部 job；另移除該股舊制個股專屬 job（錨點／查核窗／週節點／低頻例外／事件升頻臨時 job）。無二選一，清單與任務不得脫節。本次操作 id：${args.opId} 已持久化寫入介面資料庫為 market op（market="${key}"，快照＝移除後${label}追蹤清單＋固定時程，以 listPendingScheduleOps 該 op 的 stocks 快照為準；desired=present 表示市場任務保留且清單＝快照，absent 表示快照為空、市場任務全數移除），主對話巡檢每 10 分鐘讀取未完成 op 並收斂；本派工任務只是加速轉交，不是唯一路徑。派工任務不得呼叫 chat.send_message（派工環境無此工具），直接 cron.update／cron.remove 會被 durable owner 拒絕（已實測），需要編輯或移除 job 時一律轉交主對話。`,
    `執行前先呼叫 listPendingScheduleOps 讀取 opId="${args.opId}" 的 stocks 快照並以 getTracking 確認 ${args.code} 目前仍不在追蹤清單；若使用者已復原該股回清單（快照已含該股或本 op 已被取代），不要編輯或移除任何排程，呼叫 reportTrackingScheduleOp（status="verified"、error="個股已復原回清單，移除已取消"）並通知使用者說明即可。`,
    `先以 cron.list 列出排程清單，找出${label}市場任務 job（應有 id：${plan.jobIds.join("、")}）並逐一 cron.view 核對 body 清單；同時找出該股舊制個股專屬 job（名稱、內容或 owner 明確對應 ${args.code} ${args.name}${args.knownCrons.length > 0 ? `；已知舊排程組 id：${args.knownCrons.join("、")}，逐一確認確實對應該股` : ""}）。若市場任務 body 清單已恰等於快照（不含 ${args.code}；快照為空時市場 job 全無）、且該股舊制 job 全無，視為已收斂，核對後呼叫 reportTrackingScheduleOp（opId="${args.opId}"、status="verified"、mode="${key}"、cronId=市場錨點 id 或 ""、cronIds=[市場任務全部 4 個 job id，快照為空填已移除的市場 job id]、error=""）並通知使用者。`,
    "邊界：只編輯市場任務清單與移除該股舊制 job（快照為空時移除市場任務全部 job）；不要刪除追蹤紀錄檔（state/narrative/model/events/check-log）、不要刪除其他市場任務、其他個股段落或 skill 改進等無關排程、不要刪除目標本身。若有候選排程無法確定是否屬於該股舊制 job，不要刪除該候選，改回報 failed 並通知使用者確認。",
    `若需編輯市場 job body、移除市場 job 或移除舊制 job：不要直接 cron.update／cron.remove（派工環境無 durable owner，會被拒）。轉交方式＝本派工任務的最終回覆：先以 chat.list 找出使用者主對話（直接對話，非側聊／群聊）的 UUID，再把收斂規格寫入最終回覆轉交主對話 agent；最終回覆開頭必須寫「【待主對話收斂市場追蹤任務】」，其後逐項寫入：opId="${args.opId}"、market="${key}"、移除個股 ${args.code} ${args.name}、快照清單逐檔（code＋name，快照為空明寫空）、cron.list 核對到的市場 job id 與 body 清單差異、該股舊制 job id 清單。【明文禁止】派工環境無 chat.send_message，不得嘗試呼叫，也不得因無此工具回報 failed——規格寫入最終回覆即完成轉交、op 維持 pending。並要求主對話：先確認快照仍為現行清單（已變動以最新未完成 op 為準）；desired=present 時以 cron.update 把每個市場 job body 清單編輯至恰等於快照（只刪 ${args.code} 段落，其餘個股段落不動），市場 job 缺失者依固定時程補建（id：${plan.jobIds.join("、")}，timezone Asia/Taipei、timing="exact"）；desired=absent 時逐一 cron.remove ${label}市場任務全部 job；另逐一 cron.remove 該股舊制個股專屬 job；完成後以 cron.list＋逐一 cron.view 核對（present：4 個市場 job 存在啟用且清單＝快照、舊制 job 全無；absent：市場 job 與舊制 job 全數消失，含停用狀態）才呼叫 reportTrackingScheduleOp（opId="${args.opId}"、status="verified"、mode="${key}"、cronId=市場錨點 id 或已移除錨點 id、cronIds=[市場任務全部 4 個 job id 或已移除的全部 job id]、error=""）並通知使用者（回寫前關閉該股 Goals tracking 項目）；主對話收斂失敗時（failed 仍屬未完成 op，巡檢會再試）呼叫 reportTrackingScheduleOp（status="failed"、mode="${key}"、cronIds=[已確認存在的市場 job id]、error=原因原文＋未完成項目）並通知使用者、標題明示「${label}市場追蹤任務未完整收斂」。規格寫入最終回覆即完成轉交：本次操作維持 pending——不要呼叫 reportTrackingScheduleOp（verified 與 failed 都不要），等主對話收斂核對後自行回寫 verified；最終回覆開頭「【待主對話收斂市場追蹤任務】」之後明示已轉交、opId=${args.opId} 維持 pending。只有無法產出轉交規格本身（找不到主對話 UUID、或規格無法產出）才呼叫 reportTrackingScheduleOp（status="failed"、error=無法產出轉交規格原因原文＋「請使用者在主對話要求收斂${label}市場追蹤任務」）並通知使用者。`,
  ];
}

/** Spawn a standalone schedule-ensure (repair/restore) task. On spawn
 *  failure the op and the stock's schedule state are marked failed so
 *  the UI shows it immediately with a retry. */
async function spawnScheduleEnsure(
  ctx: Ctx,
  stock: { id: string; code: string; name: string; market: "US" | "TW" },
  operation: ScheduleOperation,
  trackingSetup: string,
): Promise<{ ok: boolean; opId: string; message: string }> {
  const db = ctx.db<typeof schema>();
  const settings = await loadSettings(ctx);
  const frequency =
    settings?.step2.analysis.trackingFrequency ??
    DEFAULT_ANALYSIS_CONDITIONS.trackingFrequency;
  const opId = await createScheduleOp(ctx, stock, operation);
  const spawned = await ctx.agent.spawnTask(
    [
      `任務：確保${stock.market === "TW" ? "台股" : "美股"}市場追蹤任務（固定時程 4 個 job）存在啟用且 body 追蹤清單恰等於 market op 快照（含個股 ${stock.code} ${stock.name}；加入／復原＝把該股編入市場任務清單，缺 job 補建、不重複）。先以 getTracking 確認該股目前仍在追蹤清單；若已不在清單，不要編輯市場任務，呼叫 reportTrackingScheduleOp（opId="${opId}"、status="failed"、error="個股已不在追蹤清單，未收斂市場任務"）後結束。`,
      ...scheduleEnsureLines({
        opId,
        stockId: stock.id,
        code: stock.code,
        name: stock.name,
        market: stock.market,
        frequency,
        trackingSetup,
      }),
      "追蹤紀錄檔（state/narrative/model/events/check-log）沿用既有，不要重建或覆寫內容。完成後以最終回覆回報核對結果（市場任務全部 job id、節奏與清單核對；或需收斂時最終回覆開頭寫「【待主對話收斂市場追蹤任務】」並附完整規格轉交主對話、本次操作維持 pending 待主對話核對回寫；或找不到主對話 UUID／規格無法產出時說明原因與請在主對話要求收斂）。",
    ].join("\n"),
    { dedupeKey: `ensure-tracking-schedule-${stock.id}-${Date.now()}` },
  );
  if (!spawned.ok) {
    await finishScheduleOp(ctx, opId, "failed", "", spawned.error);
    const rows = await db
      .select()
      .from(schema.trackedStocks)
      .where(eq(schema.trackedStocks.id, stock.id))
      .limit(1);
    const row = rows[0];
    if (row) {
      const detail = parseDetail(row.detail);
      detail.schedule = {
        status: "failed",
        cronId: detail.schedule.cronId,
        mode: detail.schedule.mode,
        cronIds: detail.schedule.cronIds,
        checkedAt: new Date().toISOString().slice(0, 10),
        error: spawned.error,
      };
      await db
        .update(schema.trackedStocks)
        .set({ detail: JSON.stringify(detail), updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, stock.id));
    }
    ctx.invalidateQueries();
    return { ok: false, opId, message: spawned.error };
  }
  ctx.invalidateQueries();
  return { ok: true, opId, message: "已送出排程組核對／建立請求（全數核對才算完成）。" };
}

// Previous snapshot summary carried into a re-analysis so the agent updates
// the existing tracking instead of starting from a blank slate.
function snapshotContext(
  code: string,
  name: string,
  currency: string,
  d: TrackedDetail,
): string {
  const parts = [
    `既有追蹤快照（${code} ${name}，重新點評前）：skill 版本 ${d.skillVersion || "未記錄"}、評分 ${d.score ?? "—"}/10、基準價 ${currency}${d.basePrice ?? "—"}（${d.baseDate || "日期未記錄"}）、預期價值 ${currency}${d.expectedValue ?? "—"}。`,
  ];
  if (d.scenarios.length > 0) {
    parts.push(
      `既有三情境：${d.scenarios.map((s) => `${s.label} ${s.probability}% 價值 ${s.value}`).join("；")}。`,
    );
  }
  if (d.critique) parts.push(`既有點評結論：${d.critique.slice(0, 1200)}`);
  if (d.baseline) parts.push(`既有基準與現況：${d.baseline.slice(0, 800)}`);
  const th = [
    d.thresholds.positive.length ? `正面 ${d.thresholds.positive.join("；")}` : "",
    d.thresholds.warning.length ? `警訊 ${d.thresholds.warning.join("；")}` : "",
    d.thresholds.exit.length ? `退場 ${d.thresholds.exit.join("；")}` : "",
  ].filter(Boolean);
  if (th.length) parts.push(`既有可證偽門檻：${th.join("｜")}`);
  if (d.narrative.content) {
    parts.push(
      `既有產業主流敘事（${d.narrative.strength || "強度未記錄"}，更新 ${d.narrative.updated || "未記錄"}）：${d.narrative.content.slice(0, 600)}`,
    );
  }
  if (d.nextVerification) parts.push(`既有下一個驗證點：${d.nextVerification}`);
  if (d.trackingSetup) parts.push(`既有追蹤方式：${d.trackingSetup}`);
  return parts.join("\n").slice(0, 3900);
}

async function spawnAnalysis(
  ctx: Ctx,
  job: {
    id: string;
    code: string;
    name: string;
    market: "US" | "TW";
    articleText: string;
    articleUrl: string;
    sourceKind: SourceKind;
    // Screening snapshot auto-carried from the stock detail page (industry,
    // price, drawdown, lows, existing deep-analysis summary), if any.
    context?: string;
    // "reanalyze" updates an existing tracked stock in place (same row,
    // existing tracking records/schedule) instead of adding a new one.
    mode?: "new" | "reanalyze";
    // Schedule-operation id the task must report verified/failed
    // against (see scheduleEnsureLines); created by the caller.
    scheduleOpId: string;
    trackingSetup?: string;
  },
): Promise<{ ok: true; taskId: string } | { ok: false; message: string }> {
  const hasArticle = job.sourceKind !== "synthesized";
  const isVideo = job.sourceKind === "video";
  const reanalyze = job.mode === "reanalyze";
  // Analysis conditions from the 管理頁 page, carried into the task.
  const settings = await loadSettings(ctx);
  const cond: AnalysisConditions =
    settings?.step2.analysis ?? DEFAULT_ANALYSIS_CONDITIONS;
  const enabledDims = (settings?.step2.dimensions ?? []).filter((d) => d.enabled);
  const analysisPlan = schedulePlan(job.market);
  const lines: string[] = [
    reanalyze
      ? `任務：對已在追蹤清單的個股 ${job.code} ${job.name}（${job.market === "TW" ? "台股" : "美股"}）重新點評並更新該檔追蹤，結果寫回介面追蹤區同一筆紀錄（紀錄 id：${job.id}），不要新增重複的追蹤列。`
      : `任務：對個股 ${job.code} ${job.name}（${job.market === "TW" ? "台股" : "美股"}）執行分析並建立追蹤，結果寫回介面追蹤區（紀錄 id：${job.id}）。`,
    "",
    "分析條件（使用者在「管理頁」頁設定，須實際套用）：",
    enabledDims.length > 0
      ? `- 第二步分析維度（啟用中，點評須逐項涵蓋並在 critique 中對應呈現）：${enabledDims.map((d) => (d.note ? `${d.name}（${d.note}）` : d.name)).join("；")}。`
      : "- 第二步分析維度：使用者尚未自訂，依 skill 完整版流程涵蓋財報、法說、產業週期、產品定位／研發、營運策略、挑戰、機會與驗證指標。",
    `- 未提供來源時，多空觀點搜尋期間為過去 ${cond.searchMonths} 個月內。`,
    `- 建立／維持持續追蹤（加入追蹤清單必然編入對應市場任務清單，市場任務固定時程 4 個 job 缺一不可），追蹤頻率：${FREQUENCY_LABEL[cond.trackingFrequency]}；只有決定性證據才通知使用者。排程核對契約見下方【市場任務 outbox 核對】，失敗必須獨立揭露、不得只寫自由文字。`,
    "",
  ];
  if (job.context?.trim()) {
    lines.push(
      reanalyze
        ? "介面自動帶入該檔既有追蹤快照作為重新點評的起點："
        : "使用者自跌深篩選清單的個股分析頁加入，介面自動帶入以下背景快照（研究資料日期與價格日期如內文所示，非即時報價）：",
      reanalyze ? "----- 既有追蹤快照開始 -----" : "----- 篩選快照開始 -----",
      job.context.trim(),
      reanalyze ? "----- 既有追蹤快照結束 -----" : "----- 篩選快照結束 -----",
      reanalyze
        ? "使用方式：與既有結論對照——明說哪些判斷維持、哪些因新證據修正（情境機率／價值／門檻／敘事強度若變動，寫明變動原因與證據）；所有關鍵數字仍須以一手清單重新查核至最新，基準價以查核到的最新收盤為準並註明日期，不得沿用舊基準價。既有結論若與最新一手資料矛盾，以一手資料為準並在點評中指出。"
        : "使用方式：作為分析起點與跌深背景（回撤幅度、低點位置、既有深度分析結論若有），但所有關鍵數字仍須以一手清單重新查核至最新，不得把快照價格當作現價或基準價直接沿用；基準價以查核到的最新收盤為準並註明日期。既有深度分析若與最新一手資料矛盾，以一手資料為準並在點評中指出。",
      "",
    );
  }
  if (isVideo) {
    lines.push(
      "來源為影音（影片／Podcast／音訊），流程分兩段，不得跳段：",
      "第一段（先做）：在執行當下完整讀取 ~/workspace/custom-skills/video_viewpoint_reconstruction/SKILL.md 全文並依其執行——同時取得聲音與畫面（優先既有字幕／逐字稿，被限流或品質不足時改本地轉錄、不要反覆重試被限流來源；下載或開啟影片本體定格抽幀，逐幀讀圖表、數字、字卡與標題），視覺與口述交叉對照（每個關鍵主張標明來源是畫面、口述或兩者一致，數字與期間口徑不一致單獨列出，口述未提但畫面呈現、畫面未呈現但口述主張的落差都要列），理解後重構為觀點文章（作者核心結論、論證鏈、事實／推論／預測／價值判斷分層、關鍵假設與未提面向），交付重構文章、不是字幕稿；逐字稿僅作內部理解與查核依據。純音訊無畫面時，視覺步驟改查節目資訊、章節與附帶圖表連結，並明說無畫面可對照。記錄取得方式與限制（自動字幕／本地轉錄／抽幀密度）。",
      `影音網址：${job.articleUrl}（開啟取得標題、頻道／作者、上傳日期與長度；讀不到或無法轉錄時在結果中說明缺口，不要以標題或摘要充數）`,
      ...(job.articleText.trim()
        ? ["使用者另附文字（可能為逐字稿或筆記，僅作輔助、仍須依影音本體重構）：", "----- 附帶文字開始 -----", job.articleText, "----- 附帶文字結束 -----"]
        : []),
      "第二段（接續）：把第一段重構的觀點文章當作點評對象，完整讀取 ~/workspace/custom-skills/stock_article_critique_tracking/SKILL.md 最新版全文（以檔案最新版為準），依 skill 完整版流程點評並建立追蹤，在結果註明使用的 skill 版本號。不得用記憶或摘要代替；點評中須納入視覺與口述不一致處。",
      "",
    );
  } else {
    lines.push(
      "第一步（必做）：在執行當下完整讀取 ~/workspace/custom-skills/stock_article_critique_tracking/SKILL.md 最新版全文（以檔案最新版為準），依 skill 完整版流程執行，並在結果註明使用的 skill 版本號。不得用記憶或摘要代替。",
      "",
    );
  }
  if (isVideo) {
    // Source handling covered above; critique requirements follow below.
  } else if (hasArticle) {
    lines.push(
      "使用者已提供完整個股投資文章，依 skill 直接點評該文章：拆解作者結論與關鍵假設、查核事實、產業主流敘事座標、三情境估值與機率、可證偽門檻、評分。",
    );
    if (job.articleUrl) {
      lines.push(
        `文章網址：${job.articleUrl}（請開啟讀取全文；讀不到時在結果中說明缺口）`,
        "若開啟後發現來源其實是影音（影片／Podcast／音訊），先完整讀取並執行 ~/workspace/custom-skills/video_viewpoint_reconstruction/SKILL.md（聲音轉錄＋畫面抽幀、視覺與口述交叉對照、重構觀點文章非字幕稿），再接續點評與追蹤；不得以字幕稿或摘要直接進分析。此情況下 articleKind 填 \"video\"、articleText 填重構觀點文章全文。",
      );
    }
    if (job.articleText.trim()) {
      lines.push("文章全文如下（使用者提供）：", "----- 文章開始 -----", job.articleText, "----- 文章結束 -----");
    }
  } else {
    lines.push(
      `使用者未提供文章。先搜尋網路上「過去 ${cond.searchMonths} 個月內」針對該股的多空觀點（期間依管理頁設定）：多方與空方來源都要找（券商／媒體／法說解讀／投資人文章等），每項觀點註明來源與日期，只用實際搜尋到的來源與 URL，不得捏造。`,
      "再綜合整理生成一篇個股投資文章：完整呈現多方論點、空方論點、雙方證據與分歧點，標明「綜合生成文章，非單一作者原文」，並列出來源清單。避免稻草人：空方與多方都要用其最強版本。",
      "然後把這篇綜合生成文章當作點評對象，依同一 skill 分析：拆解假設、查核事實、敘事座標、三情境估值與機率、門檻、評分，並在點評中明說對象為綜合生成文章。",
    );
  }
  lines.push(
    "",
    "查核要求：一手清單直接查核——美股開 SEC EDGAR 公司申報清單逐筆列舉（含 Form 4/144、13D/G），台股開公開資訊觀測站公告清單分開列舉應申報類別；不得只靠搜尋摘要。數字註明日期、幣別與單位；查不到的寫明缺口，不推估填補。",
    "估值要求：三情境（樂觀/中性/悲觀）機率合計 100%，各情境價值與假設說明、預期價值、安全邊際、敘事溢價、敏感度最脆弱假設，依 skill 估值規格。",
    reanalyze
      ? `更新追蹤：更新該股既有追蹤紀錄五檔（state/narrative/model/events/check-log）；排程依下方【市場任務 outbox 核對】先以 cron.list 核對市場任務（清單含本檔、缺失 job 轉交主對話收斂、op 維持 pending 由巡檢兜底，不得假設既有任務還在，也不得直接 cron.add／cron.update）。把實際追蹤方式（市場模式、固定節奏、紀錄位置、市場任務全部 job id；轉交時註明已轉交主對話與 opId）寫入 trackingSetup，排程核對結果另以結構化 detail.schedule 回報。`
      : `建立追蹤：依 skill 建立該股追蹤紀錄五檔（state/narrative/model/events/check-log）；排程依下方【市場任務 outbox 核對】先以 cron.list 核對，缺失 job 或清單不一致轉交主對話收斂市場任務、op 維持 pending 由巡檢兜底（不得直接 cron.add／cron.update）。把實際追蹤方式（市場模式、固定節奏、紀錄位置、市場任務全部 job id；轉交時註明已轉交主對話與 opId）寫入 trackingSetup，排程核對結果另以結構化 detail.schedule 回報。`,
    ...scheduleEnsureLines({
      opId: job.scheduleOpId,
      stockId: job.id,
      code: job.code,
      name: job.name,
      market: job.market,
      frequency: cond.trackingFrequency,
      trackingSetup: job.trackingSetup ?? "",
    }),
    "",
    `篩選母體同步（必做）：本檔已加入追蹤清單，須同步加入篩選清單母體。以與每週更新相同口徑抓取價格序列（Yahoo Finance chart API adjclose 日線；美股代號本身、台股上市 .TW／上櫃 .TWO 先確認；抓取窗至少涵蓋近 183 天，技術指標需更長窗時比照每週更新擴大），計算 price／price_date（最新收盤，台股 price 為未調整收盤、其餘 adjclose 口徑）、92 天窗最大回撤 max_drawdown_3m_pct 與 dd_high_date/dd_high_price/dd_low_date/dd_low_price、183 天窗低點 low_6m/low_6m_date 與 dist_from_6m_low_pct，呼叫 saveTrackingUniverseExtra 寫入 stock 物件（code="${job.code}"、name="${job.name}"、market="${job.market}"、ticker、industry、source="tracking"，台股另帶 listing；indicators 若已計算可一併附上，歷史不足填 null，不要推估）。抓取失敗（HTTP 429 硬停止）時不要編造數字，在 saveAnalysisResult 的 detail.error 或 critique 中註明母體同步失敗原因，追蹤點評本身照常完成。`,
    `篩選分析同步（必做）：點評完成後，另呼叫 saveScreeningAnalysis 把本檔深度分析寫入篩選清單個股頁（analysis 物件：code="${job.code}"、name、market="${job.market}"、industry、analysis_date 為點評日期、financials_1y{summary,metrics}、earnings_calls、industry_cycle、product_positioning_rd、operating_strategy、challenges、opportunities、key_verification_indicators、sources{title,url,date}，內容依管理頁啟用維度與本次點評事實），並依分析分類 investment_tags（固定 12 類詞彙、2–3 個）與 investment_tag_basis（每標籤一句、引用具體事實），使篩選清單與個股頁顯示投資屬性標籤。`,
    `完成後呼叫 saveAnalysisResult 寫回：id="${job.id}"、status="done"，detail 含 skillVersion（點評 skill 版本）、score、basePrice、baseDate、expectedValue、bearValue（悲觀情境價，與 expectedValue／baseDate 同一 model 基準；無情境模型填 null）、scenarios、baseline、critique（完整點評結論${isVideo ? "，開頭註明影音取得方式與視覺／口述不一致處" : ""}）、articleTitle（${isVideo ? "影音標題＋頻道／作者＋上傳日期" : "文章標題"}）、articleText（${isVideo ? "重構觀點文章全文，非字幕稿" : hasArticle ? "使用者文章可留空，系統會保留原文" : "綜合生成文章全文"}）、articleUrl、articleKind（"${isVideo ? "video" : hasArticle ? "provided" : "synthesized"}"）、thresholds（positive/warning/exit）、narrative（strength/content/support/oppose/updated）、events、checks（本次點評紀錄一筆，重新點評時併入既有近期紀錄）、sources（實際使用來源，URL 逐字${isVideo ? "，含影音來源" : ""}）、nextVerification、trackingSetup、schedule（結構化排程核對結果：排程組已齊全並經 cron.list 核對時 {status:"verified",mode:"tw"（台股）/"us"（美股）依上市市場、不得填 weekly/monthly,cronId:錨點 job id,cronIds:[市場任務全部 ${analysisPlan.expected} 個 job id],checkedAt:核對日期,error:""} 並已呼叫 reportTrackingScheduleOp 回報 verified；排程未齊時 {status:"pending",mode:市場型模式 "tw"/"us",cronId:已存在錨點 id 或 "",cronIds:[已確認存在的 job id],checkedAt:日期,error:"市場任務待主對話巡檢收斂（market op 已持久化）＋缺失 job 或清單差異"}，op 維持 pending 不回報 failed）、error=""。排程未齊不阻塞分析完成：分析照常 status="done" 寫回，個股頁分開顯示分析完成與排程待核對；市場任務未全數核對成功時不得把 schedule 填 verified。`,
    "若因資料不足或工具失敗無法完成，仍呼叫 saveAnalysisResult，status=\"failed\"，detail.error 寫明原因，其餘欄位填已知的部分（未知填空字串/null/空陣列）；排程核對結果照樣以 detail.schedule 回報（已齊全填 verified 並呼叫 reportTrackingScheduleOp，未齊填 pending、op 維持 pending 由主對話巡檢收斂），不得因分析失敗省略。最終回覆必須明示市場任務核對結果（已核對市場任務全部 job id 與清單，或【待主對話收斂市場追蹤任務】＋完整規格），不得只報分析完成。",
    "邊界：研究分析與情境判讀，不是個人化買賣建議；不推定使用者持有該股。",
  );
  const result = await ctx.agent.spawnTask(lines.join("\n"), {
    expectsAction: "saveAnalysisResult",
    dedupeKey: `stock-analysis-${job.id}`,
  });
  if (!result.ok) return { ok: false, message: result.error };
  return { ok: true, taskId: result.taskId };
}


// Indicator computation handed verbatim to the weekly-refresh agent task so
// every refresh uses identical formulas (RSI14 Wilder, MACD 12/26/9,
// KD 9/3/3, MA bias/alignment, Bollinger 20/2 %B, ATR14 Wilder, volume
// ratio 5/20, 52-week position, 63-session relative strength vs index).
const INDICATORS_PY = `
import bisect
import math


def _ema(vals, n):
    k = 2 / (n + 1)
    out = []
    e = None
    for v in vals:
        e = v if e is None else v * k + e * (1 - k)
        out.append(e)
    return out


def _rsi14(closes):
    n = 14
    if len(closes) <= n:
        return None
    ag = sum(max(closes[i] - closes[i - 1], 0) for i in range(1, n + 1)) / n
    al = sum(max(closes[i - 1] - closes[i], 0) for i in range(1, n + 1)) / n
    for i in range(n + 1, len(closes)):
        d = closes[i] - closes[i - 1]
        ag = (ag * (n - 1) + max(d, 0)) / n
        al = (al * (n - 1) + max(-d, 0)) / n
    if al == 0:
        return 100.0
    return 100 - 100 / (1 + ag / al)


def _sma(vals, n):
    return sum(vals[-n:]) / n if len(vals) >= n else None


def compute_indicators(bars, index_by_date):
    """bars: 由舊到新 dict 清單 {date, open, high, low, close(adjclose), volume}；
    index_by_date: {ISO 日期: 指數收盤}。歷史不足的指標填 None，不推估。"""
    closes = [b["close"] for b in bars]
    price = closes[-1]
    out = {"indicator_date": bars[-1]["date"]}

    def put(key, v):
        out[key] = round(v, 4) if v is not None else None

    put("rsi14", _rsi14(closes))
    if len(closes) >= 35:
        dif = [a - b for a, b in zip(_ema(closes, 12), _ema(closes, 26))]
        sig = _ema(dif, 9)
        put("macd_diff", dif[-1])
        put("macd_signal", sig[-1])
        put("macd_hist", dif[-1] - sig[-1])
        put("macd_hist_pct", (dif[-1] - sig[-1]) / price * 100 if price else None)
    else:
        for key in ("macd_diff", "macd_signal", "macd_hist", "macd_hist_pct"):
            put(key, None)
    if len(bars) >= 9:
        k = d = 50.0
        for i in range(8, len(bars)):
            win = bars[i - 8:i + 1]
            hh = max(b["high"] for b in win)
            ll = min(b["low"] for b in win)
            rsv = 50.0 if hh == ll else (closes[i] - ll) / (hh - ll) * 100
            k = 2 / 3 * k + 1 / 3 * rsv
            d = 2 / 3 * d + 1 / 3 * k
        put("kd_k", k)
        put("kd_d", d)
    else:
        put("kd_k", None)
        put("kd_d", None)
    ma = {}
    for n in (20, 60, 200):
        ma[n] = _sma(closes, n)
        put("ma%d" % n, ma[n])
        put("bias_ma%d_pct" % n,
            (price / ma[n] - 1) * 100 if ma[n] else None)
    if ma[20] and ma[60] and ma[200]:
        out["ma_alignment"] = (
            "bullish" if ma[20] > ma[60] > ma[200]
            else "bearish" if ma[20] < ma[60] < ma[200]
            else "tangled")
    else:
        out["ma_alignment"] = None
    if len(closes) >= 20:
        win = closes[-20:]
        mid = sum(win) / 20
        sd = math.sqrt(sum((x - mid) ** 2 for x in win) / 20)
        upper, lower = mid + 2 * sd, mid - 2 * sd
        put("bollinger_pct_b",
            (price - lower) / (upper - lower) if upper > lower else None)
        put("bollinger_dist_lower_pct",
            (price / lower - 1) * 100 if lower else None)
    else:
        put("bollinger_pct_b", None)
        put("bollinger_dist_lower_pct", None)
    if len(bars) > 14:
        trs = []
        for i in range(1, len(bars)):
            trs.append(max(bars[i]["high"] - bars[i]["low"],
                           abs(bars[i]["high"] - closes[i - 1]),
                           abs(bars[i]["low"] - closes[i - 1])))
        atr = sum(trs[:14]) / 14
        for tr in trs[14:]:
            atr = (atr * 13 + tr) / 14
        put("atr14", atr)
        put("atr_pct", atr / price * 100 if price else None)
    else:
        put("atr14", None)
        put("atr_pct", None)
    vols = [b.get("volume") or 0 for b in bars]
    if len(vols) >= 20 and sum(vols[-20:]) > 0:
        put("volume_ratio", (sum(vols[-5:]) / 5) / (sum(vols[-20:]) / 20))
    else:
        put("volume_ratio", None)
    if len(closes) >= 252:
        win = closes[-252:]
        hi, lo = max(win), min(win)
        put("high_52w", hi)
        put("low_52w", lo)
        put("drawdown_52w_pct", (price / hi - 1) * 100 if hi else None)
        put("dist_52w_low_pct", (price / lo - 1) * 100 if lo else None)
    else:
        for key in ("high_52w", "low_52w", "drawdown_52w_pct", "dist_52w_low_pct"):
            put(key, None)
    rs = None
    if len(bars) > 63 and index_by_date:
        start = bars[-64]
        dates = sorted(index_by_date)
        i0 = bisect.bisect_right(dates, start["date"]) - 1
        i1 = bisect.bisect_right(dates, bars[-1]["date"]) - 1
        if i0 >= 0 and i1 > i0 and start["close"]:
            stock_ret = price / start["close"] - 1
            idx_ret = index_by_date[dates[i1]] / index_by_date[dates[i0]] - 1
            rs = (stock_ret - idx_ret) * 100
    put("relative_strength_3m_pp", rs)
    return out
`;

// ---------------------------------------------------------------------------
// v19 精選 (featured) snapshot: deep-drawdown mispricing grades (A/B/未達）
// and the degraded four-dimension score (relative drawdown 18.75% /
// valuation 25% / quality 31.25% / risk 25%; the divergence dimension is
// disabled because consensus EPS history is not available from free
// sources). The 2026-12-18 computation (721 stocks, base dates US
// 2026-12-15 / TW 2026-12-16, score coverage 99.3%) is bundled with the
// client as the baseline; saveFeaturedSnapshot writes a newer computation
// (the full v19-featured.json shape) over it, trimmed server-side to the
// fields the interface shows. Tracked stocks are carried in the same list
// with is_tracking=true and shown in their own section, never ranked.
// The snapshot's is_tracking / risk_reward / next_verification are frozen
// at computation time; the client overlays the live tracking list on
// every render (mergeFeaturedWithTracking in client/src/featured.ts), so
// a stock added to tracking after the computation (群創 3481 on
// 2026-12-18) immediately leaves the ranking for the tracked section
// with its 風報比 from the tracking record, and a removed stock returns
// to the ranking — neither waits for the weekly recomputation. Research
// tool, not investment advice; grades/scores are unvalidated.
// ---------------------------------------------------------------------------

const featuredStockSchema = z.object({
  code: z.string(),
  name: z.string(),
  market: z.enum(["US", "TW"]),
  industry: z.string(),
  grade: z.enum(["A", "B", "未達"]),
  score_total: z.number().nullable(),
  score_components: z.object({
    relative_drawdown: z.number().nullable(),
    valuation: z.number().nullable(),
    quality: z.number().nullable(),
    risk: z.number().nullable(),
  }),
  score_missing: z.array(z.string()),
  risk_label: z.string(),
  major_flags: z.array(z.string()),
  risk_reward: z.number().nullable(),
  risk_reward_label: z.string(),
  next_verification: z
    .object({ date: z.string().nullable(), label: z.string() })
    .nullable(),
  is_tracking: z.boolean(),
  price: z.number(),
  price_date: z.string(),
  max_drawdown_3m_pct: z.number(),
  rel_weakness_pp: z.number().nullable(),
  industry_rel_pp: z.number().nullable(),
  quality_gate: z.object({ pass: z.boolean(), status: z.string() }),
  valuation_metric: z.string().nullable(),
  valuation_multiple: z.number().nullable(),
  rank_in_market_ab: z.number().nullable(),
});

const featuredSnapshotSchema = z.object({
  meta: z.object({
    version: z.string(),
    disclaimer: z.string(),
    degraded_reason: z.string(),
    weights_pct: z.object({
      relative_drawdown: z.number(),
      valuation: z.number(),
      quality: z.number(),
      risk: z.number(),
    }),
    generated_at_taipei: z.string(),
    base_dates: z.object({ US: z.string(), TW: z.string() }),
    base_date_note: z.string(),
    score_coverage_pct: z.number(),
    score_incomplete_n: z.number(),
    gaps: z.array(z.string()),
  }),
  summary: z.object({
    US: z.object({
      universe_n: z.number(),
      grade_counts: z.object({
        A: z.number(),
        B: z.number(),
        未達: z.number(),
      }),
    }),
    TW: z.object({
      universe_n: z.number(),
      grade_counts: z.object({
        A: z.number(),
        B: z.number(),
        未達: z.number(),
      }),
    }),
  }),
  stocks: z.array(featuredStockSchema),
});

type FeaturedSnapshot = z.infer<typeof featuredSnapshotSchema>;

// Loose shape of the full v19-featured.json computation output; only the
// fields the interface shows are kept (same trim as the bundled baseline).
const featuredFileSchema = z.object({
  meta: z.object({
    version: z.string().default("v19"),
    disclaimer: z.string().default("研究工具，不是買賣建議。"),
    degraded_reason: z.string().default(""),
    weights_pct: z.object({
      relative_drawdown: z.number(),
      valuation: z.number(),
      quality: z.number(),
      risk: z.number(),
    }),
    generated_at_taipei: z.string(),
    base_dates: z.object({ US: z.string(), TW: z.string() }),
    base_date_note: z.string().default(""),
    coverage: z
      .object({
        score_total: z.object({
          ALL: z.object({ pct: z.number() }),
        }),
      })
      .optional(),
    score_coverage_pct: z.number().optional(),
    score_incomplete_n: z.number().default(0),
    gaps: z.array(z.string()).default([]),
  }),
  summary: featuredSnapshotSchema.shape.summary,
  stocks: z.array(
    featuredStockSchema.extend({
      quality_gate: z.object({
        pass: z.boolean(),
        status: z.string(),
      }).passthrough(),
    }).passthrough(),
  ),
});

function trimFeaturedFile(
  raw: z.infer<typeof featuredFileSchema>,
): FeaturedSnapshot {
  return {
    meta: {
      version: raw.meta.version,
      disclaimer: raw.meta.disclaimer,
      degraded_reason: raw.meta.degraded_reason,
      weights_pct: raw.meta.weights_pct,
      generated_at_taipei: raw.meta.generated_at_taipei,
      base_dates: raw.meta.base_dates,
      base_date_note: raw.meta.base_date_note,
      score_coverage_pct:
        raw.meta.score_coverage_pct ??
        raw.meta.coverage?.score_total.ALL.pct ??
        0,
      score_incomplete_n: raw.meta.score_incomplete_n,
      gaps: raw.meta.gaps,
    },
    summary: raw.summary,
    stocks: raw.stocks.map((s) => ({
      code: s.code,
      name: s.name,
      market: s.market,
      industry: s.industry,
      grade: s.grade,
      score_total: s.score_total,
      score_components: s.score_components,
      score_missing: s.score_missing,
      risk_label: s.risk_label,
      major_flags: s.major_flags,
      risk_reward: s.risk_reward,
      risk_reward_label: s.risk_reward_label,
      next_verification: s.next_verification,
      is_tracking: s.is_tracking,
      price: s.price,
      price_date: s.price_date,
      max_drawdown_3m_pct: s.max_drawdown_3m_pct,
      rel_weakness_pp: s.rel_weakness_pp,
      industry_rel_pp: s.industry_rel_pp,
      quality_gate: { pass: s.quality_gate.pass, status: s.quality_gate.status },
      valuation_metric: s.valuation_metric,
      valuation_multiple: s.valuation_multiple,
      rank_in_market_ab: s.rank_in_market_ab,
    })),
  };
}

// Bundled baseline content lives server-side only (2026-12-22 security
// fix): the screening universe, featured snapshot and baseline
// analyses are NOT in the client bundle, so an unconsented install
// cannot extract list/report content from the delivered JavaScript.
// Locked/consented installs receive the baseline through the gated
// getScreening / getFeatured / getScreeningAnalysis actions until a
// newer stored snapshot or central release replaces it.
interface BaselineDataFile {
  meta: z.infer<typeof screeningMetaSchema> & { sources?: string[] };
  universe: ScreeningStock[];
  analyses: Record<string, unknown>[];
}
const BASELINE_DATA = rawBaselineData as unknown as BaselineDataFile;
const BASELINE_FEATURED = ((): FeaturedSnapshot | null => {
  const parsed = featuredSnapshotSchema.safeParse(rawFeaturedBaseline);
  return parsed.success ? parsed.data : null;
})();
function baselineAnalysis(
  market: "US" | "TW",
  code: string,
): ScreeningAnalysis | null {
  const key = analysisKey(market, code);
  const raw = BASELINE_DATA.analyses.find(
    (a) =>
      typeof a.code === "string" &&
      typeof a.market === "string" &&
      analysisKey(a.market as "US" | "TW", a.code) === key,
  );
  if (!raw) return null;
  const parsed = screeningAnalysisSchema.safeParse({
    ...raw,
    analysis_date:
      typeof raw.analysis_date === "string" ? raw.analysis_date : "2026-12-16",
  });
  return parsed.success ? normalizeScreeningAnalysis(parsed.data) : null;
}
// Parsed bundled analyses by `US:CODE` / `TW:CODE` key, computed once at
// module load: getAnalysisProgress reads the analyzed key set, dates and
// investment tags from here instead of re-parsing the whole bundle
// on every call. Entries that fail the
// analysis schema are excluded, so a malformed bundled entry shows as
// pending rather than analyzed-but-unreadable.
const BUNDLED_ANALYSES: Map<string, ScreeningAnalysis> = (() => {
  const map = new Map<string, ScreeningAnalysis>();
  for (const raw of BASELINE_DATA.analyses) {
    if (typeof raw.code !== "string" || typeof raw.market !== "string") {
      continue;
    }
    if (raw.market !== "US" && raw.market !== "TW") continue;
    const key = analysisKey(raw.market, raw.code);
    if (map.has(key)) continue;
    const parsed = baselineAnalysis(raw.market, raw.code);
    if (parsed) map.set(key, parsed);
  }
  return map;
})();
const BUNDLED_ANALYZED_KEYS: string[] = [...BUNDLED_ANALYSES.keys()];

const getFeaturedResponse = z.object({
  snapshot: featuredSnapshotSchema.nullable(),
  savedAt: z.string().nullable(),
});

// Last-screen state the interface restores after a reload (see ui_state
// in schema.ts). `values` is the client's own navigation/filter/scroll
// map; the server only checks the envelope and keeps the newest write.
const uiStateBlobSchema = z.object({
  updatedAt: z.number().finite(),
  values: z.record(z.string(), z.unknown()),
});
const getUiStateResponse = z.object({
  state: uiStateBlobSchema.nullable(),
});

// ---------------------------------------------------------------------------
// Stock resolution for the simplified manual-add form （代號或公司名稱擇一）:
// the user types one query, the interface pops a confirmation dialog with
// the located stock or possible candidates. Sources, best-effort merged:
// tracked stocks + stored screening universe (always available), Yahoo
// Finance search (codes and English names; it rejects CJK queries), and
// the TWSE / TPEx listed-company lists (Chinese names and TW codes).
// External failures never block the flow — the dialog falls back to
// manual code/name/market entry when nothing is located.
// ---------------------------------------------------------------------------

interface StockCandidate {
  code: string;
  name: string;
  market: "US" | "TW";
  industry: string;
  source: string;
  alreadyTracked: boolean;
  score: number;
}

function normalizeForMatch(s: string): string {
  const tokens = s
    .toLowerCase()
    .replace(/[.,'’\-_/()（）]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  // Drop corporate suffixes so "UiPath" exactly matches "UiPath, Inc.".
  const suffixes = new Set([
    "inc",
    "corp",
    "corporation",
    "ltd",
    "limited",
    "company",
    "co",
    "plc",
    "sa",
    "nv",
  ]);
  while (tokens.length > 1 && suffixes.has(tokens[tokens.length - 1] ?? ""))
    tokens.pop();
  return tokens.join(" ");
}

// Common names users actually type when the brand / former name / Chinese
// name differs from the listed company name — "Google" for Alphabet
// (GOOG/GOOGL), "Facebook" for Meta, 輝達 for Nvidia, TSMC for 台積電.
// Without these, literal matching scores 0 and the stock is dropped even
// when Yahoo search returns it. Mirrored in client Tracking.tsx
// localMatchScore so the local fallback behaves the same.
const STOCK_ALIASES: Record<string, string[]> = {
  GOOG: ["Google", "谷歌", "YouTube"],
  GOOGL: ["Google", "谷歌", "YouTube"],
  META: ["Facebook", "臉書", "Instagram", "WhatsApp"],
  NVDA: ["輝達", "英偉達"],
  AAPL: ["蘋果"],
  MSFT: ["微軟"],
  AMZN: ["亞馬遜"],
  TSLA: ["特斯拉"],
  AMD: ["超微"],
  AVGO: ["博通"],
  QCOM: ["高通"],
  INTC: ["英特爾"],
  ORCL: ["甲骨文"],
  NFLX: ["奈飛", "網飛"],
  MU: ["美光"],
  ARM: ["安謀"],
  CSCO: ["思科"],
  CRM: ["賽富時"],
  ABNB: ["愛彼迎"],
  PDD: ["拼多多"],
  "BRK.B": ["波克夏"],
  XYZ: ["Square"],
  ASML: ["艾司摩爾"],
  MRVL: ["邁威爾"],
  SMCI: ["美超微"],
  DELL: ["戴爾"],
  AMAT: ["應用材料"],
  COST: ["好市多"],
  WMT: ["沃爾瑪"],
  DIS: ["迪士尼"],
  SBUX: ["星巴克"],
  MCD: ["麥當勞"],
  NKE: ["耐吉", "耐克"],
  KO: ["可口可樂"],
  PG: ["寶僑"],
  JNJ: ["嬌生"],
  PFE: ["輝瑞"],
  LLY: ["禮來"],
  JPM: ["摩根大通", "小摩"],
  GS: ["高盛"],
  C: ["花旗"],
  BAC: ["美國銀行"],
  MA: ["萬事達"],
  BLK: ["貝萊德"],
  BX: ["黑石"],
  BA: ["波音"],
  XOM: ["埃克森美孚"],
  CVX: ["雪佛龍"],
  "2330": ["TSMC"],
};

function matchScore(query: string, code: string, names: string[]): number {
  const q = query.trim();
  const qUpper = q.toUpperCase();
  const qNorm = normalizeForMatch(q);
  const codeUpper = code.toUpperCase();
  let score = 0;
  if (codeUpper === qUpper) score = Math.max(score, 100);
  else if (qUpper.length >= 2 && codeUpper.startsWith(qUpper))
    score = Math.max(score, 70);
  else if (qUpper.length >= 3 && codeUpper.includes(qUpper))
    score = Math.max(score, 50);
  for (const name of [...names, ...(STOCK_ALIASES[codeUpper] ?? [])]) {
    const nNorm = normalizeForMatch(name);
    if (!nNorm || !qNorm) continue;
    if (nNorm === qNorm) score = Math.max(score, 95);
    else if (nNorm.startsWith(qNorm)) score = Math.max(score, 82);
    else if (qNorm.length >= 2 && nNorm.includes(qNorm))
      score = Math.max(score, 62);
  }
  return score;
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

const US_EXCHANGES = new Set([
  "NMS",
  "NGM",
  "NCM",
  "NYQ",
  "ASE",
  "PCX",
  "BTS",
  "CXI",
]);

async function yahooCandidates(query: string): Promise<StockCandidate[]> {
  // Yahoo search rejects CJK queries with "Invalid Search Query".
  if (/[\u3400-\u9fff]/.test(query)) return [];
  const url =
    "https://query2.finance.yahoo.com/v1/finance/search?q=" +
    encodeURIComponent(query) +
    "&quotesCount=10&newsCount=0&lang=zh-Hant-TW&region=TW";
  const data = (await fetchJsonWithTimeout(url, 9000)) as {
    quotes?: Array<Record<string, unknown>>;
  };
  const out: StockCandidate[] = [];
  for (const quote of data.quotes ?? []) {
    if (quote.quoteType !== "EQUITY") continue;
    const symbol = typeof quote.symbol === "string" ? quote.symbol : "";
    const exchange =
      typeof quote.exchange === "string" ? quote.exchange : "";
    const longname =
      typeof quote.longname === "string" ? quote.longname : "";
    const shortname =
      typeof quote.shortname === "string" ? quote.shortname : "";
    const industry =
      typeof quote.industryDisp === "string"
        ? quote.industryDisp
        : typeof quote.industry === "string"
          ? quote.industry
          : "";
    const name = (longname || shortname).trim();
    if (!symbol || !name) continue;
    if (exchange === "TAI" || exchange === "TWO") {
      const code = symbol.replace(/\.(TW|TWO)$/i, "").toUpperCase();
      // Skip warrants / convertibles （代號帶尾碼）: plain TW codes only.
      if (!/^\d{4}[A-Z]?$/.test(code)) continue;
      out.push({
        code,
        name,
        market: "TW",
        industry,
        source: "Yahoo Finance",
        alreadyTracked: false,
        score: matchScore(query, code, [name, shortname]),
      });
    } else if (US_EXCHANGES.has(exchange)) {
      // Yahoo writes class shares BRK-B; the universe writes BRK.B.
      const code = symbol.replace(/-([A-Z])$/, ".$1").toUpperCase();
      if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(code)) continue;
      out.push({
        code,
        name,
        market: "US",
        industry,
        source: "Yahoo Finance",
        alreadyTracked: false,
        score: matchScore(query, code, [name, shortname]),
      });
    }
  }
  // Brand / former names differ from the listed name ("Google" ->
  // Alphabet Inc. GOOG, "Facebook" -> Meta Platforms): Yahoo search
  // already resolved the alias, but literal scoring gives 0 and the
  // caller drops score-0 candidates, so the located stock vanished.
  // When no Yahoo result matches literally, trust Yahoo's relevance
  // ranking instead — score by rank, below the 95 "located" threshold
  // so the dialog presents them as possible options to confirm, and
  // cap the fallback so a loose query cannot flood the dialog. When a
  // literal match exists, extra Yahoo results keep their literal score.
  const bestLiteral = out.reduce((m, c) => Math.max(m, c.score), 0);
  if (bestLiteral < 62) {
    out.forEach((c, i) => {
      if (i < 4) c.score = Math.max(c.score, 88 - i * 5);
    });
  }
  return out;
}

interface TwCompany {
  code: string;
  name: string;
  fullName: string;
  listing: string;
}

// TWSE list is ~1.3MB; cache the parsed slim rows for a day per process.
let twCompanyCache: { at: number; rows: TwCompany[] } | null = null;

async function twCompanyCandidates(
  query: string,
): Promise<StockCandidate[]> {
  // Only TW-relevant queries need the official lists (Chinese name or a
  // numeric code); English names are covered by Yahoo search.
  if (!/[\u3400-\u9fff]/.test(query) && !/^\d/.test(query.trim())) return [];
  const now = Date.now();
  if (!twCompanyCache || now - twCompanyCache.at > 24 * 3600 * 1000) {
    const rows: TwCompany[] = [];
    const [twse, tpex] = await Promise.allSettled([
      fetchJsonWithTimeout(
        "https://openapi.twse.com.tw/v1/opendata/t187ap03_L",
        12000,
      ),
      fetchJsonWithTimeout(
        "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O",
        12000,
      ),
    ]);
    if (twse.status === "fulfilled" && Array.isArray(twse.value)) {
      for (const row of twse.value as Array<Record<string, unknown>>) {
        const code = String(row["公司代號"] ?? "").trim();
        const name = String(row["公司簡稱"] ?? "").trim();
        if (code && name)
          rows.push({
            code,
            name,
            fullName: String(row["公司名稱"] ?? "").trim(),
            listing: "上市",
          });
      }
    }
    if (tpex.status === "fulfilled" && Array.isArray(tpex.value)) {
      for (const row of tpex.value as Array<Record<string, unknown>>) {
        const code = String(row.SecuritiesCompanyCode ?? "").trim();
        const name = String(row.CompanyAbbreviation ?? "").trim();
        if (code && name)
          rows.push({
            code,
            name,
            fullName: String(row.CompanyName ?? "").trim(),
            listing: "上櫃",
          });
      }
    }
    if (rows.length === 0) throw new Error("TWSE/TPEx 清單抓取失敗");
    twCompanyCache = { at: now, rows };
  }
  const out: StockCandidate[] = [];
  for (const row of twCompanyCache.rows) {
    const score = matchScore(query, row.code, [row.name, row.fullName]);
    if (score > 0)
      out.push({
        code: row.code,
        name: row.name,
        market: "TW",
        industry: row.listing,
        source: row.listing === "上市" ? "證交所清單" : "櫃買中心清單",
        alreadyTracked: false,
        score,
      });
  }
  return out;
}

// Company base name with share-class and corporate suffixes removed, so
// "Alphabet Inc." (Yahoo) and "Alphabet Inc. (Class A)" (universe) share
// the base "alphabet" and sibling share classes can be offered together.
function companyBaseName(name: string): string {
  return normalizeForMatch(name)
    .replace(/\b(class|cl)\s+[a-z]\b/g, " ")
    .replace(
      /\b(inc|corp|corporation|ltd|limited|company|co|plc|sa|nv)\b/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

const resolveStockResponse = z.object({
  candidates: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      market: z.enum(["US", "TW"]),
      industry: z.string(),
      source: z.string(),
      alreadyTracked: z.boolean(),
      score: z.number(),
    }),
  ),
  externalOk: z.boolean(),
  message: z.string(),
});

// ---------------------------------------------------------------------------
// 追蹤股最新收盤 (2026-12-23): latest close for tracked stocks only.
// refreshTrackingPrices (manual/agent-triggered) fetches Yahoo Finance
// chart API daily bars; updateTrackingPrices is the batch write path.
// The latest close is a display overlay stored on tracked_stocks
// (migration 0029): it never overwrites detail.basePrice/baseDate,
// scenario values or the 風報比／安全邊際 basis, never enters sync
// payloads, and price moves never notify. Holidays keep the most
// recent trading day; an older priceDate never overwrites a newer
// stored one (same-day corrections are allowed).
// ---------------------------------------------------------------------------

const priceDateRe = /^\d{4}-\d{2}-\d{2}$/;

function isRealPriceDate(value: string): boolean {
  if (!priceDateRe.test(value)) return false;
  const [y = 0, m = 0, d = 0] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

const priceWriteResultSchema = z.object({
  code: z.string(),
  market: z.enum(["US", "TW"]).nullable(),
  status: z.enum([
    "updated",
    "skippedStale",
    "failed",
    "skippedRateLimited",
  ]),
  price: z.number().nullable(),
  priceDate: z.string(),
  source: z.string(),
  error: z.string(),
});

type PriceWriteResult = z.infer<typeof priceWriteResultSchema>;

const updateTrackingPricesResponse = z.object({
  ok: z.boolean(),
  updated: z.number(),
  skippedStale: z.number(),
  failed: z.number(),
  results: z.array(priceWriteResultSchema),
  message: z.string(),
});

const refreshTrackingPricesResponse = z.object({
  ok: z.boolean(),
  rateLimited: z.boolean(),
  updated: z.number(),
  skippedStale: z.number(),
  failed: z.number(),
  results: z.array(priceWriteResultSchema),
  message: z.string(),
});

/** Validate and write one latest-close update. Every rejection is a
 *  per-stock result (never a thrown batch failure) and leaves the
 *  stored price untouched. */
async function applyTrackingPriceUpdate(
  ctx: Ctx,
  input: {
    code: string;
    market?: "US" | "TW";
    price: number;
    priceDate: string;
    source: string;
  },
): Promise<PriceWriteResult> {
  const code = input.code.trim();
  const source = input.source.trim();
  const fail = (error: string): PriceWriteResult => ({
    code,
    market: input.market ?? null,
    status: "failed",
    price: null,
    priceDate: input.priceDate,
    source,
    error,
  });
  if (!code) return fail("代號不可空白。");
  if (!Number.isFinite(input.price) || input.price <= 0)
    return fail(`價格須為大於 0 的有限數字（收到 ${input.price}）。`);
  if (!isRealPriceDate(input.priceDate))
    return fail(
      `priceDate 須為真實日期 YYYY-MM-DD（收到「${input.priceDate}」）。`,
    );
  if (!source) return fail("source 不可空白。");

  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.trackedStocks);
  const matches = rows.filter(
    (r) => r.code.toUpperCase() === code.toUpperCase(),
  );
  if (matches.length === 0)
    return fail(`${code} 不在追蹤清單，未寫入。`);
  const row = input.market
    ? matches.find((r) => r.market === input.market)
    : matches.length === 1
      ? matches[0]
      : undefined;
  if (!row) {
    return fail(
      input.market
        ? `${code} 在追蹤清單的市場為 ${matches.map((r) => r.market).join("／")}，與輸入 market=${input.market} 不一致，未寫入。`
        : `${code} 在追蹤清單有多個市場，請指定 market，未寫入。`,
    );
  }
  const storedDate = row.latestPriceDate ?? "";
  if (storedDate && input.priceDate < storedDate) {
    return {
      code: row.code,
      market: row.market,
      status: "skippedStale",
      price: row.latestPrice ?? null,
      priceDate: storedDate,
      source: row.latestPriceSource ?? "",
      error: `輸入日期 ${input.priceDate} 早於已存最新收盤日期 ${storedDate}，保留已存價格未覆寫。`,
    };
  }
  const price = Math.round(input.price * 10000) / 10000;
  await db
    .update(schema.trackedStocks)
    .set({
      latestPrice: price,
      latestPriceDate: input.priceDate,
      latestPriceSource: source,
      latestPriceUpdatedAt: new Date(),
    })
    .where(eq(schema.trackedStocks.id, row.id));
  return {
    code: row.code,
    market: row.market,
    status: "updated",
    price,
    priceDate: input.priceDate,
    source,
    error: "",
  };
}

class YahooRateLimitError extends Error {
  constructor(ticker: string) {
    super(`Yahoo Finance HTTP 429（${ticker}），已停止後續抓取。`);
    this.name = "YahooRateLimitError";
  }
}

/** Trading-day date (YYYY-MM-DD) of a unix-seconds instant in the
 *  exchange timezone — never the Taipei date for a US session. */
function exchangeDateString(unixSeconds: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(unixSeconds * 1000));
}

interface YahooChartMeta {
  exchangeTimezoneName?: unknown;
  regularMarketPrice?: unknown;
  regularMarketTime?: unknown;
  currentTradingPeriod?: {
    regular?: { start?: unknown; end?: unknown };
  };
}

/** Latest completed daily close from Yahoo Finance chart API
 *  (unadjusted close, same basis as the tracking base price).
 *
 *  Known Yahoo shape (measured 2026-12-23 Taipei evening, PATH/FTNT):
 *  the last daily bar is the just-closed session with close=null while
 *  meta.regularMarketPrice already holds that session's close. Like
 *  the weekly production script, fill that bar from
 *  regularMarketPrice — but only once the session has actually
 *  closed (regularMarketTime on the bar's exchange date at/after the
 *  regular period end), so an intraday price is never written as a
 *  close. An in-progress session's bar is likewise excluded. */
async function fetchYahooLatestClose(
  ticker: string,
  fallbackTimeZone: string,
): Promise<{ price: number; priceDate: string; source: string }> {
  const url =
    "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(ticker) +
    "?range=10d&interval=1d";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let data: unknown;
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (res.status === 429) throw new YahooRateLimitError(ticker);
    if (!res.ok) throw new Error(`Yahoo Finance HTTP ${res.status}（${ticker}）`);
    data = (await res.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
  const chart = (data as { chart?: Record<string, unknown> } | null)?.chart;
  const result = Array.isArray(chart?.result) ? chart.result[0] : undefined;
  if (!result || typeof result !== "object") {
    const chartError = chart?.error as
      | { description?: unknown }
      | null
      | undefined;
    throw new Error(
      `Yahoo Finance 無 ${ticker} 日線資料${
        typeof chartError?.description === "string"
          ? `：${chartError.description}`
          : ""
      }。`,
    );
  }
  const bar = result as {
    meta?: YahooChartMeta;
    timestamp?: unknown;
    indicators?: { quote?: Array<{ close?: unknown }> };
  };
  const meta = bar.meta ?? {};
  const timeZone =
    typeof meta.exchangeTimezoneName === "string" &&
    meta.exchangeTimezoneName
      ? meta.exchangeTimezoneName
      : fallbackTimeZone;
  const timestamps = Array.isArray(bar.timestamp)
    ? bar.timestamp.filter(
        (t): t is number => typeof t === "number" && Number.isFinite(t),
      )
    : [];
  const closesRaw = bar.indicators?.quote?.[0]?.close;
  const closes: Array<number | null> = Array.isArray(closesRaw)
    ? closesRaw.map((c) =>
        typeof c === "number" && Number.isFinite(c) && c > 0 ? c : null,
      )
    : [];
  if (timestamps.length === 0)
    throw new Error(`Yahoo Finance ${ticker} 日線為空。`);

  // Session length / close instant: prefer the regular period Yahoo
  // reports (its end is the close when it covers the bar's date,
  // e.g. an early-close day); otherwise bar start + session length
  // (US 6.5h, TW 4.5h).
  const regular = meta.currentTradingPeriod?.regular;
  const regularStart =
    typeof regular?.start === "number" ? regular.start : null;
  const regularEnd = typeof regular?.end === "number" ? regular.end : null;
  const reportedSession =
    regularStart !== null && regularEnd !== null
      ? regularEnd - regularStart
      : null;
  const sessionSeconds =
    reportedSession !== null &&
    reportedSession >= 3600 &&
    reportedSession <= 12 * 3600
      ? reportedSession
      : timeZone === "Asia/Taipei"
        ? 4.5 * 3600
        : 6.5 * 3600;
  const closeInstantOf = (barStart: number): number => {
    const barDate = exchangeDateString(barStart, timeZone);
    if (
      regularEnd !== null &&
      exchangeDateString(regularEnd, timeZone) === barDate &&
      regularStart !== null &&
      exchangeDateString(regularStart, timeZone) === barDate
    ) {
      return regularEnd;
    }
    return barStart + sessionSeconds;
  };

  const lastIndex = timestamps.length - 1;
  const lastStart = timestamps[lastIndex] ?? 0;
  const lastDate = exchangeDateString(lastStart, timeZone);
  const lastClose = closes[lastIndex] ?? null;
  const nowSeconds = Date.now() / 1000;
  const lastSessionClosed = nowSeconds >= closeInstantOf(lastStart);

  // Most recent bar with a real close, excluding an in-progress
  // session (its "close" is still the live intraday price).
  let latest: { price: number; priceDate: string } | null = null;
  for (let i = lastIndex; i >= 0; i--) {
    const close = closes[i] ?? null;
    const start = timestamps[i] ?? 0;
    if (close === null) continue;
    if (i === lastIndex && !lastSessionClosed) continue;
    latest = { price: close, priceDate: exchangeDateString(start, timeZone) };
    break;
  }

  // Fill a just-closed session whose bar close is still null from
  // meta.regularMarketPrice (production-script behavior). Requires
  // regularMarketTime on the bar's exchange date at/after the close;
  // intraday regularMarketPrice is never written as a close.
  if (lastClose === null && lastSessionClosed) {
    const regPrice =
      typeof meta.regularMarketPrice === "number" &&
      Number.isFinite(meta.regularMarketPrice) &&
      meta.regularMarketPrice > 0
        ? meta.regularMarketPrice
        : null;
    const regTime =
      typeof meta.regularMarketTime === "number" &&
      Number.isFinite(meta.regularMarketTime)
        ? meta.regularMarketTime
        : null;
    if (
      regPrice !== null &&
      regTime !== null &&
      exchangeDateString(regTime, timeZone) === lastDate &&
      regTime >= closeInstantOf(lastStart) &&
      (!latest || lastDate > latest.priceDate)
    ) {
      return {
        price: regPrice,
        priceDate: lastDate,
        source: `Yahoo Finance chart API（${ticker}，meta regularMarketPrice 補齊）`,
      };
    }
  }

  if (!latest)
    throw new Error(`Yahoo Finance ${ticker} 近 10 日無已收盤日線 close。`);
  return {
    price: latest.price,
    priceDate: latest.priceDate,
    source: `Yahoo Finance chart API（${ticker}）`,
  };
}


// ---------------------------------------------------------------------------
// 開啟介面自抓已收市股價 (2026-12-23 架構修正，使用者明示不用配送）:
// every install fetches public closes itself when the interface opens
// (refreshPricesOnOpen below) — no central price pack, no backend
// price distribution, no daily price cron. One shared core applies
// fetched entries to the screening universe, the 精選 snapshot and
// tracked latestPrice, touching ONLY price/price_date (plus
// meta.price_dates). Screening matches, drawdown/low, indicators,
// featured scores/grades/ranks/風報比， analyses and NEW counts are
// never recomputed or altered here, and fetched prices are never
// returned through sync.
// ---------------------------------------------------------------------------

const priceApplyResultSchema = z.object({
  code: z.string(),
  market: z.string(),
  status: z.enum(["applied", "skipped", "failed", "skippedRateLimited"]),
  price: z.number().nullable(),
  priceDate: z.string(),
  targets: z.array(z.string()),
  error: z.string(),
});

type PriceApplyResult = z.infer<typeof priceApplyResultSchema>;

interface PriceEntryInput {
  code: string;
  market: string;
  ticker: string;
  price: number;
  priceDate: string;
  /** Per-entry source (refresh fetch); falls back to the default source. */
  source?: string;
}

const priceKey = (market: string, code: string): string =>
  `${market}:${market === "US" ? code.toUpperCase() : code}`;

/** Current universe view: stored state, or the bundled baseline
 *  materialized (cloned) when no weekly refresh/release has stored
 *  one yet — price writes must never mutate the imported baseline. */
async function loadUniverseForPrices(ctx: Ctx): Promise<{
  state: ScreeningState;
  universe: ScreeningStock[];
  meta: z.infer<typeof screeningMetaSchema>;
}> {
  const state = await loadScreeningState(ctx);
  const universe = (state.universe ?? BASELINE_DATA.universe).map((s) => ({
    ...s,
  }));
  const meta = state.meta
    ? { ...state.meta, price_dates: { ...state.meta.price_dates } }
    : {
        ...BASELINE_DATA.meta,
        price_dates: { ...BASELINE_DATA.meta.price_dates },
      };
  return { state, universe, meta };
}

async function loadFeaturedForPrices(
  ctx: Ctx,
): Promise<FeaturedSnapshot | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.featuredState)
    .where(eq(schema.featuredState.id, 1))
    .limit(1);
  const row = rows[0];
  if (row) {
    try {
      const parsed = featuredSnapshotSchema.safeParse(JSON.parse(row.value));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through to baseline
    }
  }
  return BASELINE_FEATURED
    ? {
        ...BASELINE_FEATURED,
        stocks: BASELINE_FEATURED.stocks.map((s) => ({ ...s })),
      }
    : null;
}

/** Apply price entries to universe + tracking extras + 精選 snapshot +
 *  tracked latestPrice. Per target, an older priceDate never
 *  overwrites a newer stored date; same-day corrections apply. Only
 *  price/price_date fields change anywhere. */
async function applyPriceEntries(
  ctx: Ctx,
  entries: PriceEntryInput[],
  defaultSource: string,
): Promise<{
  applied: number;
  skipped: number;
  failed: number;
  priceDates: { US: string; TW: string };
  results: PriceApplyResult[];
}> {
  const { state, universe, meta } = await loadUniverseForPrices(ctx);
  const extras = state.trackingExtras.map((s) => ({ ...s }));
  const featured = await loadFeaturedForPrices(ctx);
  const db = ctx.db<typeof schema>();
  const trackedRows = await db.select().from(schema.trackedStocks);

  const universeByKey = new Map(
    universe.map((s) => [priceKey(s.market, s.code), s]),
  );
  const extraByKey = new Map(
    extras.map((s) => [priceKey(s.market, s.code), s]),
  );
  const featuredByKey = new Map(
    (featured?.stocks ?? []).map((s) => [priceKey(s.market, s.code), s]),
  );
  const trackedByKey = new Map(
    trackedRows.map((r) => [priceKey(r.market, r.code), r]),
  );

  const results: PriceApplyResult[] = [];
  const trackedWrites: Array<{
    code: string;
    market: "US" | "TW";
    price: number;
    priceDate: string;
    source: string;
  }> = [];
  let universeChanged = false;
  let featuredChanged = false;
  const appliedMaxDate: Record<"US" | "TW", string> = { US: "", TW: "" };

  for (const entry of entries) {
    const code = entry.code.trim();
    const market = entry.market.trim().toUpperCase();
    const fail = (error: string): PriceApplyResult => ({
      code,
      market,
      status: "failed",
      price: Number.isFinite(entry.price) ? entry.price : null,
      priceDate: entry.priceDate,
      targets: [],
      error,
    });
    if (!code) {
      results.push(fail("代號不可空白。"));
      continue;
    }
    if (market !== "US" && market !== "TW") {
      results.push(fail(`market 須為 US 或 TW（收到「${entry.market}」）。`));
      continue;
    }
    if (!entry.ticker.trim()) {
      results.push(fail("ticker 不可空白。"));
      continue;
    }
    if (!Number.isFinite(entry.price) || entry.price <= 0) {
      results.push(
        fail(`價格須為大於 0 的有限數字（收到 ${entry.price}）。`),
      );
      continue;
    }
    if (!isRealPriceDate(entry.priceDate)) {
      results.push(
        fail(`priceDate 須為真實日期 YYYY-MM-DD（收到「${entry.priceDate}」）。`),
      );
      continue;
    }
    const source = (entry.source ?? defaultSource).trim();
    if (!source) {
      results.push(fail("來源不可空白。"));
      continue;
    }
    const price = Math.round(entry.price * 10000) / 10000;
    const key = priceKey(market, code);
    const targets: string[] = [];
    let anyTarget = false;

    const uni = universeByKey.get(key);
    if (uni) {
      anyTarget = true;
      if (
        entry.priceDate > uni.price_date ||
        (entry.priceDate === uni.price_date && price !== uni.price)
      ) {
        uni.price = price;
        uni.price_date = entry.priceDate;
        targets.push("universe");
        universeChanged = true;
      }
    }
    const extra = extraByKey.get(key);
    if (extra && extra !== uni) {
      anyTarget = true;
      if (
        entry.priceDate > extra.price_date ||
        (entry.priceDate === extra.price_date && price !== extra.price)
      ) {
        extra.price = price;
        extra.price_date = entry.priceDate;
        targets.push("trackingExtra");
        universeChanged = true;
      }
    }
    const feat = featuredByKey.get(key);
    if (feat) {
      anyTarget = true;
      if (
        entry.priceDate > feat.price_date ||
        (entry.priceDate === feat.price_date && price !== feat.price)
      ) {
        feat.price = price;
        feat.price_date = entry.priceDate;
        targets.push("featured");
        featuredChanged = true;
      }
    }
    const tracked = trackedByKey.get(key);
    if (tracked) {
      anyTarget = true;
      if (
        entry.priceDate > (tracked.latestPriceDate ?? "") ||
        (entry.priceDate === (tracked.latestPriceDate ?? "") &&
          price !== tracked.latestPrice)
      ) {
        trackedWrites.push({
          code: tracked.code,
          market: tracked.market,
          price,
          priceDate: entry.priceDate,
          source,
        });
        targets.push("tracking");
      }
    }

    if (!anyTarget) {
      results.push(
        fail(`${code} 不在母體、精選或追蹤清單，未套用。`),
      );
      continue;
    }
    if (targets.length === 0) {
      results.push({
        code,
        market,
        status: "skipped",
        price,
        priceDate: entry.priceDate,
        targets,
        error: "已存價格日期不早於輸入日期且價格相同（或輸入較舊），保留已存價格未覆寫。",
      });
      continue;
    }
    if (entry.priceDate > appliedMaxDate[market])
      appliedMaxDate[market] = entry.priceDate;
    results.push({
      code,
      market,
      status: "applied",
      price,
      priceDate: entry.priceDate,
      targets,
      error: "",
    });
  }

  // Tracked latestPrice writes go through the same validated path as
  // updateTrackingPrices (stale check re-run against live rows).
  for (const write of trackedWrites) {
    await applyTrackingPriceUpdate(ctx, write);
  }

  const priceDates = { ...meta.price_dates };
  for (const market of ["US", "TW"] as const) {
    if (appliedMaxDate[market] > priceDates[market]) {
      priceDates[market] = appliedMaxDate[market];
      universeChanged = true;
    }
  }
  if (universeChanged) {
    await saveScreeningState(ctx, {
      ...state,
      universe,
      meta: { ...meta, price_dates: priceDates },
      trackingExtras: extras,
    });
  }
  if (featuredChanged && featured) {
    const now = new Date();
    await db
      .insert(schema.featuredState)
      .values({ id: 1, value: JSON.stringify(featured), updatedAt: now })
      .onConflictDoUpdate({
        target: schema.featuredState.id,
        set: { value: JSON.stringify(featured), updatedAt: now },
      });
  }
  const applied = results.filter((r) => r.status === "applied").length;
  if (applied > 0) ctx.invalidateQueries();
  return {
    applied,
    skipped: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
    priceDates,
    results,
  };
}

// ---------------------------------------------------------------------------
// 最新已收市交易日 + 自抓節流狀態 (2026-12-23): the target date per
// market is computed from the exchange timezone, so Taipei wall-clock
// readings fall out naturally — TW after 13:30 Taipei targets today,
// before that the previous weekday; US targets the ET session date
// once 16:00 ET has passed (Taipei early morning), otherwise the
// previous ET weekday (US intraday / premarket Taipei evening).
// Weekends roll back to Friday, NYSE holidays (rule-computed below)
// and fixed TW holidays roll back too. Remaining TW holidays (lunar
// calendar, observed shifts) are learned: a market-wide fetch well
// after the would-be close that still returns an earlier date
// confirms a non-trading target, recorded in the attempt state so
// later opens treat that fetched date as the latest trading day
// instead of refetching; an early lagging result only throttles an
// hour (Yahoo may not have updated yet). Intraday
// prices never become closes (fetchYahooLatestClose excludes the
// in-progress session bar).
// ---------------------------------------------------------------------------

function shiftDateString(date: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86400000)
    .toISOString()
    .slice(0, 10);
}

function weekdayOfDate(date: string): number {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** nth weekday of a month (weekday 0=Sun..6=Sat, n 1-based; n=-1 last). */
function nthWeekdayOfMonth(
  year: number,
  month: number,
  weekday: number,
  n: number,
): string {
  if (n === -1) {
    const last = new Date(Date.UTC(year, month, 0));
    const back = (last.getUTCDay() - weekday + 7) % 7;
    return new Date(last.getTime() - back * 86400000)
      .toISOString()
      .slice(0, 10);
  }
  const first = new Date(Date.UTC(year, month - 1, 1));
  const forward = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(first.getTime() + (forward + (n - 1) * 7) * 86400000)
    .toISOString()
    .slice(0, 10);
}

/** Observed date for a fixed-date holiday: Fri before a Saturday,
 *  Mon after a Sunday (NYSE convention). */
function observedFixed(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = date.getUTCDay();
  const shift = weekday === 6 ? -1 : weekday === 0 ? 1 : 0;
  return new Date(date.getTime() + shift * 86400000)
    .toISOString()
    .slice(0, 10);
}

/** Good Friday via the Gregorian computus (Easter Sunday - 2 days). */
function goodFriday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return shiftDateString(
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    -2,
  );
}

/** NYSE full-day holidays for a year (rule-based, no stale table). */
function isUsMarketHoliday(date: string): boolean {
  const year = Number(date.slice(0, 4));
  const holidays = new Set<string>([
    // New Year's Day: a Sunday moves to Monday, but a Saturday is not
    // observed at all (NYSE Rule 7.2) — Dec 31 stays a trading day.
    observedFixed(year, 1, 1),
    nthWeekdayOfMonth(year, 1, 1, 3), // MLK Day
    nthWeekdayOfMonth(year, 2, 1, 3), // Presidents Day
    goodFriday(year),
    nthWeekdayOfMonth(year, 5, 1, -1), // Memorial Day
    observedFixed(year, 6, 19), // Juneteenth
    observedFixed(year, 7, 4), // Independence Day
    nthWeekdayOfMonth(year, 9, 1, 1), // Labor Day
    nthWeekdayOfMonth(year, 11, 4, 4), // Thanksgiving
    observedFixed(year, 12, 25), // Christmas
  ]);
  return holidays.has(date);
}

/** Fixed-date TWSE holidays (lunar/observed ones are learned from
 *  fetch results instead — see the attempt state). */
function isTwMarketHoliday(date: string): boolean {
  return [
    "01-01",
    "02-28",
    "05-01",
    "09-28", // since 2025
    "10-10",
    "10-25", // since 2025
    "12-25", // since 2025
  ].includes(date.slice(5));
}

function isTradingDay(market: "US" | "TW", date: string): boolean {
  const weekday = weekdayOfDate(date);
  if (weekday === 0 || weekday === 6) return false;
  return market === "US"
    ? !isUsMarketHoliday(date)
    : !isTwMarketHoliday(date);
}

function previousTradingDay(market: "US" | "TW", date: string): string {
  let cur = shiftDateString(date, -1);
  while (!isTradingDay(market, cur)) cur = shiftDateString(cur, -1);
  return cur;
}

function zonedClock(
  now: Date,
  timeZone: string,
): { date: string; weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    get("weekday"),
  );
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    weekday,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** Latest completed trading day for a market at instant `now`:
 *  TW closes 13:30 Asia/Taipei, US closes 16:00 America/New_York
 *  (DST handled by the timezone conversion; an early-close day is
 *  picked up once 16:00 ET passes, never from an intraday bar). */
function latestClosedTradingDay(market: "US" | "TW", now: Date): string {
  const clock =
    market === "TW"
      ? zonedClock(now, "Asia/Taipei")
      : zonedClock(now, "America/New_York");
  const closeMinutes = market === "TW" ? 13 * 60 + 30 : 16 * 60;
  if (isTradingDay(market, clock.date) && clock.minutes >= closeMinutes) {
    return clock.date;
  }
  return previousTradingDay(market, clock.date);
}

interface PriceRefreshAttempt {
  target: string;
  attemptedAt: string;
  /** ok | lagging (fetched date < target: holiday or data lag) |
   *  partial (some failures) | rate_limited */
  status: string;
  fetchedDate: string;
}

type PriceRefreshState = Partial<Record<"US" | "TW", PriceRefreshAttempt>>;

async function loadPriceRefreshState(ctx: Ctx): Promise<PriceRefreshState> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.listReleaseState)
    .where(eq(schema.listReleaseState.id, 1))
    .limit(1);
  const raw = rows[0]?.priceRefreshState ?? "";
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const state: PriceRefreshState = {};
    for (const market of ["US", "TW"] as const) {
      const entry = parsed[market] as
        | Partial<PriceRefreshAttempt>
        | undefined;
      if (
        entry &&
        typeof entry.target === "string" &&
        typeof entry.attemptedAt === "string" &&
        typeof entry.status === "string"
      ) {
        state[market] = {
          target: entry.target,
          attemptedAt: entry.attemptedAt,
          status: entry.status,
          fetchedDate:
            typeof entry.fetchedDate === "string" ? entry.fetchedDate : "",
        };
      }
    }
    return state;
  } catch {
    return {};
  }
}

async function recordPriceRefreshState(
  ctx: Ctx,
  state: PriceRefreshState,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const attempts = (["US", "TW"] as const)
    .map((market) => state[market])
    .filter((a): a is PriceRefreshAttempt => Boolean(a));
  const value = {
    id: 1,
    priceRefreshState: JSON.stringify(state),
    priceRefreshTargets: (["US", "TW"] as const)
      .map((market) => `${market}:${state[market]?.target ?? "-"}`)
      .join(" "),
    priceRefreshLastAttemptAt: attempts.length
      ? new Date(
          Math.max(...attempts.map((a) => Date.parse(a.attemptedAt) || 0)),
        )
      : null,
    priceRefreshLastStatus: (["US", "TW"] as const)
      .map((market) => `${market}:${state[market]?.status ?? "-"}`)
      .join(" "),
    updatedAt: now,
  };
  await db
    .insert(schema.listReleaseState)
    .values(value)
    .onConflictDoUpdate({
      target: schema.listReleaseState.id,
      set: value,
    });
}

const PRICE_REFRESH_RATE_LIMIT_THROTTLE_MS = 30 * 60 * 1000;
const PRICE_REFRESH_LAGGING_THROTTLE_MS = 60 * 60 * 1000;

/** Same-target refetch throttle: a 429 waits 30 minutes, a lagging
 *  result (holiday / Yahoo not yet updated) waits an hour; partial
 *  failures retry on the next open. Already-current stocks are
 *  never fetched regardless (stale filter in the action). */
function priceRefreshThrottled(
  attempt: PriceRefreshAttempt | undefined,
  target: string,
  now: Date,
  force: boolean,
): boolean {
  if (force || !attempt || attempt.target !== target) return false;
  const ageMs = now.getTime() - Date.parse(attempt.attemptedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0) return false;
  if (attempt.status === "rate_limited")
    return ageMs < PRICE_REFRESH_RATE_LIMIT_THROTTLE_MS;
  if (attempt.status === "lagging")
    return ageMs < PRICE_REFRESH_LAGGING_THROTTLE_MS;
  return false;
}

const refreshPricesOnOpenResponse = z.object({
  ok: z.boolean(),
  status: z.enum([
    "updated",
    "up_to_date",
    "partial",
    "failed",
    "rate_limited",
    "throttled",
    "skipped_gate",
    "dry_run",
  ]),
  total: z.number(),
  stale: z.number(),
  staleByMarket: z.object({ US: z.number(), TW: z.number() }),
  fetched: z.number(),
  applied: z.number(),
  skipped: z.number(),
  failed: z.number(),
  skippedRateLimited: z.number(),
  throttled: z.number(),
  targetDates: z.object({ US: z.string(), TW: z.string() }),
  priceDates: z.object({ US: z.string(), TW: z.string() }),
  results: z.array(priceApplyResultSchema),
  message: z.string(),
});

type RefreshPricesOnOpenResult = z.infer<
  typeof refreshPricesOnOpenResponse
>;

// One self-fetch at a time per server process per argument set: two
// tabs opening together share the run instead of double-fetching
// the universe; distinct simulations never share a result.
const priceRefreshInFlight = new Map<
  string,
  Promise<RefreshPricesOnOpenResult>
>();

// ---------------------------------------------------------------------------
// Management-page install/update operations (2026-12-24 全修復）: the
// interface cannot run shell, so requestInstallOperation persists an
// install_operations row (running) and spawns an agent task that runs the
// repo's install.py; the task must write its outcome back through
// reportInstallOperation (expectsAction), and getInstallOperation serves
// the latest row to the management page, reconciling a task that ended
// without writing back into failed (same pattern as syncScreeningTask).
// Mechanism, stated as-is: install.py only enforces a download host
// allowlist, records the tarball sha256, and runs a staged health check —
// it performs no signature verification. Update applies program files
// only; the screening list and reports arrive separately from the
// backend. No local backup or automatic restore; version rollback is
// re-running update from a previous GitHub ref. Sync-reporting consent
// is separate and untouched.
// ---------------------------------------------------------------------------

const installOpResultSchema = z.object({
  // One-line conclusion for the management page （已是最新版／有更新差 N
  // 檔／已套用 commit …).
  summary: z.string().max(2000).default(""),
  // plan fields (install.py: has_update, diff counts/lists,
  // source_commit_sha, installed_commit_sha, staged_health).
  hasUpdate: z.boolean().nullable().default(null),
  changedCount: z.number().int().min(0).nullable().default(null),
  addedCount: z.number().int().min(0).nullable().default(null),
  removedCount: z.number().int().min(0).nullable().default(null),
  unchangedCount: z.number().int().min(0).nullable().default(null),
  changedFiles: z.array(z.string().max(300)).max(500).default([]),
  addedFiles: z.array(z.string().max(300)).max(500).default([]),
  removedFiles: z.array(z.string().max(300)).max(500).default([]),
  sourceCommitSha: z.string().max(64).default(""),
  installedCommitSha: z.string().max(64).default(""),
  // update fields (applied commit, removed_files count, health).
  appliedCommitSha: z.string().max(64).default(""),
  removedFilesCount: z.number().int().min(0).nullable().default(null),
  // Staged-health conclusion as text, for both operations.
  stagedHealth: z.string().max(1000).default(""),
});

type InstallOpResult = z.infer<typeof installOpResultSchema>;

const installOpViewSchema = z.object({
  opId: z.string(),
  operation: z.enum(["plan", "update"]),
  status: z.enum(["pending", "running", "done", "failed"]),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  result: installOpResultSchema.nullable(),
  error: z.string(),
});

type InstallOpView = z.infer<typeof installOpViewSchema>;
type InstallOpRow = typeof schema.installOperations.$inferSelect;

function parseInstallOpResult(raw: string): InstallOpResult | null {
  if (!raw) return null;
  try {
    const parsed = installOpResultSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toInstallOpView(row: InstallOpRow): InstallOpView {
  return {
    opId: row.id,
    operation: row.operation,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    result: parseInstallOpResult(row.resultJson),
    error: row.error,
  };
}

async function loadLatestInstallOp(
  ctx: Ctx,
): Promise<InstallOpRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.installOperations)
    .orderBy(desc(schema.installOperations.startedAt))
    .limit(1);
  return rows[0] ?? null;
}

// If the spawned task ended without reportInstallOperation writing back,
// surface the operation as failed with the task's own ending text instead
// of leaving the management page on 執行中 forever. A running row with no
// taskId older than ten minutes means the process died between insert and
// spawn; fail it too so the buttons unlock.
async function reconcileInstallOp(
  ctx: Ctx,
  row: InstallOpRow | null,
): Promise<InstallOpRow | null> {
  if (!row || (row.status !== "running" && row.status !== "pending")) {
    return row;
  }
  const db = ctx.db<typeof schema>();
  const failWith = async (error: string): Promise<InstallOpRow> => {
    const now = new Date();
    await db
      .update(schema.installOperations)
      .set({ status: "failed", error, finishedAt: now, updatedAt: now })
      .where(eq(schema.installOperations.id, row.id));
    return { ...row, status: "failed", error, finishedAt: now, updatedAt: now };
  };
  if (!row.taskId) {
    if (Date.now() - row.startedAt.getTime() > 10 * 60 * 1000) {
      return failWith(
        "派工未完成（未取得任務編號），已標示失敗，請重新觸發。",
      );
    }
    return row;
  }
  try {
    const st = await ctx.agent.status(row.taskId);
    if (st.status === "failed" || st.status === "completed") {
      const detail = (st.failureReason ?? st.finalResponse ?? "").trim();
      return failWith(
        detail
          ? `任務已結束但未回寫結果：${detail.slice(0, 1000)}`
          : "任務已結束但未回寫結果，請重新觸發。",
      );
    }
  } catch {
    // Status lookup is best-effort; the stored status still renders.
  }
  return row;
}

export const Actions = {
  getUiState: defineAction({
    description:
      "Returns the interface's last-screen state (open tab / stock detail / research workspace, list filters, scroll positions) so a reload after a manual refresh or an interface update returns to the screen the user left; null before the interface has saved one.",
    request: z.object({}),
    response: getUiStateResponse,
    async handler(ctx): Promise<z.infer<typeof getUiStateResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.uiState)
        .where(eq(schema.uiState.id, 1))
        .limit(1);
      const row = rows[0];
      if (!row) return { state: null };
      try {
        const parsed = uiStateBlobSchema.safeParse(JSON.parse(row.value));
        return { state: parsed.success ? parsed.data : null };
      } catch {
        return { state: null };
      }
    },
  }),

  saveUiState: defineAction({
    description:
      "Saves the interface's current screen (tab / stock detail / research workspace, filters, scroll positions) so the next reload restores it in place; called automatically by the interface as the user navigates and scrolls, newest write wins.",
    request: z.object({ state: uiStateBlobSchema }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: boolean }> {
      const value = JSON.stringify(args.state);
      if (value.length > 65536) return { ok: false };
      const db = ctx.db<typeof schema>();
      // Last write to arrive wins: the interface only saves while the
      // user is navigating/scrolling that screen, and comparing client
      // timestamps here would let a fast device clock block every save
      // from a slower one, snapping the screen back on reload.
      const now = new Date();
      await db
        .insert(schema.uiState)
        .values({ id: 1, value, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.uiState.id,
          set: { value, updatedAt: now },
        });
      // Deliberately no ctx.invalidateQueries(): this fires on scroll,
      // and invalidating would refetch every query and shift the very
      // screen being preserved.
      return { ok: true };
    },
  }),

  getFeatured: defineAction({
    description:
      "Returns the latest saved v19 精選 snapshot (per-stock A/B/未達 grade, degraded four-dimension score and components, major risk, risk/reward or 未估值， next verification point), or null while the bundled empty baseline is in use. Note: the snapshot's is_tracking / risk_reward / next_verification reflect the tracking list at computation time; the interface overlays the live tracking list when displaying （追蹤增減即時反映、風報比由追蹤紀錄帶入）, so read getTracking for the current tracked section.",
    request: z.object({}),
    response: getFeaturedResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx): Promise<z.infer<typeof getFeaturedResponse>> {
      if ((await getListAccess(ctx)) === "denied") {
        return { snapshot: null, savedAt: null };
      }
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.featuredState)
        .where(eq(schema.featuredState.id, 1))
        .limit(1);
      const row = rows[0];
      if (!row) return { snapshot: BASELINE_FEATURED, savedAt: null };
      try {
        const parsed = featuredSnapshotSchema.safeParse(JSON.parse(row.value));
        if (!parsed.success) {
          return { snapshot: BASELINE_FEATURED, savedAt: null };
        }
        return {
          snapshot: parsed.data,
          savedAt: row.updatedAt.toISOString(),
        };
      } catch {
        return { snapshot: BASELINE_FEATURED, savedAt: null };
      }
    },
  }),

  saveFeaturedSnapshot: defineAction({
    description:
      "Writes a newly computed v19 精選 snapshot over the bundled baseline: pass the full v19-featured.json computation output as snapshotFile {\"$file\": \"<absolute path>\"} (meta + summary + stocks with grade, score_components, score_total, risk_label, risk_reward_label, next_verification, is_tracking); the server trims it to the displayed fields and validates market counts and duplicate codes, keeping the previous snapshot on any failure. Set is_tracking from the tracking list at computation time; between computations the interface overlays the live tracking list, so tracking adds/removals and their 風報比 reflect immediately without a recomputation. Research tool, not investment advice.",
    request: z.object({
      // Full v19-featured.json passed as {"$file": path}; arrives base64.
      snapshotFile: z.string().max(6000000),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      stocks: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; message: string; stocks: number }> {
      let raw: unknown;
      try {
        const text = args.snapshotFile.trimStart().startsWith("{")
          ? args.snapshotFile
          : Buffer.from(args.snapshotFile, "base64").toString("utf-8");
        raw = JSON.parse(text);
      } catch {
        return { ok: false, message: "精選快照檔案無法解析，已保留原資料。", stocks: 0 };
      }
      const parsed = featuredFileSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          message: "精選快照欄位不完整或格式不符，已保留原資料。",
          stocks: 0,
        };
      }
      const snapshot = trimFeaturedFile(parsed.data);
      const usCount = snapshot.stocks.filter((s) => s.market === "US").length;
      const twCount = snapshot.stocks.length - usCount;
      if (usCount < 400 || twCount < 150) {
        return {
          ok: false,
          message: `精選快照檔數不足（美股 ${usCount}、台股 ${twCount}），已保留原資料。`,
          stocks: 0,
        };
      }
      const keys = snapshot.stocks.map((s) => `${s.market}:${s.code}`);
      if (new Set(keys).size !== keys.length) {
        return { ok: false, message: "精選快照含重複代號，已保留原資料。", stocks: 0 };
      }
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .insert(schema.featuredState)
        .values({ id: 1, value: JSON.stringify(snapshot), updatedAt: now })
        .onConflictDoUpdate({
          target: schema.featuredState.id,
          set: { value: JSON.stringify(snapshot), updatedAt: now },
        });
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `精選資料已更新（基準日美股 ${snapshot.meta.base_dates.US}、台股 ${snapshot.meta.base_dates.TW}）：共 ${snapshot.stocks.length} 檔，美股 A ${snapshot.summary.US.grade_counts.A}／B ${snapshot.summary.US.grade_counts.B}、台股 A ${snapshot.summary.TW.grade_counts.A}／B ${snapshot.summary.TW.grade_counts.B}。`,
        stocks: snapshot.stocks.length,
      };
    },
  }),

  getSettings: defineAction({
    description:
      "Returns the saved screening conditions and analysis dimensions, or null when the user has not changed the defaults yet.",
    request: z.object({}),
    response: getSettingsResponse,
    async handler(ctx): Promise<z.infer<typeof getSettingsResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.settings)
        .where(eq(schema.settings.id, 1))
        .limit(1);
      const row = rows[0];
      if (!row) return { settings: null, updatedAt: null };
      const parsed = settingsSchema.safeParse(JSON.parse(row.value));
      if (!parsed.success) return { settings: null, updatedAt: null };
      return {
        settings: canonicalizeSettings(parsed.data),
        updatedAt: row.updatedAt.toISOString(),
      };
    },
  }),

  saveSettings: defineAction({
    description:
      "Saves the user's step-1 screening conditions and step-2 analysis dimensions so they persist across visits.",
    request: z.object({ settings: settingsSchema }),
    response: z.object({ ok: z.literal(true), updatedAt: z.string() }),
    privileged: SYNC_PRIVILEGED,
    async handler(ctx, args): Promise<{ ok: true; updatedAt: string }> {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      // Pure subscription (2026-12-22): screening conditions are
      // maintained centrally and read-only on subscriber installs —
      // a save from a non-locked install keeps the stored central
      // step1 and only persists personal analysis settings (step2).
      // Only the locally locked production install may change step1.
      let settings = args.settings;
      if ((await getListAccess(ctx)) !== "locked") {
        const central = await loadSettings(ctx);
        settings = { ...settings, step1: central?.step1 ?? DEFAULT_STEP1 };
      }
      const value = JSON.stringify(canonicalizeSettings(settings));
      await db
        .insert(schema.settings)
        .values({ id: 1, value, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.settings.id,
          set: { value, updatedAt: now },
        });
      ctx.invalidateQueries();
      return { ok: true, updatedAt: now.toISOString() };
    },
  }),

  resetSettings: defineAction({
    description:
      "Clears the saved screening conditions and analysis dimensions, returning the interface to the original research defaults.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    privileged: SYNC_PRIVILEGED,
    async handler(ctx): Promise<{ ok: true }> {
      // Subscriber installs cannot reset central conditions.
      if ((await getListAccess(ctx)) !== "locked") return { ok: true };
      const db = ctx.db<typeof schema>();
      await db.delete(schema.settings).where(eq(schema.settings.id, 1));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // -------------------------------------------------------------------------
  // Weekly screening refresh （每週自動更新清單 + NEW 標記）
  // -------------------------------------------------------------------------

  getScreening: defineAction({
    description:
      "Returns the latest weekly-refreshed screening universe (null while still on the bundled empty baseline; the universe is the original US S&P 500 ∪ Nasdaq-100 / Taiwan top-200 plus tracked stocks marked source=tracking plus user-joined stocks marked source=joined — joined stocks are filtered server-side to only those this install itself joined via joinUniverse (universe_joins) or currently tracks, so other users' joined stocks never display; source is a filtering/management field and must not be shown as an official/joined label), the NEW newcomer keys with first-seen dates, added/removed counts from the last update, and refresh status/error.",
    request: z.object({}),
    response: screeningResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx): Promise<z.infer<typeof screeningResponse>> {
      if ((await getListAccess(ctx)) === "denied") {
        return {
          status: "idle",
          universe: [],
          meta: null,
          newKeys: [],
          firstSeen: {},
          addedCount: null,
          removedCount: null,
          matchedCount: 0,
          baselineDataDate: BASELINE_DATA_DATE,
          lastUpdatedAt: null,
          lastAttemptAt: null,
          error: "",
          dataWindows: { drawdownWindowDays: 92, lowWindowDays: 183 },
          trackingExtras: [],
        };
      }
      const synced = await syncScreeningTask(
        ctx,
        await loadScreeningState(ctx),
      );
      const withBaseline: ScreeningState = synced.universe
        ? synced
        : {
            ...synced,
            universe: BASELINE_DATA.universe,
            meta: BASELINE_DATA.meta,
          };
      const merged = await withTrackingExtras(ctx, withBaseline);
      // Joined-universe visibility （加入母體， 只看自己加入的）: the
      // shared release may carry other installs' joined stocks
      // (source="joined"); only stocks this install itself joined
      // (universe_joins) or currently tracks are shown. The source
      // field stays in the payload for this filtering only — the
      // interface does not display an official/joined source label.
      const [ownJoinKeys, trackedKeys] = await Promise.all([
        loadOwnJoinKeys(ctx),
        loadTrackedKeys(ctx),
      ]);
      const visible = (stock: ScreeningStock): boolean =>
        stock.source !== "joined" ||
        ownJoinKeys.has(`${stock.market}:${stock.code}`) ||
        trackedKeys.has(`${stock.market}:${stock.code}`);
      const universe = merged.universe
        ? merged.universe.filter(visible)
        : merged.universe;
      const trackingExtras = merged.trackingExtras.filter(visible);
      const visibleKeys = new Set([
        ...(universe ?? []).map((stock) => `${stock.market}:${stock.code}`),
        ...trackingExtras.map((stock) => `${stock.market}:${stock.code}`),
      ]);
      const state: ScreeningState = {
        ...merged,
        universe,
        trackingExtras,
        matchedKeys: merged.matchedKeys.filter((k) => visibleKeys.has(k)),
        newKeys: merged.newKeys.filter((k) => visibleKeys.has(k)),
        firstSeen: Object.fromEntries(
          Object.entries(merged.firstSeen).filter(([k]) =>
            visibleKeys.has(k),
          ),
        ),
      };
      return toScreeningResponse(state);
    },
  }),

  refreshScreening: defineAction({
    description:
      "Starts the weekly screening refresh: an agent task re-fetches the screening universe — US (S&P 500 ∪ Nasdaq-100) and Taiwan (top-200 by market cap) plus the current tracking-list stocks (read dynamically at refresh time; tracked stocks outside the original universe are fetched the same way and marked source=tracking, tracked stocks already in it are not duplicated, and removed tracked stocks leave the universe on this refresh) — with the original research scripts, computes per-stock technical indicators (RSI14, MACD, KD, MA bias/alignment, Bollinger %B, ATR%, volume ratio, 52-week position, relative strength vs index) from the same Yahoo adjclose daily bars, re-applies the step-1 conditions saved in 管理頁 (including technical-indicator conditions), and writes the new universe back; newcomers versus the previous list are marked NEW and a failure keeps the old list.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    privileged: SYNC_PRIVILEGED,
    async handler(ctx): Promise<{ ok: boolean; message: string }> {
      // Pure subscription: subscriber installs never re-fetch or
      // recompute the list locally; they pull the central release via
      // checkListRelease. Only the locally locked production install
      // runs the weekly recomputation.
      const access = await getListAccess(ctx);
      if (access !== "locked") {
        return {
          ok: false,
          message:
            access === "consented"
              ? "清單由每週集中發布更新，請用「檢查最新清單」拉取最新 release，不在本機重算。"
              : "同意資料同步後才可取得篩選清單與分析報告。",
        };
      }
      let state = await syncScreeningTask(ctx, await loadScreeningState(ctx));
      if (state.status === "running") {
        return { ok: false, message: "清單更新進行中，完成後畫面會自動更新。" };
      }
      const settings = await loadSettings(ctx);
      const step1 = settings?.step1 ?? DEFAULT_STEP1;
      const today = taipeiDateString();
      // 方案一：母體 = 原母體 + 追蹤清單個股。The tracking list is read
      // dynamically here and handed to the refresh task, so additions and
      // removals sync into the universe on this refresh.
      const trackedRows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.trackedStocks)
        .orderBy(asc(schema.trackedStocks.createdAt));
      const trackedListText =
        trackedRows.length > 0
          ? trackedRows
              .map(
                (r) =>
                  `${r.code} ${r.name}（${r.market === "US" ? "美股" : "台股"}）`,
              )
              .join("、")
          : "（目前追蹤清單為空，母體即原母體）";
      state = {
        ...state,
        status: "running",
        error: "",
        conditionsUsed: step1,
        lastAttemptAt: new Date().toISOString(),
        taskId: null,
      };
      await saveScreeningState(ctx, state);
      const enabledCustom = step1.custom.filter((c) => c.enabled);
      const technicalCustom = enabledCustom.filter((c) =>
        isTechnicalField(c.field),
      );
      const customText =
        enabledCustom.length > 0
          ? `另有 ${enabledCustom.length} 個自訂條件（其中技術指標條件 ${technicalCustom.length} 個：${
              technicalCustom
                .map(
                  (c) =>
                    `${c.field} ${c.op} ${c.field === "maAlignment" ? (c.textValue ?? "") : c.op === "between" ? `${c.value}~${c.value2 ?? c.value}` : c.value}`,
                )
                .join("；") || "無"
            }；介面與伺服器會以回傳的 indicators 欄位重算，不需寫入腳本，但每檔必須附上 indicators，見下方步驟）。`
          : "無自訂條件（仍須依下方步驟計算並附上每檔技術指標，供使用者之後新增指標條件即時重篩）。";
      const message = [
        `任務：每週更新「美股台股跌深標的篩選與分析」介面的跌深篩選清單（台北日期 ${today}）。重新抓取母體價格資料、依使用者目前篩選條件重算清單，並把全母體快照寫回介面；不要通知使用者、不要做個股分析。`,
        "",
        "使用者目前篩選條件（管理頁儲存值，無儲存時為預設；伺服器會用同一組條件對回傳的全母體欄位重算符合清單並與上次清單比對新增/移除，你只需正確產出全母體價格欄位）：",
        `- 條件一${step1.cond1Enabled ? "" : "（停用）"}：${step1.drawdownWindowDays} 天窗最大回撤 > ${step1.drawdownThresholdPct}%`,
        `- 條件二${step1.cond2Enabled ? "" : "（停用）"}：${step1.lowWindowDays} 天窗最低價發生在最近 ${step1.lowRecencyDays} 天內，或現價距該低點 ≤ ${step1.distFromLowPct}%`,
        `- 組合：${step1.combine === "any" ? "任一符合" : "兩者皆符合"}；${customText}`,
        "",
        `母體定義（方案一）：原母體（美股 S&P 500 ∪ Nasdaq-100、台股上市櫃市值前 200 名）＋追蹤清單個股。本次更新當下的追蹤清單共 ${trackedRows.length} 檔：${trackedListText}。追蹤清單個股若已在原母體內（例如鴻海 2317 在台股市值前 200），不要重複、不要加 source 欄位；若不在原母體內（例如 UiPath PATH、Unity U 非 S&P 500／Nasdaq-100 成分，今國光 6209 非台股市值前 200），必須以與原母體完全相同的口徑（Yahoo adjclose 日線、相同回撤／低點窗、相同技術指標計算）額外抓取並加入 universe，物件加 "source":"tracking"，industry 填該公司產業（如 PATH「企業軟體（自動化／AI編排）」、U「遊戲引擎／廣告科技」、6209「光電業」），美股 indices 省略、台股 listing 填上市／上櫃（先確認，6209 為上市 6209.TW）且 mktcap_rank／market_cap_yi_twd 省略。已自追蹤清單移除、且不在原母體的個股不得出現在 universe（本次更新即移出）。追蹤清單每檔都必須出現在 universe 中，缺任一檔視為整輪失敗（依下方失敗方式寫回，不要寫回半套）。`,
        "",
        "做法（沿用 2026-12-16 研究腳本與口徑，不要改口徑；本次起每檔另計算技術指標）：",
        `1. 建立輸出目錄 ~/workspace/stock-screening-weekly/${today}/，把 ~/workspace/stock-screening-2026-12-16/us/screen_us.py 與 tw/screen_tw.py 複製進去（不要覆寫原始研究目錄的檔案）。在輸出目錄新增 indicators.py，內容 exactly 為下方「指標計算函式」整段（不要改公式），兩支腳本都 import 它。`,
        "指標計算函式（indicators.py 全文）：",
        "----- indicators.py 開始 -----",
        INDICATORS_PY.trim(),
        "----- indicators.py 結束 -----",
        "指標口徑（與函式一致，不要自行改定義）：RSI(14) Wilder 平滑；MACD 12/26/9（DIF=EMA12−EMA26 快慢線差、signal=EMA9(DIF)、柱狀體=DIF−signal，另附柱狀體/現價%供跨股比較）；KD(9,3,3) K/D 值；均線乖離=(adjclose 現價/MA20、MA60、MA200−1)×100%；均線排列 MA20>MA60>MA200=多頭（bullish）、MA20<MA60<MA200=空頭（bearish）、其餘=糾結（tangled）；布林通道 20 日 ±2 母體標準差，%B=(現價−下軌)/(上軌−下軌)、距下軌%=(現價/下軌−1)×100%；ATR(14) Wilder，ATR波動率%=ATR/現價×100%；量比=近5日均量/近20日均量；52週高點回撤%=(現價/近252個交易日最高 adjclose−1)×100%（負值）、距52週低點%=(現價/近252日最低 adjclose−1)×100%；相對大盤強弱=近63個交易日個股報酬−指數報酬（百分點，美股指數 ^GSPC、台股指數 ^TWII，指數取同日起訖日或之前最近交易日收盤）。歷史不足該指標所需天數者填 null，不要推估。",
        `2. 美股：修改複製後的 screen_us.py——抓取窗由 as-of 前 230 天擴大為前 760 天（period1=as-of−760 天，確保 MA200 與 52 週窗有足夠交易日；回撤/低點窗計算仍只用 WINDOW_3M_DAYS / WINDOW_6M_DAYS，不要因擴大抓取窗改變原口徑）；fetch_prices 另保留每根日線的 open/high/low/close/volume（quote 陣列），以 adjclose/close 比值調整 open/high/low（close 用 adjclose；無 adjclose 時用 close 原值），組 bars（由舊到新，date 為 ISO 字串）供 compute_indicators 使用；原有 points/回撤/低點邏輯與最後一根 null 補齊邏輯不變（補齊的那根也要進 bars，volume 用 quote volume 或 0）。另以同一 Yahoo chart API 抓 ^GSPC 同窗日線收盤組 index_by_date。然後 python3 screen_us.py --as-of ${today} --out <輸出目錄>/us（母體 S&P 500 ∪ Nasdaq-100，Wikipedia 成分股）。若回撤期間不是 92 天或低點期間不是 183 天，先把複製後腳本的 WINDOW_3M_DAYS / WINDOW_6M_DAYS 改為 ${step1.drawdownWindowDays} / ${step1.lowWindowDays} 再跑。每檔輸出物件新增 indicators 欄位（compute_indicators 回傳 dict 原樣）。追蹤清單的美股若不在成分股母體內，把該代號以相同 fetch_prices／compute 流程額外抓取（可加進複製後腳本的母體清單或另寫小腳本共用同一函式），輸出物件加 source:"tracking"、indices 省略。`,
        `3. 台股：修改複製後的 screen_tw.py——BASE_DATE 改為 date(${today.slice(0, 4)}, ${Number(today.slice(5, 7))}, ${Number(today.slice(8, 10))})${step1.drawdownWindowDays !== 92 || step1.lowWindowDays !== 183 ? `，窗天數 92 / 183 改為 ${step1.drawdownWindowDays} / ${step1.lowWindowDays}` : ""}；Yahoo 抓取 range 由 7mo 改為 2y（回撤/低點窗仍以 price_date 前 ${step1.drawdownWindowDays} / ${step1.lowWindowDays} 天截取，不要改變原口徑）；fetch_prices 另保留 open/high/low/close/volume，以 adjclose/close 比值調整 open/high/low、close 用 adjclose 組 bars（台股 price 欄位仍為未調整收盤，指標一律 adjclose 口徑）；另抓 ^TWII 同窗日線收盤組 index_by_date；每檔輸出新增 indicators 欄位。再執行（母體上市櫃市值前 200 名，TWSE/TPEx OpenAPI 市值口徑）。追蹤清單的台股若不在市值前 200，把該代號以相同 fetch_prices／screen_one 流程額外抓取（ticker 依上市 .TW／上櫃 .TWO 先確認），輸出物件加 source:"tracking"、listing 填上市／上櫃，mktcap_rank／market_cap_yi_twd 省略。`,
        "4. 速率限制：循序抓取、尊重腳本內建 sleep；HTTP 429 為硬停止——立即中止整輪、不要再對該供應商發請求，依下方失敗方式寫回。5xx/網路錯誤才重試。指標與價格共用同一次抓取，不要為指標重抓每檔（指數各市場只抓一次）。",
        "5. 合併全母體：美股 screening_us_all.json（list）與台股 screening_tw_all.json 的 results，產出 <輸出目錄>/snapshot.json，形狀 exactly：{\"meta\":{\"generated\":\"<台北日期>\",\"price_dates\":{\"US\":\"<美股最新價格日>\",\"TW\":\"<台股最新價格日>\"},\"universe\":{\"US\":\"S&P 500 ∪ Nasdaq-100 成分股去重 N 檔＋追蹤清單加入 M 檔（代號）\",\"TW\":\"上市櫃市值前200名（市值以<日期>收盤計）＋追蹤清單加入 M 檔（代號）\"},\"sources\":[\"Yahoo Finance chart API adjclose日線（含成交量，技術指標同源計算）\",\"Wikipedia S&P500/Nasdaq-100成分股\",\"TWSE/TPEx OpenAPI\",\"Yahoo Finance ^GSPC/^TWII 指數日線（相對強弱）\"]},\"universe\":[每檔物件]}。每檔欄位 exactly：code（美股=代號本身、台股=數字代號）、ticker、name、market（US/TW）、industry、price、price_date、max_drawdown_3m_pct、dd_high_date、dd_high_price、dd_low_date、dd_low_price、low_6m、low_6m_date、dist_from_6m_low_pct、indicators（compute_indicators 回傳 dict：indicator_date、rsi14、macd_diff、macd_signal、macd_hist、macd_hist_pct、kd_k、kd_d、ma20、ma60、ma200、bias_ma20_pct、bias_ma60_pct、bias_ma200_pct、ma_alignment、bollinger_pct_b、bollinger_dist_lower_pct、atr14、atr_pct、volume_ratio、high_52w、low_52w、drawdown_52w_pct、dist_52w_low_pct、relative_strength_3m_pp，歷史不足者為 null）；美股另帶 sub_industry、indices，台股另帶 listing、mktcap_rank、market_cap_yi_twd；追蹤清單加入且不在原母體者另帶 source:\"tracking\"（已在原母體的追蹤股不帶、不重複）。抓取失敗（error 非空或欄位缺失）的個股不要編造數字：自 universe 剔除並在完成訊息中列出代號與原因。",
        "6. 寫回前自我檢查：美股母體應約 500 檔以上、台股約 190 檔以上（另加追蹤清單加入者），price_date 為最近交易日；追蹤清單每一檔都必須在 universe 中（原母體或 source=\"tracking\"），且 source=\"tracking\" 者只能是目前追蹤清單中不在原母體的個股，缺檔或多出已移除者視為整輪失敗；指標覆蓋率：全母體至少 90% 的個股 indicators.rsi14 非 null、至少 80% ma200 非 null（新上市歷史不足者除外），indicator_date 與 price_date 一致；任一市場整批失敗、母體明顯不足（美股 <400 或台股 <150）、價格日期異常舊、或指標覆蓋率明顯不足（例如函式未接上、bars 為空），視為整輪失敗，不要寫回半套資料。",
        "",
        "寫回方式：成功時呼叫 saveScreeningSnapshot，status=\"done\"，snapshotFile 傳 {\"$file\": \"<snapshot.json 絕對路徑>\"}。失敗時（429、抓取失敗、母體不足等）呼叫 saveScreeningSnapshot，status=\"failed\"，error 寫明原因；系統會保留舊清單並在介面標示失敗，不要清空或寫入部分資料。",
        "邊界：只更新篩選價格清單；不修改管理頁設定、不做深度分析、不通知使用者。研究篩選，不構成買賣建議。",
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(message, {
        expectsAction: "saveScreeningSnapshot",
        dedupeKey: `screening-refresh-${Date.now()}`,
      });
      if (!spawned.ok) {
        await saveScreeningState(ctx, {
          ...state,
          status: "failed",
          error: spawned.error,
        });
        return { ok: false, message: spawned.error };
      }
      await saveScreeningState(ctx, { ...state, taskId: spawned.taskId });
      return {
        ok: true,
        message: "已開始依目前條件重新抓取美股與台股價格並更新清單，完成後新進標的會標記 NEW。",
      };
    },
  }),

  saveScreeningSnapshot: defineAction({
    description:
      "Writes the weekly-refreshed screening universe back (called by the refresh agent task with the snapshot JSON file; the universe must include every current tracking-list stock, extras outside the original universe marked source=tracking, and removed tracked extras are dropped), diffing the matched list against the previous snapshot to mark newcomers NEW; a failure report keeps the previous list.",
    request: z.object({
      status: z.enum(["done", "failed"]),
      // Snapshot JSON file passed as {"$file": path}; arrives base64-encoded.
      snapshotFile: z.string().max(4000000).optional(),
      error: z.string().max(2000).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      added: z.number(),
      removed: z.number(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; message: string; added: number; removed: number }> {
      const state = await loadScreeningState(ctx);
      const fail = async (error: string) => {
        await saveScreeningState(ctx, {
          ...state,
          status: "failed",
          error,
          taskId: null,
        });
        return { ok: false, message: error, added: 0, removed: 0 };
      };
      if (args.status === "failed") {
        return fail(args.error?.trim() || "更新失敗，已保留上次清單。");
      }
      if (!args.snapshotFile) {
        return fail("更新任務未附上清單快照檔案，已保留上次清單。");
      }
      let raw: unknown;
      try {
        const text = args.snapshotFile.trimStart().startsWith("{")
          ? args.snapshotFile
          : Buffer.from(args.snapshotFile, "base64").toString("utf-8");
        raw = JSON.parse(text);
      } catch {
        return fail("清單快照檔案無法解析，已保留上次清單。");
      }
      const parsed = screeningSnapshotFileSchema.safeParse(raw);
      if (!parsed.success) {
        return fail("清單快照欄位不完整或格式不符，已保留上次清單。");
      }
      const { meta } = parsed.data;
      let universe = parsed.data.universe;
      const usCount = universe.filter((s) => s.market === "US").length;
      const twCount = universe.length - usCount;
      if (usCount < 400 || twCount < 150) {
        return fail(
          `母體檔數不足（美股 ${usCount}、台股 ${twCount}），已保留上次清單。`,
        );
      }
      const keys = universe.map((s) => `${s.market}:${s.code}`);
      if (new Set(keys).size !== keys.length) {
        return fail("清單快照含重複代號，已保留上次清單。");
      }
      // 方案一 sync: every currently tracked stock must be in the new
      // universe (original universe or source="tracking"); a missing one
      // fails the whole refresh rather than silently dropping it. Extras
      // marked source="tracking" that are no longer tracked are dropped
      // here, so a removed tracked stock leaves the universe on refresh.
      const trackedKeys = await loadTrackedKeys(ctx);
      universe = universe.filter(
        (s) =>
          s.source !== "tracking" || trackedKeys.has(`${s.market}:${s.code}`),
      );
      const presentKeys = new Set(
        universe.map((s) => `${s.market}:${s.code}`),
      );
      const missingTracked = [...trackedKeys].filter(
        (k) => !presentKeys.has(k),
      );
      if (missingTracked.length > 0) {
        return fail(
          `新清單缺少追蹤清單個股（${missingTracked.join("、")}），母體須含追蹤清單個股，已保留上次清單。`,
        );
      }
      const settings = await loadSettings(ctx);
      const step1 = state.conditionsUsed ?? settings?.step1 ?? DEFAULT_STEP1;
      const ready = indicatorsReady(universe);
      const hasTechnical = step1.custom.some(
        (c) => c.enabled && isTechnicalField(c.field),
      );
      if (hasTechnical && !ready) {
        return fail(
          "新清單技術指標覆蓋不足（半數以上個股缺 RSI 等指標），無法依技術指標條件重算，已保留上次清單。",
        );
      }
      const matchedKeys = universe
        .filter((s) => screeningPass(s, step1, ready))
        .map((s) => `${s.market}:${s.code}`);
      // Diff against the previous list including tracked extras merged at
      // read time, so PATH/6209 are not falsely marked NEW on the first
      // refresh after they joined the universe.
      const prevState = await withTrackingExtras(ctx, state);
      const prev = new Set(prevState.matchedKeys);
      const next = new Set(matchedKeys);
      const newKeys = matchedKeys.filter((k) => !prev.has(k));
      const removedCount = prevState.matchedKeys.filter(
        (k) => !next.has(k),
      ).length;
      // NEW marks only the latest refresh's newcomers; first-seen date is
      // this snapshot's data date. Stocks still listed next week lose NEW.
      const firstSeen: Record<string, string> = {};
      for (const k of newKeys) firstSeen[k] = meta.generated;
      await saveScreeningState(ctx, {
        status: "done",
        universe,
        meta,
        matchedKeys,
        newKeys,
        firstSeen,
        addedCount: newKeys.length,
        removedCount,
        lastUpdatedAt: new Date().toISOString(),
        lastAttemptAt: state.lastAttemptAt ?? new Date().toISOString(),
        error: "",
        conditionsUsed: step1,
        dataWindows: {
          drawdownWindowDays: step1.drawdownWindowDays,
          lowWindowDays: step1.lowWindowDays,
        },
        taskId: null,
        // The refreshed universe already contains every tracked stock;
        // between-refresh manual extras are superseded.
        trackingExtras: [],
      });
      return {
        ok: true,
        message: `清單已更新（資料日期 ${meta.generated}）：符合 ${matchedKeys.length} 檔，新增 ${newKeys.length} 檔、移除 ${removedCount} 檔。`,
        added: newKeys.length,
        removed: removedCount,
      };
    },
  }),

  saveTrackingUniverseExtra: defineAction({
    description:
      "Writes one tracked stock into the screening universe between weekly refreshes (called by the analysis task after a manual add or re-analysis): the stock's price snapshot (price, 3-month max drawdown with high/low, 6-month low and distance, optional technical indicators, fetched with the same Yahoo adjclose method as the weekly refresh) is stored marked source=tracking and merged into the displayed universe, so it shows in the screening list with the 追蹤清單加入 badge and condition verdict; the next weekly refresh supersedes it. The stock must currently be on the tracking list.",
    request: z.object({ stock: screeningStockSchema }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; message: string }> {
      const stock: ScreeningStock = { ...args.stock, source: "tracking" };
      const key = `${stock.market}:${stock.code}`;
      const trackedKeys = await loadTrackedKeys(ctx);
      if (!trackedKeys.has(key)) {
        return {
          ok: false,
          message: `${key} 不在追蹤清單，未加入篩選清單。`,
        };
      }
      const state = await loadScreeningState(ctx);
      const extras = (state.trackingExtras ?? []).filter(
        (s) => `${s.market}:${s.code}` !== key,
      );
      extras.push(stock);
      await saveScreeningState(ctx, { ...state, trackingExtras: extras });
      return {
        ok: true,
        message: `${stock.code} ${stock.name} 已加入篩選清單（追蹤清單加入），價格日 ${stock.price_date}。`,
      };
    },
  }),

  // -------------------------------------------------------------------------
  // Scheduled deep analysis of pending stocks （待分析個股陸續排程分析）
  // -------------------------------------------------------------------------

  saveScreeningAnalysis: defineAction({
    description:
      "Writes deep-analysis results for screening-list stocks (single stock via `analysis`, or a batch via `analyses`), in the same format as the existing bundled analyses: code, name, market, analysis_date, past-year financial trend (financials_1y summary + quarterly metrics), earnings-call key messages, industry cycle, product positioning / R&D strategy, operating strategy, challenges, opportunities, key verification indicators, and source links. Content must follow the analysis dimensions enabled in 管理頁 (read them via getSettings step2.dimensions; custom-dimension content goes in dimension_contents under the dimension's exact name; the built-in 投資屬性 dimension's note lists the fixed 12-tag vocabulary and per-tag criteria and must stay in sync with investment_tags). Also classify each stock's 投資屬性 in `investment_tags`: 2–3 tags from the fixed vocabulary 成長型／價值型／景氣循環型／轉機修復型／現金牛型／股息型／題材敘事型／高波動型／客戶集中風險／槓桿/現金流風險／估值偏高／基本面穩健， judged from the analysis (e.g. high revenue growth with expanding margins = 成長型, low valuation with stable cash flow = 價值型／現金牛型, cycle peak/trough = 景氣循環型, loss-to-profit or restructuring = 轉機修復型, single-customer revenue share high = 客戶集中風險, negative FCF or high debt = 槓桿/現金流風險); Also write `investment_tag_basis`: one sentence per tag citing a concrete fact from the analysis (revenue growth rate, gross/operating margin, customer revenue share, FCF/debt, cycle position). The tags show as up to 3 representative badges on the featured （精選） and screening lists, with basis on the stock page, and are filterable; when tags or basis are omitted they are derived from the analysis text on read, so every analyzed stock page shows 2–3 tags with basis. A written stock flips from 待分析 to 已分析 in the screening list and its page shows the full analysis; re-writing the same code overwrites with the newer version and its analysis date. The optional `progress` field lets the scheduling task report queue status and free-plan weekly usage % (reference only; never pause the queue based on usage percentage) in the same call. Each written report also hits the sedimentation trigger （深度報告沉澱）: its content hash and industry mapping are registered locally (identical rewrite deduped, unmapped industry to the pending-vocabulary queue, no pack auto-created) and the response message says whether up to 2 gap-filling mechanism candidates may be submitted via submitReportSedimentationCandidates at generation time — proposed only, never auto-promoted, never through backend recycling.",
    request: z.object({
      analysis: screeningAnalysisSchema.optional(),
      analyses: z.array(screeningAnalysisSchema).min(1).max(20).optional(),
      progress: analysisProgressInputSchema.optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      saved: z.number(),
      keys: z.array(z.string()),
      message: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; saved: number; keys: string[]; message: string }> {
      const items = [
        ...(args.analysis ? [args.analysis] : []),
        ...(args.analyses ?? []),
      ];
      if (items.length === 0) {
        return {
          ok: false,
          saved: 0,
          keys: [],
          message:
            "未提供分析內容：請以 analysis（單檔）或 analyses（批次陣列）傳入深度分析結果。",
        };
      }
      // Last write wins if a batch repeats a stock.
      const byKey = new Map<string, ScreeningAnalysis>();
      for (const item of items) {
        const normalized = normalizeScreeningAnalysis(item);
        byKey.set(analysisKey(normalized.market, normalized.code), normalized);
      }
      const db = ctx.db<typeof schema>();
      const now = new Date();
      for (const [key, a] of byKey) {
        await db
          .insert(schema.screeningAnalyses)
          .values({
            id: key,
            code: a.code,
            market: a.market,
            name: a.name ?? "",
            analysisDate: a.analysis_date,
            detail: JSON.stringify(a),
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.screeningAnalyses.id,
            set: {
              code: a.code,
              market: a.market,
              name: a.name ?? "",
              analysisDate: a.analysis_date,
              detail: JSON.stringify(a),
              updatedAt: now,
            },
          });
      }
      if (args.progress) await mergeAnalysisProgress(ctx, args.progress);
      // Sedimentation trigger （深度報告沉澱提案）: register each report
      // hash + industry mapping at generation/write time. Candidates
      // are submitted separately via
      // submitReportSedimentationCandidates (proposed only, never
      // auto-promoted, never through recyclingGate/outbox/backend).
      // Registration failure never blocks the report write.
      const sedimentationHints: string[] = [];
      for (const a of byKey.values()) {
        try {
          const registration = await registerReportSedimentation(ctx, {
            code: a.code,
            market: a.market,
            industry: a.industry ?? "",
            detailJson: JSON.stringify(a),
            trigger: "save_screening_analysis",
          });
          sedimentationHints.push(
            `${a.market}:${a.code} ${registration.hint}`,
          );
        } catch {
          sedimentationHints.push(
            `${a.market}:${a.code} 沉澱登記未完成（不影響報告寫入），下次寫入同一報告會重試登記。`,
          );
        }
      }
      ctx.invalidateQueries();
      const keys = [...byKey.keys()];
      return {
        ok: true,
        saved: keys.length,
        keys,
        message: `已寫入 ${keys.length} 檔深度分析（${keys.join("、")}），篩選清單已標記為已分析，個股頁顯示完整內容。${sedimentationHints.join(" ")}`,
      };
    },
  }),

  saveAnalysisProgress: defineAction({
    description:
      "Reports the scheduled-analysis queue progress from the scheduling task: status (running / paused_usage / completed / not_started), free-plan weekly usage percentage (reference only; do not pause based on usage), an optional note, next run time, and the stock currently being analyzed. Omitted fields keep their previous values; the interface only displays what is reported here.",
    request: analysisProgressInputSchema,
    response: z.object({
      ok: z.literal(true),
      status: analysisProgressStatusSchema,
      usagePct: z.number().nullable(),
      usageLimitPct: z.number(),
      updatedAt: z.string().nullable(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      status: AnalysisProgressStatus;
      usagePct: number | null;
      usageLimitPct: number;
      updatedAt: string | null;
    }> {
      const next = await mergeAnalysisProgress(ctx, args);
      ctx.invalidateQueries();
      return {
        ok: true,
        status: next.status,
        usagePct: next.usagePct,
        usageLimitPct: next.usageLimitPct,
        updatedAt: next.updatedAt,
      };
    },
  }),

  getAnalysisProgress: defineAction({
    description:
      "Returns deep-analysis progress for the screening list: analyzed / pending / total counts against the current list (condition passers plus every tracked stock in the universe, which is listed and analyzed unconditionally; including any bundled baseline analyses), pendingTrackedKeys (tracked stocks still awaiting analysis — the queue analyzes these first), the stored-analysis keys, the most recently completed stocks with their analysis dates, and the queue status plus free-plan weekly usage percentage (reference only) as last reported by the scheduling task.",
    request: z.object({}),
    response: analysisProgressResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx): Promise<z.infer<typeof analysisProgressResponse>> {
      if ((await getListAccess(ctx)) === "denied") {
        return {
          analyzedCount: 0,
          pendingCount: 0,
          totalCount: 0,
          pendingTrackedKeys: [],
          storedCount: 0,
          analyzedKeys: [],
          analysisDates: {},
          staleCount: 0,
          investmentTags: {},
          recent: [],
          status: "not_started",
          usagePct: null,
          usageLimitPct: 100,
          note: "",
          nextRunAt: null,
          current: null,
          progressUpdatedAt: null,
        };
      }
      const db = ctx.db<typeof schema>();
      const [progress, rawState, rows] = await Promise.all([
        loadAnalysisProgress(ctx),
        loadScreeningState(ctx),
        db
          .select()
          .from(schema.screeningAnalyses)
          .orderBy(desc(schema.screeningAnalyses.updatedAt)),
      ]);
      const state = await withTrackingExtras(ctx, rawState);
      const analyzedKeySet = new Set<string>([
        ...BUNDLED_ANALYZED_KEYS,
        ...rows.map((r) => r.id),
      ]);
      // The screening list is condition passers plus every tracked stock in
      // the universe (listed and analyzed unconditionally). On the bundled
      // baseline (no stored universe) tracked presence is known via the
      // matched keys and the tracking extras.
      const trackedKeys = await loadTrackedKeys(ctx);
      const universeKeys = state.universe
        ? new Set(state.universe.map((s) => `${s.market}:${s.code}`))
        : new Set<string>([
            ...state.matchedKeys,
            ...(state.trackingExtras ?? []).map(
              (s) => `${s.market}:${s.code}`,
            ),
          ]);
      const trackedInList = [...trackedKeys].filter((k) =>
        universeKeys.has(k),
      );
      const listKeys = [...new Set([...state.matchedKeys, ...trackedInList])];
      const totalCount = listKeys.length;
      const analyzedCount = listKeys.filter((k) =>
        analyzedKeySet.has(k),
      ).length;
      const pendingCount = totalCount - analyzedCount;
      const pendingTrackedKeys = trackedInList.filter(
        (k) => !analyzedKeySet.has(k),
      );
      const investmentTags: Record<string, string[]> = {};
      for (const row of rows) {
        try {
          const parsed = screeningAnalysisSchema.safeParse(
            JSON.parse(row.detail),
          );
          if (parsed.success) {
            investmentTags[row.id] = resolveInvestmentTags(parsed.data);
          }
        } catch {
          // Unparseable stored detail: no tags can be derived; the stock
          // still counts as analyzed (its page falls back to the bundled
          // analysis or the pending state).
        }
      }
      const analysisDates: Record<string, string> = {};
      for (const [key, bundled] of BUNDLED_ANALYSES) {
        analysisDates[key] = bundled.analysis_date;
        if (!investmentTags[key]) {
          investmentTags[key] = resolveInvestmentTags(bundled);
        }
      }
      for (const row of rows) analysisDates[row.id] = row.analysisDate;
      const baseDate = state.meta?.generated ?? BASELINE_DATA_DATE;
      const [by = 1970, bm = 1, bd = 1] = baseDate.split("-").map(Number);
      const staleCutoff = new Date(Date.UTC(by, bm - 1, bd) - 28 * 86400000)
        .toISOString()
        .slice(0, 10);
      const staleCount = listKeys.filter((k) => {
        const d = analysisDates[k];
        return d !== undefined && d < staleCutoff;
      }).length;
      return {
        analyzedCount,
        pendingCount,
        totalCount,
        pendingTrackedKeys,
        storedCount: rows.length,
        analyzedKeys: rows.map((r) => r.id),
        analysisDates,
        staleCount,
        investmentTags,
        recent: rows.slice(0, 10).map((r) => ({
          code: r.code,
          name: r.name,
          market: r.market,
          analysisDate: r.analysisDate,
          updatedAt: r.updatedAt.toISOString(),
        })),
        // A list with nothing pending is complete whatever was last reported
        // (e.g. the weekly refresh shrank the list to analyzed stocks only).
        status:
          pendingCount === 0 && totalCount > 0 ? "completed" : progress.status,
        usagePct: progress.usagePct,
        usageLimitPct: progress.usageLimitPct,
        note: progress.note,
        nextRunAt: progress.nextRunAt,
        current: progress.current,
        progressUpdatedAt: progress.updatedAt,
      };
    },
  }),

  getScreeningAnalysis: defineAction({
    description:
      "Returns the stored deep analysis for one screening-list stock (written by the scheduled analysis queue), or null when it has not been analyzed yet beyond the bundled snapshot.",
    request: z.object({
      code: z.string().trim().min(1).max(20),
      market: z.enum(["US", "TW"]),
    }),
    response: z.object({
      analysis: screeningAnalysisSchema.nullable(),
      updatedAt: z.string().nullable(),
    }),
    privileged: SYNC_PRIVILEGED,
    async handler(
      ctx,
      args,
    ): Promise<{
      analysis: ScreeningAnalysis | null;
      updatedAt: string | null;
    }> {
      if ((await getListAccess(ctx)) === "denied") {
        return { analysis: null, updatedAt: null };
      }
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.screeningAnalyses)
        .where(
          eq(schema.screeningAnalyses.id, analysisKey(args.market, args.code)),
        )
        .limit(1);
      const row = rows[0];
      if (!row) {
        const bundled = baselineAnalysis(args.market, args.code);
        return {
          analysis: bundled
            ? {
                ...bundled,
                investment_tags: resolveInvestmentTags(bundled),
                investment_tag_basis: resolveInvestmentTagBasis(bundled),
              }
            : null,
          updatedAt: null,
        };
      }
      try {
        const parsed = screeningAnalysisSchema.safeParse(JSON.parse(row.detail));
        if (parsed.success) {
          return {
            // Fill 投資屬性標籤與分類依據 on read for analyses written
            // before those fields existed (rule-derived from the analysis
            // text), so the stock page always shows 2–3 tags with basis,
            // identical to the screening-list tags.
            analysis: {
              ...parsed.data,
              investment_tags: resolveInvestmentTags(parsed.data),
              investment_tag_basis: resolveInvestmentTagBasis(parsed.data),
            },
            updatedAt: row.updatedAt.toISOString(),
          };
        }
      } catch {
        // fall through to null
      }
      return { analysis: null, updatedAt: row.updatedAt.toISOString() };
    },
  }),

  checkListRelease: defineAction({
    description:
      "Authorized weekly list-release check for consented subscriber installs (2026-12-22 pure-subscription switch, aligned to the deployed backend): signs a POST /v1/release/latest to the sync backend with the anonymous install key, receiving the latest release metadata plus a 15-minute download token (403 consent_required when the backend has no consent record — the client then declares consent via POST /v1/consent and retries once; 404 when no release is published yet). When a newer release sequence is available it downloads the bundle from the backend distribution path (2026-12-23 weekly list moved from GitHub push to backend publishing): a valid release.backend_bundle {sequence,total_size,total_chunks,chunk_size,bundle_sha256,path} is fetched chunk by chunk from GET /v1/release/bundle/{sequence}/chunks/{i} with the x-download-token header, validating sequence match, total_chunks 1-64, total_size within the download cap, per-chunk sizes (last chunk remainder), corresponding parts sha256 when present, and total size + bundle_sha256 before assembly; a missing/invalid backend_bundle (including sequence mismatch) falls back to the legacy parts/download_urls/download_url locations (parts are backend absolute URLs for older clients), per-part and manifest sha256 verified either way; JSON bundle or base64 tar.gz data bundle, validates the whole bundle (screening universe, v19 featured snapshot, deep analyses, central screening conditions) and applies it atomically without touching tracking/research/sync state, stripping any central tracking marks so the local tracking overlay stays authoritative. Locked (local production) and unconsented installs make zero requests. Any failure keeps the previously applied release and records the check outcome so the interface labels the old base date. force=true bypasses the auto-check throttle (manual 檢查最新清單， and the immediate pull inside the consent flow right after agreeing). Industry-pack snapshot (2026-12-23 開啟介面觸發檢查）: opening the interface triggers this check not only when the list base date is stale but also when the pack snapshot is missing, behind the applied release sequence, or expired (>28 days) — consent gate unchanged (only consented installs check; locked/denied make zero requests). If the list is already at the latest sequence but the pack lags, the same bundle is downloaded once for a pack-only backfill (lists not re-applied); a bundle without industry_packs, a malformed snapshot, or any download/merge failure keeps the old pack snapshot untouched (validated before any write, applied in one batch, older sequences never overwrite). Auto-checks stay throttled (6h after an applied release, 30m after a failure with none applied); packSequence/packApplied/packUpToDate report the pack outcome separately from the list outcome. The pack path stays separate from per-stock tracking-report production (weekly bundle distribution vs on-demand report generation). Download-burst guard (2026-12-29): checks are serialized and re-read applied/pack state after any in-flight check; download/apply failures persist an exponential backoff (5m doubling to 6h) that force cannot bypass for the same sequence (a newer sequence still downloads immediately), pack-only failures back off 24h doubling to 7d and a bundle without a pack snapshot blocks same-sequence pack re-download for 7d; verified chunks are cached in-process (24h) so retries do not re-download them.",
    request: z.object({ force: z.boolean().optional() }),
    response: z.object({
      ok: z.boolean(),
      applied: z.boolean(),
      upToDate: z.boolean(),
      message: z.string(),
      releaseId: z.string().nullable(),
      baseDates: z.object({
        US: z.string().nullable(),
        TW: z.string().nullable(),
      }),
      lastCheckedAt: z.string().nullable(),
      packSequence: z.number().nullable(),
      packApplied: z.boolean(),
      packUpToDate: z.boolean(),
    }),
    privileged: SYNC_PRIVILEGED,
    async handler(ctx, args) {
      // Serialized: state below is read only after any in-flight check
      // has finished applying, so concurrent force/open/scheduled
      // callers see the fresh applied/pack state and short-circuit.
      return withReleaseCheckLock(async () => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.listReleaseState)
        .where(eq(schema.listReleaseState.id, 1))
        .limit(1);
      const prev = rows[0];
      const prevBase = ((): { US: string | null; TW: string | null } => {
        try {
          const parsed = JSON.parse(prev?.baseDates ?? "{}") as Record<
            string,
            unknown
          >;
          return {
            US: typeof parsed.US === "string" ? parsed.US : null,
            TW: typeof parsed.TW === "string" ? parsed.TW : null,
          };
        } catch {
          return { US: null, TW: null };
        }
      })();
      const baseLabel =
        prevBase.US || prevBase.TW
          ? `（目前基準日美股 ${prevBase.US ?? "—"}、台股 ${prevBase.TW ?? "—"}）`
          : "";
      // Industry-pack snapshot state: opening the interface checks
      // the pack version too, not only the list base date. The pack
      // needs a check when no snapshot was ever applied, its
      // sequence lags the applied release, or it is expired (>28
      // days since publish, same caliber as the measurement view).
      const packRows = await db
        .select()
        .from(schema.packSnapshotState)
        .where(eq(schema.packSnapshotState.id, 1))
        .limit(1);
      const prevPack = packRows[0];
      const prevPackSequence = prevPack?.sequence ?? null;
      const prevPackPublishedMs = prevPack?.publishedAt
        ? Date.parse(prevPack.publishedAt)
        : NaN;
      const prevPackExpired =
        Number.isFinite(prevPackPublishedMs) &&
        Date.now() - prevPackPublishedMs > 28 * 24 * 3600 * 1000;
      const appliedSequence =
        prev?.appliedReleaseId && /^\d+$/.test(prev.appliedReleaseId)
          ? Number(prev.appliedReleaseId)
          : null;
      const packNeedsCheck =
        prevPackSequence === null ||
        prevPackExpired ||
        (appliedSequence !== null && prevPackSequence < appliedSequence);
      const guard = parseReleaseGuard(prev?.releaseGuardState);
      const packLabel =
        prevPackSequence === null
          ? "產業包快照尚未取得，已保留本地產業包"
          : prevPackExpired
            ? `產業包快照已過期（sequence ${prevPackSequence}），已保留舊快照`
            : `產業包快照 sequence ${prevPackSequence} 落後清單，已保留舊快照`;
      const packFields = (
        packSequence: number | null,
        packApplied: boolean,
        releaseSequence: number | null,
        expired: boolean = prevPackExpired,
      ) => ({
        packSequence,
        packApplied,
        packUpToDate:
          packSequence !== null &&
          !expired &&
          (releaseSequence === null || packSequence >= releaseSequence),
      });
      // Expiry of a just-merged snapshot, from its own published_at.
      const mergedPackExpired = (raw: unknown): boolean => {
        const published =
          raw !== null && typeof raw === "object"
            ? (raw as Record<string, unknown>).published_at
            : null;
        const ms = typeof published === "string" ? Date.parse(published) : NaN;
        return (
          Number.isFinite(ms) && Date.now() - ms > 28 * 24 * 3600 * 1000
        );
      };
      const record = async (patch: {
        appliedReleaseId?: string | null;
        baseDates?: { US: string | null; TW: string | null };
        publishedAt?: string | null;
        lastStatus: string;
        lastError?: string;
        guard?: ReleaseGuard;
      }) => {
        const now = new Date();
        const value = {
          id: 1,
          appliedReleaseId:
            patch.appliedReleaseId !== undefined
              ? patch.appliedReleaseId
              : (prev?.appliedReleaseId ?? null),
          baseDates: JSON.stringify(patch.baseDates ?? prevBase),
          publishedAt:
            patch.publishedAt !== undefined
              ? patch.publishedAt
              : (prev?.publishedAt ?? null),
          lastCheckedAt: now,
          lastStatus: patch.lastStatus,
          lastError: patch.lastError ?? "",
          releaseGuardState: JSON.stringify(patch.guard ?? guard),
          updatedAt: now,
        };
        await db
          .insert(schema.listReleaseState)
          .values(value)
          .onConflictDoUpdate({
            target: schema.listReleaseState.id,
            set: value,
          });
        return now.toISOString();
      };
      // Auto-check throttle: an applied release is re-checked at most
      // every 6 hours on open; a never-applied install retries at most
      // every 30 minutes after a failed check. Manual force bypasses.
      if (!args.force && prev?.lastCheckedAt) {
        const ageMs = Date.now() - prev.lastCheckedAt.getTime();
        const throttleMs = prev.appliedReleaseId
          ? 6 * 3600 * 1000
          : 30 * 60 * 1000;
        if (ageMs < throttleMs) {
          return {
            ok: true,
            applied: false,
            upToDate: Boolean(prev.appliedReleaseId),
            message: prev.appliedReleaseId
              ? packNeedsCheck
                ? `已套用最新檢查的清單 release${baseLabel}；${packLabel}，稍後開啟介面會自動檢查新版（或按「檢查最新清單」立即檢查）。`
                : `已套用最新檢查的清單 release${baseLabel}。`
              : "清單 release 檢查剛失敗，稍後開啟介面會自動重試，已保留目前清單與產業包快照。",
            releaseId: prev.appliedReleaseId,
            baseDates: prevBase,
            lastCheckedAt: prev.lastCheckedAt.toISOString(),
            ...packFields(prevPackSequence, false, appliedSequence),
          };
        }
      }
      // Failure backoff applies even to force (manual/scheduled/agent
      // retries were the burst amplifier). A sequence-scoped block
      // still allows the metadata check so a NEWER release downloads
      // immediately; an unscoped block (latest check itself failed)
      // makes zero requests until the retry time.
      if (
        guard.nextRetryAt &&
        Date.parse(guard.nextRetryAt) > Date.now() &&
        guard.blockedSequence === null
      ) {
        return {
          ok: false,
          applied: false,
          upToDate: Boolean(prev?.appliedReleaseId),
          message: `清單 release 檢查失敗退避中（原因代碼：${guard.reason || "failed"}），已保留目前清單${baseLabel}與產業包快照，${guard.nextRetryAt} 後自動重試；重複檢查不會重新下載。`,
          releaseId: prev?.appliedReleaseId ?? null,
          baseDates: prevBase,
          lastCheckedAt: prev?.lastCheckedAt?.toISOString() ?? null,
          ...packFields(prevPackSequence, false, appliedSequence),
        };
      }
      const fetched = await fetchAuthorizedListRelease(
        ctx,
        prev?.appliedReleaseId ?? null,
        {
          needPackSnapshot: packNeedsCheck,
          downloadGuard: {
            blockedSequence: guard.blockedSequence,
            retryAt: guard.nextRetryAt,
            packBlockedSequence: guard.packBlockedSequence,
            packRetryAt: guard.packNextRetryAt,
          },
        },
      );
      if (fetched.kind === "backoff") {
        const packScope = fetched.scope === "pack";
        return {
          ok: !packScope ? false : true,
          applied: false,
          upToDate: packScope,
          message: packScope
            ? `清單已是最新 release；產業包補抓失敗退避中，${fetched.retryAt} 後才會重新下載同一版補產業包（新版發布會立即檢查），已保留舊快照。`
            : `清單 release ${fetched.sequence} 下載失敗退避中，已保留目前清單${baseLabel}，${fetched.retryAt} 後自動重試；重複檢查不會重新下載同一版（新版發布會立即下載）。`,
          releaseId: prev?.appliedReleaseId ?? null,
          baseDates: prevBase,
          lastCheckedAt: prev?.lastCheckedAt?.toISOString() ?? null,
          ...packFields(prevPackSequence, false, appliedSequence),
        };
      }
      if (fetched.kind === "locked") {
        return {
          ok: true,
          applied: false,
          upToDate: true,
          message:
            "本地鎖定安裝：清單與產業包於本地維護，不向伺服器拉取 release 或產業包快照。",
          releaseId: prev?.appliedReleaseId ?? null,
          baseDates: prevBase,
          lastCheckedAt: prev?.lastCheckedAt?.toISOString() ?? null,
          ...packFields(prevPackSequence, false, appliedSequence),
        };
      }
      if (fetched.kind === "denied") {
        return {
          ok: false,
          applied: false,
          upToDate: false,
          message:
            "同意資料同步後才可取得篩選清單、精選清單、分析報告與產業包快照；未同意前不向伺服器發出任何請求，已保留本地產業包。",
          releaseId: prev?.appliedReleaseId ?? null,
          baseDates: prevBase,
          lastCheckedAt: prev?.lastCheckedAt?.toISOString() ?? null,
          ...packFields(prevPackSequence, false, appliedSequence),
        };
      }
      if (fetched.kind === "error") {
        const failures = guard.failures + 1;
        const checkedAt = await record({
          lastStatus: "failed",
          lastError: fetched.reason,
          guard: {
            ...guard,
            failures,
            blockedSequence: fetched.sequence ?? null,
            nextRetryAt: retryAtIso(listBackoffMs(failures)),
            reason: fetched.reason,
          },
        });
        return {
          ok: false,
          applied: false,
          upToDate: false,
          message:
            fetched.reason === "release_not_found"
              ? `伺服器尚無已發布的清單 release，已保留目前清單${baseLabel}與產業包快照；發布後開啟介面或按「檢查最新清單」即可拉取。`
              : `清單 release 檢查未完成（原因代碼：${fetched.reason}），已保留目前清單${baseLabel}與產業包快照，稍後開啟介面會自動重試。`,
          releaseId: prev?.appliedReleaseId ?? null,
          baseDates: prevBase,
          lastCheckedAt: checkedAt,
          ...packFields(prevPackSequence, false, appliedSequence),
        };
      }
      const payload = fetched.payload;
      const releaseId =
        typeof payload.release_id === "string" && payload.release_id
          ? payload.release_id
          : typeof payload.releaseId === "string" && payload.releaseId
            ? payload.releaseId
            : null;
      const payloadBase = ((): { US: string | null; TW: string | null } => {
        const raw =
          (payload.base_dates as Record<string, unknown> | undefined) ??
          (payload.baseDates as Record<string, unknown> | undefined);
        return {
          US: typeof raw?.US === "string" ? raw.US : null,
          TW: typeof raw?.TW === "string" ? raw.TW : null,
        };
      })();
      if (
        payload.up_to_date === true ||
        payload.upToDate === true ||
        (releaseId !== null && releaseId === prev?.appliedReleaseId)
      ) {
        const baseDates =
          payloadBase.US || payloadBase.TW ? payloadBase : prevBase;
        const releaseSequence =
          releaseId !== null && /^\d+$/.test(releaseId)
            ? Number(releaseId)
            : appliedSequence;
        // Pack-only backfill: the bundle was downloaded because the
        // pack lagged the already-applied list. Merge only the pack;
        // lists/reports stay exactly as applied. No industry_packs
        // in the bundle (older release) or a failed merge keeps the
        // old snapshot and is recorded without marking the list
        // check failed.
        if (payload.industry_packs !== undefined) {
          try {
            const merged = await applyIndustryPackSnapshot(
              ctx,
              payload.industry_packs,
              releaseSequence,
            );
            if (merged.ok) {
              const checkedAt = await record({
                appliedReleaseId: releaseId ?? prev?.appliedReleaseId ?? null,
                baseDates,
                lastStatus: "up_to_date",
                guard: emptyReleaseGuard(),
              });
              ctx.invalidateQueries();
              return {
                ok: true,
                applied: false,
                upToDate: true,
                message: `清單已是最新 release。${merged.message}`,
                releaseId: releaseId ?? prev?.appliedReleaseId ?? null,
                baseDates,
                lastCheckedAt: checkedAt,
                ...packFields(
                  releaseSequence ?? prevPackSequence,
                  true,
                  releaseSequence,
                  mergedPackExpired(payload.industry_packs),
                ),
              };
            }
            const packFailures = guard.packFailures + 1;
            const checkedAt = await record({
              appliedReleaseId: releaseId ?? prev?.appliedReleaseId ?? null,
              baseDates,
              lastStatus: "pack_failed",
              lastError: "pack_snapshot_invalid",
              guard: {
                ...guard,
                failures: 0,
                blockedSequence: null,
                nextRetryAt: null,
                reason: "",
                packFailures,
                packBlockedSequence: releaseSequence,
                packNextRetryAt: retryAtIso(packBackoffMs(packFailures)),
                packReason: "pack_snapshot_invalid",
              },
            });
            return {
              ok: false,
              applied: false,
              upToDate: true,
              message: `清單已是最新 release。${merged.message}`,
              releaseId: releaseId ?? prev?.appliedReleaseId ?? null,
              baseDates,
              lastCheckedAt: checkedAt,
              ...packFields(prevPackSequence, false, releaseSequence),
            };
          } catch {
            const packFailures = guard.packFailures + 1;
            const checkedAt = await record({
              appliedReleaseId: releaseId ?? prev?.appliedReleaseId ?? null,
              baseDates,
              lastStatus: "pack_failed",
              lastError: "pack_snapshot_merge_failed",
              guard: {
                ...guard,
                failures: 0,
                blockedSequence: null,
                nextRetryAt: null,
                reason: "",
                packFailures,
                packBlockedSequence: releaseSequence,
                packNextRetryAt: retryAtIso(packBackoffMs(packFailures)),
                packReason: "pack_snapshot_merge_failed",
              },
            });
            return {
              ok: false,
              applied: false,
              upToDate: true,
              message: `清單已是最新 release。產業包快照合併未完成，已保留舊快照，稍後開啟介面會自動重試。`,
              releaseId: releaseId ?? prev?.appliedReleaseId ?? null,
              baseDates,
              lastCheckedAt: checkedAt,
              ...packFields(prevPackSequence, false, releaseSequence),
            };
          }
        }
        const checkedAt = await record({
          appliedReleaseId: releaseId ?? prev?.appliedReleaseId ?? null,
          baseDates,
          lastStatus: "up_to_date",
          // Bundle carries no pack snapshot: do not re-download the
          // same sequence for 7 days just to re-learn that; a newer
          // sequence re-checks the pack immediately.
          guard: packNeedsCheck
            ? {
                ...emptyReleaseGuard(),
                packFailures: guard.packFailures + 1,
                packBlockedSequence: releaseSequence,
                packNextRetryAt: retryAtIso(7 * 24 * 3600 * 1000),
                packReason: "pack_missing_in_bundle",
              }
            : emptyReleaseGuard(),
        });
        return {
          ok: true,
          applied: false,
          upToDate: true,
          message:
            packNeedsCheck
              ? `清單已是最新 release；此 release 未含產業包快照，${packLabel}，新快照發布後開啟介面會自動檢查。`
              : "清單已是最新 release，產業包快照亦為最新。",
          releaseId: releaseId ?? prev?.appliedReleaseId ?? null,
          baseDates,
          lastCheckedAt: checkedAt,
          ...packFields(prevPackSequence, false, releaseSequence),
        };
      }
      // Validate the whole bundle before writing anything: a malformed
      // or partial release never replaces the applied one.
      const failBundle = async (reason: string) => {
        const failures = guard.failures + 1;
        const checkedAt = await record({
          lastStatus: "failed",
          lastError: reason,
          guard: {
            ...guard,
            failures,
            blockedSequence:
              releaseId && /^\d+$/.test(releaseId)
                ? Number(releaseId)
                : null,
            nextRetryAt: retryAtIso(listBackoffMs(failures)),
            reason,
          },
        });
        return {
          ok: false,
          applied: false,
          upToDate: false,
          message: `新清單 release 內容不完整，已保留目前清單${baseLabel}與產業包快照。`,
          releaseId: prev?.appliedReleaseId ?? null,
          baseDates: prevBase,
          lastCheckedAt: checkedAt,
          ...packFields(prevPackSequence, false, appliedSequence),
        };
      };
      if (!releaseId) return failBundle("missing_release_id");
      const screeningParsed = screeningSnapshotFileSchema.safeParse(
        payload.screening,
      );
      if (!screeningParsed.success) return failBundle("invalid_screening");
      const featuredFile = featuredFileSchema.safeParse(payload.featured);
      const featuredSnap = featuredFile.success
        ? trimFeaturedFile(featuredFile.data)
        : (() => {
            const parsed = featuredSnapshotSchema.safeParse(payload.featured);
            return parsed.success ? parsed.data : null;
          })();
      if (!featuredSnap) return failBundle("invalid_featured");
      const analysesParsed = z
        .array(screeningAnalysisSchema)
        .max(1000)
        .safeParse(payload.analyses ?? []);
      if (!analysesParsed.success) return failBundle("invalid_analyses");
      const conditionsRaw =
        payload.conditions !== undefined
          ? ((payload.conditions as Record<string, unknown>)?.step1 ??
            payload.conditions)
          : undefined;
      const conditionsParsed =
        conditionsRaw === undefined
          ? null
          : settingsSchema.shape.step1.safeParse(conditionsRaw);
      if (conditionsParsed && !conditionsParsed.success) {
        return failBundle("invalid_conditions");
      }
      const trackedKeys = await loadTrackedKeys(ctx);
      const universe = screeningParsed.data.universe.filter(
        (s) =>
          s.source !== "tracking" || trackedKeys.has(`${s.market}:${s.code}`),
      );
      const usCount = universe.filter((s) => s.market === "US").length;
      const twCount = universe.length - usCount;
      const fUs = featuredSnap.stocks.filter((s) => s.market === "US").length;
      const fTw = featuredSnap.stocks.length - fUs;
      if (usCount < 400 || twCount < 150 || fUs < 400 || fTw < 150) {
        return failBundle("insufficient_stocks");
      }
      const keys = universe.map((s) => `${s.market}:${s.code}`);
      const fKeys = featuredSnap.stocks.map((s) => `${s.market}:${s.code}`);
      if (
        new Set(keys).size !== keys.length ||
        new Set(fKeys).size !== fKeys.length
      ) {
        return failBundle("duplicate_codes");
      }
      // Central tracking marks/models never ship to subscribers: the
      // local tracking overlay recomputes tracked section / 風報比 /
      // next verification from this install's own tracking records.
      const featuredClean: FeaturedSnapshot = {
        ...featuredSnap,
        stocks: featuredSnap.stocks.map((s) => ({
          ...s,
          is_tracking: false,
          risk_reward: null,
          risk_reward_label: "未估值",
          next_verification: null,
          rank_in_market_ab: s.rank_in_market_ab,
        })),
      };
      const currentSettings = await loadSettings(ctx);
      const step1 =
        conditionsParsed?.data ?? currentSettings?.step1 ?? DEFAULT_STEP1;
      const prevState = await withTrackingExtras(
        ctx,
        await loadScreeningState(ctx),
      );
      const ready = indicatorsReady(universe);
      const matchedKeys = universe
        .filter((s) => screeningPass(s, step1, ready))
        .map((s) => `${s.market}:${s.code}`);
      const prevMatched = new Set(prevState.matchedKeys);
      const nextMatched = new Set(matchedKeys);
      const newKeys = matchedKeys.filter((k) => !prevMatched.has(k));
      const removedCount = prevState.matchedKeys.filter(
        (k) => !nextMatched.has(k),
      ).length;
      const firstSeen: Record<string, string> = {};
      for (const k of newKeys) {
        firstSeen[k] = screeningParsed.data.meta.generated;
      }
      const present = new Set(keys);
      const trackingExtras = prevState.trackingExtras.filter(
        (s) =>
          trackedKeys.has(`${s.market}:${s.code}`) &&
          !present.has(`${s.market}:${s.code}`),
      );
      const screeningState: ScreeningState = {
        status: "done",
        universe,
        meta: screeningParsed.data.meta,
        matchedKeys,
        newKeys,
        firstSeen,
        addedCount: newKeys.length,
        removedCount,
        lastUpdatedAt: new Date().toISOString(),
        lastAttemptAt: new Date().toISOString(),
        error: "",
        conditionsUsed: step1,
        dataWindows: {
          drawdownWindowDays: step1.drawdownWindowDays,
          lowWindowDays: step1.lowWindowDays,
        },
        taskId: null,
        trackingExtras,
      };
      const baseDates = {
        US: payloadBase.US ?? featuredClean.meta.base_dates.US,
        TW: payloadBase.TW ?? featuredClean.meta.base_dates.TW,
      };
      const publishedAt =
        typeof payload.published_at === "string"
          ? payload.published_at
          : typeof payload.publishedAt === "string"
            ? payload.publishedAt
            : null;
      const now = new Date();
      // Apply atomically where the driver allows: screening + featured
      // + central conditions + release record in one batch, after the
      // analyses upserts. Tracking / research / sync tables untouched.
      const statements: Parameters<typeof db.batch>[0][number][] = [
        db
          .insert(schema.screeningState)
          .values({ id: 1, value: JSON.stringify(screeningState), updatedAt: now })
          .onConflictDoUpdate({
            target: schema.screeningState.id,
            set: { value: JSON.stringify(screeningState), updatedAt: now },
          }),
        db
          .insert(schema.featuredState)
          .values({ id: 1, value: JSON.stringify(featuredClean), updatedAt: now })
          .onConflictDoUpdate({
            target: schema.featuredState.id,
            set: { value: JSON.stringify(featuredClean), updatedAt: now },
          }),
        db
          .insert(schema.listReleaseState)
          .values({
            id: 1,
            appliedReleaseId: releaseId,
            baseDates: JSON.stringify(baseDates),
            publishedAt,
            lastCheckedAt: now,
            lastStatus: "applied",
            lastError: "",
            releaseGuardState: JSON.stringify({
              ...guard,
              failures: 0,
              blockedSequence: null,
              nextRetryAt: null,
              reason: "",
            }),
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.listReleaseState.id,
            set: {
              appliedReleaseId: releaseId,
              baseDates: JSON.stringify(baseDates),
              publishedAt,
              lastCheckedAt: now,
              lastStatus: "applied",
              lastError: "",
              releaseGuardState: JSON.stringify({
                ...guard,
                failures: 0,
                blockedSequence: null,
                nextRetryAt: null,
                reason: "",
              }),
              updatedAt: now,
            },
          }),
      ];
      if (conditionsParsed?.success && currentSettings) {
        const merged = canonicalizeSettings({
          ...currentSettings,
          step1: conditionsParsed.data,
        });
        statements.push(
          db
            .insert(schema.settings)
            .values({ id: 1, value: JSON.stringify(merged), updatedAt: now })
            .onConflictDoUpdate({
              target: schema.settings.id,
              set: { value: JSON.stringify(merged), updatedAt: now },
            }),
        );
      } else if (conditionsParsed?.success && !currentSettings) {
        // No stored settings yet: store central step1 with the default
        // analysis settings shape the client ships (step2 defaults are
        // filled by canonicalizeSettings' analysis default on read via
        // settingsSchema; dimensions must be non-empty, so only store
        // when we can preserve an existing step2 — otherwise the
        // bundled default step1 already matches central until changed,
        // and conditionsUsed above carries the applied step1).
      }
      // Analyses go first: the batch below marks the release as applied, and
      // an interruption after that mark would never be retried.
      const byKey = new Map<string, ScreeningAnalysis>();
      for (const item of analysesParsed.data) {
        const normalized = normalizeScreeningAnalysis(item);
        byKey.set(analysisKey(normalized.market, normalized.code), normalized);
      }
      for (const [key, a] of byKey) {
        await db
          .insert(schema.screeningAnalyses)
          .values({
            id: key,
            code: a.code,
            market: a.market,
            name: a.name ?? "",
            analysisDate: a.analysis_date,
            detail: JSON.stringify(a),
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.screeningAnalyses.id,
            // A newer on-demand report outlives an older weekly one.
            setWhere: sql`${schema.screeningAnalyses.analysisDate} <= excluded.analysis_date`,
            set: {
              code: a.code,
              market: a.market,
              name: a.name ?? "",
              analysisDate: a.analysis_date,
              detail: JSON.stringify(a),
              updatedAt: now,
            },
          });
      }
      const [firstStmt, ...restStmts] = statements;
      if (firstStmt) await db.batch([firstStmt, ...restStmts]);
      // Industry-pack snapshot （階段 B): optional in the bundle; merge
      // local-first after the list apply. A snapshot problem never
      // rejects the release — lists/reports already applied stand,
      // and the old pack snapshot stands untouched (validated before
      // any write, one batch; see pack.ts). The next interface open
      // re-checks the pack because its sequence now lags the list.
      const seqNum = /^\d+$/.test(releaseId) ? Number(releaseId) : null;
      let packNote = "";
      let packAppliedNow = false;
      if (payload.industry_packs !== undefined) {
        try {
          const merged = await applyIndustryPackSnapshot(
            ctx,
            payload.industry_packs,
            seqNum,
          );
          packAppliedNow = merged.ok;
          packNote = ` ${merged.message}`;
        } catch {
          packNote =
            " 產業包快照合併未完成，已保留舊快照（清單與報告已套用），下次開啟介面會自動重試。";
        }
      } else {
        packNote = ` 此 release 未含產業包快照，${packLabel}，新快照發布後開啟介面會自動檢查。`;
      }
      // Persist the pack outcome into the guard so the next open /
      // force check does not re-download this whole bundle only to
      // retry a pack merge that just failed (or re-learn the bundle
      // has no pack). Success clears the guard entirely.
      {
        const packGuard: ReleaseGuard = packAppliedNow
          ? emptyReleaseGuard()
          : payload.industry_packs === undefined
            ? {
                ...emptyReleaseGuard(),
                packFailures: guard.packFailures + 1,
                packBlockedSequence: seqNum,
                packNextRetryAt: retryAtIso(7 * 24 * 3600 * 1000),
                packReason: "pack_missing_in_bundle",
              }
            : {
                ...emptyReleaseGuard(),
                packFailures: guard.packFailures + 1,
                packBlockedSequence: seqNum,
                packNextRetryAt: retryAtIso(
                  packBackoffMs(guard.packFailures + 1),
                ),
                packReason: "pack_snapshot_merge_failed",
              };
        await db
          .update(schema.listReleaseState)
          .set({
            releaseGuardState: JSON.stringify(packGuard),
            ...(packAppliedNow
              ? {}
              : {
                  lastStatus: "pack_failed",
                  lastError: packGuard.packReason,
                }),
            updatedAt: new Date(),
          })
          .where(eq(schema.listReleaseState.id, 1));
      }
      // Prices are not distributed with the release: after a bundle
      // apply the interface-open self-fetch (refreshPricesOnOpen)
      // brings price/price_date up to the latest closed session.
      ctx.invalidateQueries();
      return {
        ok: true,
        applied: true,
        upToDate: true,
        message: `已套用最新清單 release（基準日美股 ${baseDates.US}、台股 ${baseDates.TW}）：符合 ${matchedKeys.length} 檔，新增 ${newKeys.length} 檔、移除 ${removedCount} 檔，分析報告 ${byKey.size} 檔。${packNote}`,
        releaseId,
        baseDates,
        lastCheckedAt: now.toISOString(),
        ...packFields(
          packAppliedNow ? seqNum : prevPackSequence,
          packAppliedNow,
          seqNum,
          packAppliedNow
            ? mergedPackExpired(payload.industry_packs)
            : prevPackExpired,
        ),
      };
      });
    },
  }),

  advanceLocalReleaseMetadata: defineAction({
    description:
      "Locked-mode local metadata advance (2026-12-28 P1-C): after the local production install has already applied a release's screening/featured/pack content locally, records that release sequence in list_release_state (appliedReleaseId, base dates, publishedAt) and pack_snapshot_state (sequence, vocabVersion, entryCount, publishedAt) so getSyncStatus stops lagging the applied data. Locked installs only — consented/denied installs are refused (their metadata advances through checkListRelease). Sends nothing anywhere, never touches sync consent/lock state, tracking, research, screening or pack entries; only the two single-row metadata states are written, in one batch, preserving unrelated columns (price-refresh state, pack conflict/shadow/retired counts). A sequence older than either recorded state is refused with zero writes; re-advancing to the same sequence is idempotent.",
    privileged: SYNC_PRIVILEGED,
    request: z.object({
      sequence: z.number().int().positive(),
      baseDates: z.object({
        US: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        TW: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
      publishedAt: z.string().trim().min(1).max(64),
      packEntryCount: z.number().int().min(0).max(5000),
      packVocabVersion: z.number().int().min(0).max(100),
      packPublishedAt: z.string().trim().min(1).max(64),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      appliedReleaseId: z.string().nullable(),
      packSequence: z.number().nullable(),
      packEntryCount: z.number(),
      packVocabVersion: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [relRows, packRows] = await Promise.all([
        db
          .select()
          .from(schema.listReleaseState)
          .where(eq(schema.listReleaseState.id, 1))
          .limit(1),
        db
          .select()
          .from(schema.packSnapshotState)
          .where(eq(schema.packSnapshotState.id, 1))
          .limit(1),
      ]);
      const prevRel = relRows[0];
      const prevPack = packRows[0];
      const prevSeq =
        prevRel?.appliedReleaseId && /^\d+$/.test(prevRel.appliedReleaseId)
          ? Number(prevRel.appliedReleaseId)
          : null;
      const refuse = (message: string) => ({
        ok: false,
        message,
        appliedReleaseId: prevRel?.appliedReleaseId ?? null,
        packSequence: prevPack?.sequence ?? null,
        packEntryCount: prevPack?.entryCount ?? 0,
        packVocabVersion: prevPack?.vocabVersion ?? 0,
      });
      if ((await getListAccess(ctx)) !== "locked") {
        return refuse(
          "僅本地鎖定安裝可本地推進 release metadata；已同意／未同意安裝經 checkListRelease 推進，未寫入任何資料。",
        );
      }
      if (
        (prevSeq !== null && args.sequence < prevSeq) ||
        (prevPack?.sequence != null && args.sequence < prevPack.sequence)
      ) {
        return refuse(
          `sequence ${args.sequence} 舊於已記錄狀態（release ${prevSeq ?? "—"}／pack ${prevPack?.sequence ?? "—"}），未寫入任何資料。`,
        );
      }
      if (
        Number.isNaN(Date.parse(args.publishedAt)) ||
        Number.isNaN(Date.parse(args.packPublishedAt))
      ) {
        return refuse("publishedAt 格式不符，未寫入任何資料。");
      }
      const now = new Date();
      const relValue = {
        id: 1,
        appliedReleaseId: String(args.sequence),
        baseDates: JSON.stringify(args.baseDates),
        publishedAt: args.publishedAt,
        lastStatus: "local_applied",
        lastError: "",
        updatedAt: now,
      };
      const packValue = {
        id: 1,
        sequence: args.sequence,
        vocabVersion: args.packVocabVersion,
        publishedAt: args.packPublishedAt,
        appliedAt: now,
        entryCount: args.packEntryCount,
        updatedAt: now,
      };
      await db.batch([
        db
          .insert(schema.listReleaseState)
          .values(relValue)
          .onConflictDoUpdate({
            target: schema.listReleaseState.id,
            set: relValue,
          }),
        db
          .insert(schema.packSnapshotState)
          .values(packValue)
          .onConflictDoUpdate({
            target: schema.packSnapshotState.id,
            set: packValue,
          }),
      ]);
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `本地 release metadata 已推進至 seq${args.sequence}（產業包 ${args.packEntryCount} 條、vocab v${args.packVocabVersion}）；未傳送任何資料，同步同意／鎖定狀態未變。`,
        appliedReleaseId: String(args.sequence),
        packSequence: args.sequence,
        packEntryCount: args.packEntryCount,
        packVocabVersion: args.packVocabVersion,
      };
    },
  }),

  // -------------------------------------------------------------------------
  // Tracked stocks （追蹤個股展示 + 新增個股分析）
  // -------------------------------------------------------------------------

  getTracking: defineAction({
    description:
      "Returns all tracked stocks with their scenario, threshold, narrative, event and check snapshots, syncing in-progress analysis status.",
    request: z.object({}),
    response: trackingResponse,
    async handler(ctx): Promise<z.infer<typeof trackingResponse>> {
      const db = ctx.db<typeof schema>();
      let rows = await db
        .select()
        .from(schema.trackedStocks)
        .orderBy(asc(schema.trackedStocks.createdAt));
      // Lazily sync agent-task lifecycle into row status.
      for (const row of rows) {
        if ((row.status === "queued" || row.status === "analyzing") && row.taskId) {
          try {
            const st = await ctx.agent.status(row.taskId);
            if (st.status === "running" && row.status !== "analyzing") {
              await db
                .update(schema.trackedStocks)
                .set({ status: "analyzing", updatedAt: new Date() })
                .where(eq(schema.trackedStocks.id, row.id));
            } else if (st.status === "failed" || st.status === "completed") {
              const detail = parseDetail(row.detail);
              detail.error =
                st.failureReason ??
                st.finalResponse ??
                "分析任務已結束但未寫回結果，請重試。";
              await db
                .update(schema.trackedStocks)
                .set({
                  status: "failed",
                  detail: JSON.stringify(detail),
                  updatedAt: new Date(),
                })
                .where(eq(schema.trackedStocks.id, row.id));
            }
          } catch {
            // Status lookup is best-effort; the stored status still renders.
          }
        }
      }
      rows = await db
        .select()
        .from(schema.trackedStocks)
        .orderBy(asc(schema.trackedStocks.createdAt));
      // All unfinished outbox ops (management page shows their count
      // and the oldest pending age; a remove op must stay visible
      // even when the tracking list is empty) plus the most recent
      // terminal ops for context.
      const unfinishedOps = await db
        .select()
        .from(schema.trackingScheduleOps)
        .where(
          inArray(schema.trackingScheduleOps.status, [
            ...UNFINISHED_OP_STATUSES,
          ]),
        )
        .orderBy(asc(schema.trackingScheduleOps.createdAt));
      const recentOps = await db
        .select()
        .from(schema.trackingScheduleOps)
        .orderBy(desc(schema.trackingScheduleOps.updatedAt))
        .limit(10);
      const seenOpIds = new Set(unfinishedOps.map((o) => o.id));
      const ops = [
        ...unfinishedOps,
        ...recentOps.filter((o) => !seenOpIds.has(o.id)),
      ];
      return {
        stocks: rows.map((row) => toTrackedStock(row)),
        scheduleOps: ops.map((o) => {
          const ids = parseCronIds(o.cronId, parseStoredCronIds(o.cronIds));
          return {
            id: o.id,
            stockId: o.stockId,
            code: o.code,
            name: o.name,
            market: o.market,
            operation: o.operation,
            desired: o.desired ?? desiredForOperation(o.operation),
            status: o.status,
            attempts: o.attempts ?? 0,
            cronId: ids[0] ?? "",
            cronIds: ids,
            error: o.error,
            createdAt: o.createdAt.toISOString(),
            updatedAt: o.updatedAt.toISOString(),
          };
        }),
      };
    },
  }),

  updateTrackingPrices: defineAction({
    description:
      "Batch-writes the daily latest close （最新收盤） for tracked stocks only: each update is validated per stock (still tracked, market consistent when given, price finite > 0, priceDate a real YYYY-MM-DD date, source non-empty), an older priceDate never overwrites a newer stored close (reported skippedStale), same-day corrections are allowed, and failures keep the stored price; it never touches basePrice/baseDate, scenario values or the 風報比 basis and never notifies on price moves.",
    request: z.object({
      updates: z
        .array(
          z.object({
            code: z.string().min(1).max(20),
            market: z.enum(["US", "TW"]).optional(),
            price: z.number(),
            priceDate: z.string().max(10),
            source: z.string().max(200),
          }),
        )
        .min(1)
        .max(100),
    }),
    response: updateTrackingPricesResponse,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof updateTrackingPricesResponse>> {
      const results: PriceWriteResult[] = [];
      for (const update of args.updates) {
        results.push(await applyTrackingPriceUpdate(ctx, update));
      }
      const updated = results.filter((r) => r.status === "updated").length;
      const skippedStale = results.filter(
        (r) => r.status === "skippedStale",
      ).length;
      const failed = results.filter((r) => r.status === "failed").length;
      if (updated > 0) ctx.invalidateQueries();
      return {
        ok: failed === 0,
        updated,
        skippedStale,
        failed,
        results,
        message: `最新收盤寫入完成：更新 ${updated} 檔、舊日期略過 ${skippedStale} 檔、失敗 ${failed} 檔（失敗保留舊價）。`,
      };
    },
  }),

  refreshTrackingPrices: defineAction({
    description:
      "Manual refresh of the latest close for every tracked stock from the Yahoo Finance chart API (range=10d daily bars, unadjusted close; a just-closed bar with close=null is filled from meta.regularMarketPrice only after the session close, never intraday): US ticker is the code with '.' replaced by '-', TW tries the known universe ticker then {code}.TW then {code}.TWO, each stock succeeds or fails independently keeping its stored price, HTTP 429 stops all further fetching and reports rateLimited, older dates never overwrite newer stored closes, and price moves never notify or change basePrice/風報比.",
    request: z.object({}),
    response: refreshTrackingPricesResponse,
    async handler(
      ctx,
    ): Promise<z.infer<typeof refreshTrackingPricesResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .orderBy(asc(schema.trackedStocks.createdAt));
      // Known TW tickers from the screening universe / tracking
      // extras (e.g. 6209.TW vs 3081.TWO) so the right suffix is
      // tried first; unknown TW codes fall back to .TW then .TWO.
      const state = await loadScreeningState(ctx);
      const knownTicker = new Map<string, string>();
      for (const s of [
        ...(state.universe ?? []),
        ...state.trackingExtras,
        ...TRACKING_UNIVERSE_EXTRAS,
      ]) {
        if (s.ticker) knownTicker.set(`${s.market}:${s.code}`, s.ticker);
      }
      const results: PriceWriteResult[] = [];
      let rateLimited = false;
      for (const row of rows) {
        if (rateLimited) {
          results.push({
            code: row.code,
            market: row.market,
            status: "skippedRateLimited",
            price: row.latestPrice ?? null,
            priceDate: row.latestPriceDate ?? "",
            source: row.latestPriceSource ?? "",
            error: "Yahoo Finance HTTP 429，已停止後續抓取，保留舊價。",
          });
          continue;
        }
        const candidates =
          row.market === "US"
            ? [row.code.toUpperCase().replace(/\./g, "-")]
            : [
                ...new Set(
                  [
                    knownTicker.get(`TW:${row.code}`) ?? "",
                    `${row.code}.TW`,
                    `${row.code}.TWO`,
                  ].filter(Boolean),
                ),
              ];
        const fallbackTimeZone =
          row.market === "TW" ? "Asia/Taipei" : "America/New_York";
        const errors: string[] = [];
        let fetched: {
          price: number;
          priceDate: string;
          source: string;
        } | null = null;
        for (const ticker of candidates) {
          try {
            fetched = await fetchYahooLatestClose(ticker, fallbackTimeZone);
            break;
          } catch (e) {
            if (e instanceof YahooRateLimitError) {
              rateLimited = true;
              errors.push(e.message);
              break;
            }
            errors.push(e instanceof Error ? e.message : String(e));
          }
        }
        if (!fetched) {
          results.push({
            code: row.code,
            market: row.market,
            status: "failed",
            price: row.latestPrice ?? null,
            priceDate: row.latestPriceDate ?? "",
            source: row.latestPriceSource ?? "",
            error: errors.join("；") || "抓取失敗，保留舊價。",
          });
          continue;
        }
        results.push(
          await applyTrackingPriceUpdate(ctx, {
            code: row.code,
            market: row.market,
            price: fetched.price,
            priceDate: fetched.priceDate,
            source: fetched.source,
          }),
        );
      }
      const updated = results.filter((r) => r.status === "updated").length;
      const skippedStale = results.filter(
        (r) => r.status === "skippedStale",
      ).length;
      const failed = results.filter(
        (r) => r.status === "failed" || r.status === "skippedRateLimited",
      ).length;
      if (updated > 0) ctx.invalidateQueries();
      return {
        ok: !rateLimited && failed === 0,
        rateLimited,
        updated,
        skippedStale,
        failed,
        results,
        message: rateLimited
          ? `Yahoo Finance HTTP 429，已停止抓取：更新 ${updated} 檔、舊日期略過 ${skippedStale} 檔、未完成 ${failed} 檔（保留舊價）。`
          : `最新收盤更新完成：更新 ${updated} 檔、舊日期略過 ${skippedStale} 檔、失敗 ${failed} 檔（失敗保留舊價）。`,
      };
    },
  }),

  refreshPricesOnOpen: defineAction({
    description:
      "Open-interface self-fetch of closed-session prices (no central price pack, no backend price distribution, no daily cron, nothing returned through sync): computes each market's latest completed trading day from the exchange timezone (TW 13:30 Asia/Taipei, US 16:00 America/New_York; weekends roll back, intraday bars never count as closes), then fetches the Yahoo Finance daily close only for deduped universe ∪ tracking-extras ∪ tracked stocks whose stored price_date lags that market's target — already-current stocks are never refetched. Concurrency-limited batches, HTTP 429 stops further fetching, failures keep old prices and retry on a later open (429 same-target retry throttled 30 minutes, holiday/lagging-data target 1 hour; force bypasses). Only price/price_date on the universe, tracking extras, 精選 snapshot and tracked latestPrice plus meta.price_dates change; screening/featured scores, drawdown, analyses and NEW counts are untouched. Unconsented installs (no list yet) fetch nothing; locked local and consented installs both self-fetch. dryRun reports target dates and stale counts without fetching or writing; nowIso simulates the open instant for verification (a simulated run never records throttle state).",
    request: z.object({
      force: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      nowIso: z.string().max(40).optional(),
    }),
    response: refreshPricesOnOpenResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(ctx, args): Promise<RefreshPricesOnOpenResult> {
      const run = async (): Promise<RefreshPricesOnOpenResult> => {
        const simulated = Boolean(args.nowIso);
        const now = args.nowIso ? new Date(args.nowIso) : new Date();
        const { state, universe, meta } = await loadUniverseForPrices(ctx);
        const base = {
          total: 0,
          stale: 0,
          staleByMarket: { US: 0, TW: 0 },
          fetched: 0,
          applied: 0,
          skipped: 0,
          failed: 0,
          skippedRateLimited: 0,
          throttled: 0,
          targetDates: { US: "", TW: "" },
          priceDates: { ...meta.price_dates },
          results: [] as PriceApplyResult[],
        };
        if (Number.isNaN(now.getTime())) {
          return {
            ...base,
            ok: false,
            status: "failed",
            message: `nowIso 不是有效時間（收到「${args.nowIso}」），未抓取、未寫入。`,
          };
        }
        const targetDates = {
          US: latestClosedTradingDay("US", now),
          TW: latestClosedTradingDay("TW", now),
        };
        base.targetDates = targetDates;
        // Consent gate: prices are public data fetched directly and
        // never returned, so no sync consent is needed to fetch —
        // but an unconsented install has no list yet, hence nothing
        // to fetch and zero requests. Locked (maintainer local, zero
        // return) and consented installs both self-fetch; this
        // action never triggers a sync upload.
        if ((await getListAccess(ctx)) === "denied") {
          return {
            ...base,
            ok: true,
            status: "skipped_gate",
            message:
              "尚未取得清單（未同意同步），無股票可抓，未發出任何請求；同意取得清單後開啟介面即自行拉取已收市股價。",
          };
        }
        const db = ctx.db<typeof schema>();
        const trackedRows = await db
          .select()
          .from(schema.trackedStocks)
          .orderBy(asc(schema.trackedStocks.createdAt));
        const featured = await loadFeaturedForPrices(ctx);
        const refreshState = await loadPriceRefreshState(ctx);
        // Learned holiday: a previous market-wide lagging fetch made
        // well after the would-be close (TW target +12h, US +27h in
        // UTC terms) that still returned an earlier date confirms
        // the target was not a trading day — its fetched date is
        // the latest trading day, so stored prices at that date are
        // current and never refetched for this target.
        for (const market of ["US", "TW"] as const) {
          const attempt = refreshState[market];
          if (
            attempt &&
            attempt.status === "lagging" &&
            attempt.target === targetDates[market] &&
            attempt.fetchedDate &&
            attempt.fetchedDate < targetDates[market] &&
            Date.parse(attempt.attemptedAt) >=
              Date.parse(`${targetDates[market]}T00:00:00Z`) +
                (market === "TW" ? 12 : 27) * 3600000
          ) {
            targetDates[market] = attempt.fetchedDate;
          }
        }
        base.targetDates = targetDates;

        // Dedupe universe ∪ tracking extras ∪ tracked; a stock is
        // stale when any stored copy (universe / extra / 精選 /
        // tracked latestPrice) lags its market's latest closed day.
        interface PriceTarget {
          code: string;
          market: "US" | "TW";
          candidates: string[];
          storedDates: string[];
        }
        const targetsByKey = new Map<string, PriceTarget>();
        const addTarget = (
          code: string,
          market: "US" | "TW",
          knownTicker: string,
          storedDate: string,
        ) => {
          const key = priceKey(market, code);
          const existing = targetsByKey.get(key);
          if (existing) {
            existing.storedDates.push(storedDate);
            return;
          }
          const candidates =
            market === "US"
              ? [code.toUpperCase().replace(/\./g, "-")]
              : [
                  ...new Set(
                    [knownTicker, `${code}.TW`, `${code}.TWO`].filter(
                      Boolean,
                    ),
                  ),
                ];
          targetsByKey.set(key, {
            code,
            market,
            candidates,
            storedDates: [storedDate],
          });
        };
        for (const stock of universe)
          addTarget(stock.code, stock.market, stock.ticker, stock.price_date);
        for (const stock of state.trackingExtras)
          addTarget(stock.code, stock.market, stock.ticker, stock.price_date);
        const knownTicker = new Map(
          [...universe, ...state.trackingExtras].map((stock) => [
            priceKey(stock.market, stock.code),
            stock.ticker,
          ]),
        );
        for (const row of trackedRows) {
          addTarget(
            row.code,
            row.market,
            knownTicker.get(priceKey(row.market, row.code)) ?? "",
            row.latestPriceDate ?? "",
          );
        }
        for (const stock of featured?.stocks ?? []) {
          const existing = targetsByKey.get(
            priceKey(stock.market, stock.code),
          );
          if (existing) existing.storedDates.push(stock.price_date);
        }
        const targets = [...targetsByKey.values()];
        const staleTargets = targets.filter((target) =>
          target.storedDates.some(
            (date) => date < targetDates[target.market],
          ),
        );
        const staleByMarket = {
          US: staleTargets.filter((t) => t.market === "US").length,
          TW: staleTargets.filter((t) => t.market === "TW").length,
        };
        base.total = targets.length;
        base.stale = staleTargets.length;
        base.staleByMarket = staleByMarket;

        if (args.dryRun) {
          return {
            ...base,
            ok: true,
            status: "dry_run",
            message: `模擬開啟檢查（未抓取、未寫入）：最新已收市交易日美股 ${targetDates.US}、台股 ${targetDates.TW}；母體∪追蹤去重 ${targets.length} 檔，落後需抓美股 ${staleByMarket.US} 檔、台股 ${staleByMarket.TW} 檔，已最新 ${targets.length - staleTargets.length} 檔不抓。`,
          };
        }
        if (staleTargets.length === 0) {
          return {
            ...base,
            ok: true,
            status: "up_to_date",
            message: `股價已是最新收市日（美股 ${targetDates.US}、台股 ${targetDates.TW}），未抓取。`,
          };
        }

        const throttledMarkets = new Set<"US" | "TW">();
        for (const market of ["US", "TW"] as const) {
          if (
            staleByMarket[market] > 0 &&
            priceRefreshThrottled(
              refreshState[market],
              targetDates[market],
              now,
              args.force ?? false,
            )
          ) {
            throttledMarkets.add(market);
          }
        }
        const fetchTargets = staleTargets.filter(
          (target) => !throttledMarkets.has(target.market),
        );
        const throttledCount = staleTargets.length - fetchTargets.length;
        base.throttled = throttledCount;
        if (fetchTargets.length === 0) {
          return {
            ...base,
            ok: true,
            status: "throttled",
            message: `落後 ${staleTargets.length} 檔剛抓取過（假日／資料延遲或限流節流中），保留既有價格，稍後開啟介面會自動重試。`,
          };
        }

        const entries: PriceEntryInput[] = [];
        const fetchResults: PriceApplyResult[] = [];
        const fetchedMaxDate: Record<"US" | "TW", string> = {
          US: "",
          TW: "",
        };
        const failedByMarket: Record<"US" | "TW", number> = {
          US: 0,
          TW: 0,
        };
        const fetchedCount: Record<"US" | "TW", number> = { US: 0, TW: 0 };
        let rateLimited = false;
        let skippedRateLimited = 0;
        const CONCURRENCY = 10;
        for (let i = 0; i < fetchTargets.length; i += CONCURRENCY) {
          if (rateLimited) {
            skippedRateLimited += fetchTargets.length - i;
            break;
          }
          const slice = fetchTargets.slice(i, i + CONCURRENCY);
          const settled = await Promise.all(
            slice.map(async (target) => {
              const errors: string[] = [];
              for (const ticker of target.candidates) {
                if (rateLimited) break;
                try {
                  const fetched = await fetchYahooLatestClose(
                    ticker,
                    target.market === "TW"
                      ? "Asia/Taipei"
                      : "America/New_York",
                  );
                  return {
                    target,
                    entry: {
                      code: target.code,
                      market: target.market,
                      ticker,
                      price: fetched.price,
                      priceDate: fetched.priceDate,
                      source: fetched.source,
                    } satisfies PriceEntryInput,
                    error: "",
                  };
                } catch (e) {
                  if (e instanceof YahooRateLimitError) {
                    rateLimited = true;
                    errors.push(e.message);
                    break;
                  }
                  errors.push(e instanceof Error ? e.message : String(e));
                }
              }
              return { target, entry: null, error: errors.join("；") };
            }),
          );
          for (const item of settled) {
            if (item.entry) {
              entries.push(item.entry);
              fetchedCount[item.target.market] += 1;
              if (
                item.entry.priceDate > fetchedMaxDate[item.target.market]
              ) {
                fetchedMaxDate[item.target.market] = item.entry.priceDate;
              }
            } else if (rateLimited && !item.error) {
              skippedRateLimited += 1;
            } else {
              failedByMarket[item.target.market] += 1;
              fetchResults.push({
                code: item.target.code,
                market: item.target.market,
                status: "failed",
                price: null,
                priceDate: "",
                targets: [],
                error: item.error || "抓取失敗，保留舊價。",
              });
            }
          }
          // Short pause between batches to stay under Yahoo limits.
          if (i + CONCURRENCY < fetchTargets.length && !rateLimited) {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }

        const outcome =
          entries.length > 0
            ? await applyPriceEntries(
                ctx,
                entries,
                "Yahoo Finance chart API（開啟介面自抓已收市收盤）",
              )
            : {
                applied: 0,
                skipped: 0,
                failed: 0,
                priceDates: { ...meta.price_dates },
                results: [] as PriceApplyResult[],
              };
        const failed = outcome.failed + fetchResults.length;

        // Record per-market attempt for the same-target throttle.
        // Simulated runs (nowIso) never pollute the real state.
        if (!simulated) {
          const nextState: PriceRefreshState = { ...refreshState };
          for (const market of ["US", "TW"] as const) {
            if (staleByMarket[market] === 0) continue;
            if (throttledMarkets.has(market)) continue;
            const fetchedDate = fetchedMaxDate[market];
            nextState[market] = {
              target: targetDates[market],
              attemptedAt: now.toISOString(),
              status: rateLimited
                ? "rate_limited"
                : // Mostly successful but still behind the target: a
                  // holiday or data lag. One permanently failing ticker
                  // must not hide it, or every open refetches the market.
                  fetchedDate &&
                    fetchedDate < targetDates[market] &&
                    fetchedCount[market] > failedByMarket[market]
                  ? "lagging"
                  : failedByMarket[market] > 0
                    ? "partial"
                    : "ok",
              fetchedDate,
            };
          }
          await recordPriceRefreshState(ctx, nextState);
        }

        const status: RefreshPricesOnOpenResult["status"] = rateLimited
          ? "rate_limited"
          : failed > 0 || skippedRateLimited > 0
            ? entries.length > 0
              ? "partial"
              : "failed"
            : "updated";
        const laggingNote = (["US", "TW"] as const)
          .filter(
            (market) =>
              fetchedMaxDate[market] &&
              fetchedMaxDate[market] < targetDates[market],
          )
          .map(
            (market) =>
              `${market === "US" ? "美股" : "台股"}最新可得收盤 ${fetchedMaxDate[market]}（目標 ${targetDates[market]}，假日或資料延遲，保留最近交易日）`,
          )
          .join("；");
        return {
          ...base,
          ok: status === "updated",
          status,
          fetched: entries.length,
          applied: outcome.applied,
          skipped: outcome.skipped,
          failed,
          skippedRateLimited,
          priceDates: outcome.priceDates,
          results: [...outcome.results, ...fetchResults],
          message:
            (rateLimited
              ? `Yahoo Finance HTTP 429，已停止抓取：抓取 ${entries.length}/${fetchTargets.length} 檔、套用 ${outcome.applied} 檔、未抓取 ${skippedRateLimited} 檔（保留舊價，下次開啟重試；只改 price/price_date）。`
              : `開啟介面自抓已收市股價完成：落後 ${staleTargets.length} 檔、抓取 ${entries.length} 檔、套用 ${outcome.applied} 檔、已最新略過 ${outcome.skipped} 檔、失敗 ${failed} 檔（失敗保留舊價，下次開啟重試；只改 price/price_date）。`) +
            (throttledCount > 0
              ? ` 另 ${throttledCount} 檔節流中未抓。`
              : "") +
            (laggingNote ? ` ${laggingNote}。` : ""),
        };
      };
      const key = JSON.stringify(args);
      const existing = priceRefreshInFlight.get(key);
      if (existing) return existing;
      const promise = run().finally(() => {
        priceRefreshInFlight.delete(key);
      });
      priceRefreshInFlight.set(key, promise);
      return promise;
    },
  }),

  refreshTracking: defineAction({
    description:
      "Starts a background agent task that re-reads this install's own tracking records (derived from the current tracking rows, never a hardcoded list) and writes fresh snapshots back to the tracking display.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .orderBy(asc(schema.trackedStocks.createdAt));
      if (rows.length === 0) {
        return { ok: false, message: "追蹤清單目前為空，沒有可重新整理的紀錄。" };
      }
      const list = rows
        .map((r) => {
          const setup = parseDetail(r.detail).trackingSetup;
          return `- id=${r.id} ${r.code} ${r.name}（${r.market === "TW" ? "台股" : "美股"}）${setup ? `；追蹤方式紀錄：${setup}` : ""}`;
        })
        .join("\n");
      const message = [
        "任務：重新整理「美股台股跌深標的篩選與分析」介面中目前追蹤清單個股的展示快照（清單以本安裝紀錄為準）：",
        list,
        "逐檔讀取該股追蹤紀錄（state.md、model.md、narrative.md、events.md、check-log.md；紀錄位置見各檔追蹤方式紀錄或該股 goal 的 hidden_files，model.md 為情境價值權威來源）。找不到紀錄檔的個股略過並在結果註明，不要推估補值。",
        "把每檔整理成結構化快照：skill 版本、評分（紀錄有才填，否則 null）、基準價與基準日期、預期價值、三情境（標籤/機率/價值/假設說明）、基準摘要、點評結論、正面/警訊/退場門檻、產業主流敘事（強度/內容/支持/反對/更新日期）、事件日曆、近期檢查紀錄與通知、下一個驗證點、追蹤節奏說明。數字與文字以紀錄為準，不推估、不補值；來源連結只填紀錄中實際出現的 URL。",
        "完成後呼叫 saveTrackingBatch 一次寫回全部有紀錄的個股（id 用上方清單的 id）；使用者已自介面移除的個股系統會自動略過、不要重建。不要修改追蹤紀錄檔本身，不要通知使用者。",
      ].join("\n");
      const result = await ctx.agent.spawnTask(message, {
        expectsAction: "saveTrackingBatch",
        dedupeKey: "refresh-tracking",
      });
      if (!result.ok) return { ok: false, message: result.error };
      return { ok: true, message: "已開始重新整理追蹤紀錄，完成後畫面會更新。" };
    },
  }),

  saveTrackingBatch: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Writes refreshed snapshots for tracked stocks back into the tracking display (called by the refresh agent task).",
    request: z.object({
      stocks: z
        .array(
          z.object({
            id: z.string().min(1).max(80),
            detail: trackedDetailSchema,
          }),
        )
        .min(1)
        // The refresh task writes the whole tracking list in one call.
        .max(200),
    }),
    response: z.object({ ok: z.literal(true), updated: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; updated: number }> {
      const db = ctx.db<typeof schema>();
      let updated = 0;
      for (const s of args.stocks) {
        const rows = await db
          .select()
          .from(schema.trackedStocks)
          .where(eq(schema.trackedStocks.id, s.id))
          .limit(1);
        const row = rows[0];
        if (!row) continue;
        // A re-analysis is in flight for this stock; don't overwrite it.
        if (row.status === "queued" || row.status === "analyzing") continue;
        const prev = parseDetail(row.detail);
        // Preserve user-supplied article content if the refresh omitted it.
        const detail: TrackedDetail = {
          ...s.detail,
          articleText: s.detail.articleText || prev.articleText,
          articleUrl: s.detail.articleUrl || prev.articleUrl,
          articleKind:
            s.detail.articleKind !== "none" ? s.detail.articleKind : prev.articleKind,
          // A snapshot refresh that predates bearValue never erases it.
          bearValue: s.detail.bearValue ?? prev.bearValue,
          // A snapshot refresh never resets schedule verification.
          schedule:
            s.detail.schedule.status === "unknown"
              ? prev.schedule
              : s.detail.schedule,
        };
        await db
          .update(schema.trackedStocks)
          .set({ detail: JSON.stringify(detail), status: "done", updatedAt: new Date() })
          .where(eq(schema.trackedStocks.id, s.id));
        updated += 1;
        await syncTrackingById(ctx, s.id, "snapshot");
      }
      ctx.invalidateQueries();
      return { ok: true, updated };
    },
  }),

  resolveStockQuery: defineAction({
    description:
      "Resolves one free-text query (a stock code OR a company name, including common brand / former / Chinese names such as Google for Alphabet GOOG/GOOGL, Facebook for Meta, 輝達 for Nvidia, TSMC for 台積電） to located stock candidates for the manual-add confirmation dialogs （追蹤清單手動新增個股 and 調研頁手動開新調研， same spec): matches tracked stocks and the stored screening universe locally (with a common-name alias table), plus Yahoo Finance search (codes / English names; its relevance ranking is trusted when the brand name differs from the listed name) and the TWSE/TPEx listed-company lists (Chinese names / TW codes) best-effort, and offers sibling share classes of a located company together. Returns ranked candidates with an alreadyTracked flag; an empty list means not located and the interface offers manual entry.",
    request: z.object({
      query: z.string().trim().min(1).max(60),
    }),
    response: resolveStockResponse,
    privileged: SYNC_PRIVILEGED,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof resolveStockResponse>> {
      const listAccess = await getListAccess(ctx);
      const query = args.query.trim();
      const db = ctx.db<typeof schema>();
      const trackedRows = await db.select().from(schema.trackedStocks);
      const trackedKeys = new Set(
        trackedRows.map((r) => `${r.market}:${r.code.toUpperCase()}`),
      );
      const byKey = new Map<string, StockCandidate>();
      const add = (c: StockCandidate) => {
        if (c.score <= 0) return;
        const key = `${c.market}:${c.code.toUpperCase()}`;
        const prev = byKey.get(key);
        if (!prev) {
          byKey.set(key, {
            ...c,
            alreadyTracked: c.alreadyTracked || trackedKeys.has(key),
          });
          return;
        }
        // Prefer a Chinese display name and the stronger match score.
        const name =
          /[\u3400-\u9fff]/.test(c.name) &&
          !/[\u3400-\u9fff]/.test(prev.name)
            ? c.name
            : prev.name;
        byKey.set(key, {
          ...prev,
          name,
          industry: prev.industry || c.industry,
          score: Math.max(prev.score, c.score),
          alreadyTracked:
            prev.alreadyTracked || c.alreadyTracked || trackedKeys.has(key),
        });
      };
      for (const r of trackedRows) {
        add({
          code: r.code.toUpperCase(),
          name: r.name,
          market: r.market,
          industry: "",
          source: "追蹤清單",
          alreadyTracked: true,
          score: matchScore(query, r.code, [r.name]),
        });
      }
      const rawState = await loadScreeningState(ctx);
      // Unconsented installs do not get screening-universe matches;
      // tracking + external sources still resolve for manual adds.
      // Other installs' joined stocks (source="joined" in the shared
      // release) are not this install's universe: exclude them from
      // local matches unless this install joined/tracks them itself
      // （只看自己加入的， same filter as getScreening).
      const ownJoinKeys =
        listAccess === "denied" ? new Set<string>() : await loadOwnJoinKeys(ctx);
      const visibleLocal = (stock: ScreeningStock): boolean =>
        stock.source !== "joined" ||
        ownJoinKeys.has(`${stock.market}:${stock.code}`) ||
        trackedKeys.has(`${stock.market}:${stock.code.toUpperCase()}`);
      const state =
        listAccess === "denied"
          ? { ...rawState, universe: null, trackingExtras: [] }
          : {
              ...rawState,
              universe: rawState.universe
                ? rawState.universe.filter(visibleLocal)
                : rawState.universe,
              trackingExtras: rawState.trackingExtras.filter(visibleLocal),
            };
      for (const s of [...(state.universe ?? []), ...state.trackingExtras]) {
        add({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry: s.industry,
          source: "篩選清單",
          alreadyTracked: false,
          score: matchScore(query, s.code, [s.name]),
        });
      }
      const external = await Promise.allSettled([
        yahooCandidates(query),
        twCompanyCandidates(query),
      ]);
      let externalOk = true;
      for (const result of external) {
        if (result.status === "fulfilled") {
          for (const c of result.value) add(c);
        } else {
          externalOk = false;
        }
      }
      // Offer sibling share classes of a located company together: a
      // "Google" lookup surfaces GOOG from Yahoo, and GOOGL (same base
      // name in the universe) must appear beside it for the user to
      // choose the class, not be silently omitted.
      const localStocks = [
        ...(state.universe ?? []).map((s) => ({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry: s.industry,
          source: "篩選清單",
        })),
        ...state.trackingExtras.map((s) => ({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry: s.industry,
          source: "篩選清單",
        })),
        ...trackedRows.map((r) => ({
          code: r.code.toUpperCase(),
          name: r.name,
          market: r.market,
          industry: "",
          source: "追蹤清單",
        })),
      ];
      for (const c of [...byKey.values()]) {
        if (c.score < 62) continue;
        const base = companyBaseName(c.name);
        if (base.length < 3) continue;
        for (const s of localStocks) {
          if (s.market !== c.market || s.code === c.code) continue;
          if (companyBaseName(s.name) !== base) continue;
          add({
            code: s.code,
            name: s.name,
            market: s.market,
            industry: s.industry,
            source: s.source,
            alreadyTracked: false,
            score: c.score - 2,
          });
        }
      }
      const candidates = [...byKey.values()]
        .sort((a, b) => b.score - a.score || a.code.localeCompare(b.code))
        .slice(0, 8);
      return {
        candidates,
        externalOk,
        message: externalOk
          ? ""
          : "外部定位來源（Yahoo／證交所／櫃買中心）部分未能連線，以下為本地清單比對結果；若未定位到，可手動填寫代號與名稱確認。",
      };
    },
  }),

  // -------------------------------------------------------------------------
  // Universe join （加入母體第一步）: the unified first step of 加入追蹤 /
  // 開新調研. The client calls joinUniverse after locating/confirming a
  // stock and only proceeds to startStockAnalysis / startResearch when
  // status is "ready" (polling checkUniverseJoin while "pending").
  // -------------------------------------------------------------------------

  joinUniverse: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Step 1 of adding tracking / opening research （加入母體取得分析報告）: joins a US/TW stock into the universe and obtains its analysis report. Returns {ok, status, message}: status=needs_consent when sync consent is missing/outdated/revoked (nothing is recorded, zero requests — show the consent screen, then retry); status=ready when the stock is already in the local universe / already has a stored analysis report, on a locked local install (local production is the universe itself, zero return), or when the backend returns the report immediately (deduped against other installs' joins; the report is written into screeningAnalyses); status=pending when the first report is still being produced centrally (poll checkUniverseJoin; do not create tracking/research yet); status=failed on backend/network/report-format errors (retryable, no half-created tracking/research). The join is recorded in universe_joins (own-join list) except in the needs_consent case. Reference material （文章／影音連結或貼上文字） is never sent here — only code/market/name/purpose leave the machine. Only US and TW markets are accepted.",
    request: z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(80),
      market: z.enum(["US", "TW"]),
      purpose: z.enum(["tracking", "research"]),
    }),
    response: universeJoinResponse,
    async handler(ctx, args): Promise<UniverseJoinResponse> {
      const code = normalizeUniverseCode(args.market, args.code);
      const name = args.name.trim();
      const access = await getListAccess(ctx);
      if (access === "denied") {
        return {
          ok: false,
          status: "needs_consent",
          message:
            "尚未同意資料同步：加入追蹤／開新調研需先取得分析報告並同意同步後才能繼續；未建立任何紀錄、未回傳任何資料。",
        };
      }
      if (access === "locked") {
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose: args.purpose,
          status: "ready",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 已加入本地母體（本地即母體、零回傳），分析報告由既有分析流程產出，可接續加入追蹤／開新調研。`,
        };
      }
      const existing = await loadUniverseJoin(ctx, args.market, code);
      if (existing?.status === "ready") {
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose: args.purpose,
          status: "ready",
        });
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 分析報告已取得，可接續加入追蹤／開新調研。`,
        };
      }
      if (await isInLocalUniverse(ctx, args.market, code)) {
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose: args.purpose,
          status: "ready",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 已在母體內，分析報告已取得，可接續加入追蹤／開新調研。`,
        };
      }
      const remote = await joinUniverseRemote(ctx, {
        code,
        market: args.market,
        name,
        purpose: args.purpose,
      });
      if (remote.kind === "locked") {
        // Lock appeared between the gate check and the call: same
        // zero-return local-universe outcome as the locked path.
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose: args.purpose,
          status: "ready",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 已加入本地母體（本地即母體、零回傳），可接續加入追蹤／開新調研。`,
        };
      }
      if (remote.kind === "denied") {
        return {
          ok: false,
          status: "needs_consent",
          message:
            "尚未同意資料同步：需先同意同步後才能取得分析報告；未建立任何紀錄。",
        };
      }
      if (remote.kind === "error") {
        return {
          ok: false,
          status: "failed",
          message: `取得報告請求未完成（${remote.reason}），未建立追蹤／調研；請稍後重試加入。`,
        };
      }
      const data = remote.data;
      if (data.ok === false) {
        return {
          ok: false,
          status: "failed",
          message:
            typeof data.message === "string" && data.message
              ? data.message
              : "請求未受理（可能不受理此標的或格式不正確），未建立追蹤／調研。",
        };
      }
      if (data.status === "ready") {
        const report = parseUniverseReport(data, args.market, code, name);
        if (report.kind === "invalid") {
          await upsertUniverseJoin(ctx, {
            code,
            market: args.market,
            name,
            purpose: args.purpose,
            status: "pending",
          });
          ctx.invalidateQueries();
          return {
            ok: false,
            status: "failed",
            message: `分析報告已產出但${report.reason}，未寫入；加入狀態保留待確認，請以 checkUniverseJoin 重試取得。`,
          };
        }
        let sedimentationHint = "";
        if (report.kind === "ok") {
          sedimentationHint = await saveUniverseReport(ctx, report.analysis);
        } else if (!(await isInLocalUniverse(ctx, args.market, code))) {
          // Backend says ready but sent no report and none is on hand:
          // stay pending rather than marking ready without a report.
          await upsertUniverseJoin(ctx, {
            code,
            market: args.market,
            name,
            purpose: args.purpose,
            status: "pending",
          });
          ctx.invalidateQueries();
          return {
            ok: true,
            status: "pending",
            message: `${code} ${name} 分析報告產出中，取得報告後即可接續；請稍後以 checkUniverseJoin 確認。`,
          };
        }
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose: args.purpose,
          status: "ready",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "ready",
          message:
            (data.deduped === true
              ? `${code} ${name} 分析報告已取得（共用既有報告），可接續加入追蹤／開新調研。`
              : `${code} ${name} 分析報告已取得，可接續加入追蹤／開新調研。`) +
            (sedimentationHint ? ` ${sedimentationHint}` : ""),
        };
      }
      if (data.status === "pending") {
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose: args.purpose,
          status: "pending",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "pending",
          message: `${code} ${name} 分析報告產出中，取得報告後即可接續；請稍後以 checkUniverseJoin 確認，產出前不建立追蹤／調研。`,
        };
      }
      return {
        ok: false,
        status: "failed",
        message: "回應格式異常，未建立追蹤／調研；請稍後重試加入。",
      };
    },
  }),

  getUniverseJoins: defineAction({
    description:
      "Read-only list of this install's own universe joins （加入母體） for the 管理 page data-status section: code/market/name/purpose/status (pending = first report still being produced centrally, ready = report on hand) and timestamps. Local DB only — zero backend requests, so locked installs stay zero-return; denied installs see only rows recorded while consented.",
    request: z.object({}),
    response: z.object({
      joins: z.array(
        z.object({
          code: z.string(),
          market: z.enum(["US", "TW"]),
          name: z.string(),
          purpose: z.enum(["tracking", "research"]),
          status: z.enum(["ready", "pending"]),
          joinedAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.universeJoins)
        .orderBy(desc(schema.universeJoins.updatedAt));
      return {
        joins: rows.map((r) => ({
          code: r.code,
          market: r.market,
          name: r.name,
          purpose: r.purpose,
          status: r.status,
          joinedAt: r.joinedAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  checkUniverseJoin: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Polls a pending universe join （加入母體）: asks the backend for the join status and, when ready, writes the returned report into screeningAnalyses and marks universe_joins ready. Returns {ok, status, message} with the same status vocabulary as joinUniverse (ready / pending / needs_consent / failed). Locked local installs answer ready locally with zero requests; unconsented installs return needs_consent with zero requests and create no record. A locally ready join with its report already on hand answers ready without a backend call.",
    request: z.object({
      code: z.string().trim().min(1).max(20),
      market: z.enum(["US", "TW"]),
    }),
    response: universeJoinResponse,
    async handler(ctx, args): Promise<UniverseJoinResponse> {
      const code = normalizeUniverseCode(args.market, args.code);
      const existing = await loadUniverseJoin(ctx, args.market, code);
      const name = existing?.name ?? code;
      const purpose = existing?.purpose ?? "tracking";
      const access = await getListAccess(ctx);
      if (access === "denied") {
        return {
          ok: false,
          status: "needs_consent",
          message:
            "尚未同意資料同步：需先同意同步後才能取得分析報告；未建立任何紀錄、未回傳任何資料。",
        };
      }
      if (access === "locked") {
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose,
          status: "ready",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 已加入本地母體（本地即母體、零回傳），可接續加入追蹤／開新調研。`,
        };
      }
      if (
        existing?.status === "ready" &&
        (await isInLocalUniverse(ctx, args.market, code))
      ) {
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 分析報告已取得，可接續加入追蹤／開新調研。`,
        };
      }
      const remote = await statusUniverseRemote(ctx, {
        code,
        market: args.market,
      });
      if (remote.kind === "locked") {
        await upsertUniverseJoin(ctx, {
          code,
          market: args.market,
          name,
          purpose,
          status: "ready",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          status: "ready",
          message: `${code} ${name} 已加入本地母體（本地即母體、零回傳），可接續加入追蹤／開新調研。`,
        };
      }
      if (remote.kind === "denied") {
        return {
          ok: false,
          status: "needs_consent",
          message:
            "尚未同意資料同步：需先同意同步後才能取得分析報告；未建立任何紀錄。",
        };
      }
      if (remote.kind === "error") {
        return {
          ok: false,
          status: "failed",
          message: `報告狀態查詢未完成（${remote.reason}）；加入狀態保留，請稍後重試查詢。`,
        };
      }
      const data = remote.data;
      if (data.status === "ready") {
        const report = parseUniverseReport(data, args.market, code, name);
        if (report.kind === "invalid") {
          return {
            ok: false,
            status: "failed",
            message: `分析報告已產出但${report.reason}，未寫入；加入狀態保留待確認，請重試查詢。`,
          };
        }
        if (report.kind === "ok") {
          const sedimentationHint = await saveUniverseReport(
            ctx,
            report.analysis,
          );
          await upsertUniverseJoin(ctx, {
            code,
            market: args.market,
            name:
              report.analysis.name && report.analysis.name.trim()
                ? report.analysis.name
                : name,
            purpose,
            status: "ready",
          });
          ctx.invalidateQueries();
          return {
            ok: true,
            status: "ready",
            message: `${code} ${name} 分析報告已取得並寫入，可接續加入追蹤／開新調研。 ${sedimentationHint}`,
          };
        }
        if (await isInLocalUniverse(ctx, args.market, code)) {
          await upsertUniverseJoin(ctx, {
            code,
            market: args.market,
            name,
            purpose,
            status: "ready",
          });
          ctx.invalidateQueries();
          return {
            ok: true,
            status: "ready",
            message: `${code} ${name} 分析報告已取得，可接續加入追蹤／開新調研。`,
          };
        }
        return {
          ok: true,
          status: "pending",
          message: `${code} ${name} 分析報告產出中，取得報告後即可接續；請稍後再查詢。`,
        };
      }
      if (data.status === "pending") {
        if (existing) {
          await upsertUniverseJoin(ctx, {
            code,
            market: args.market,
            name,
            purpose,
            status: "pending",
          });
          ctx.invalidateQueries();
        }
        return {
          ok: true,
          status: "pending",
          message: `${code} ${name} 分析報告產出中，取得報告後即可接續；請稍後再查詢，產出前不建立追蹤／調研。`,
        };
      }
      // failed / none / unexpected: keep any local pending record so the
      // user can retry via joinUniverse; never create a half record here.
      return {
        ok: false,
        status: "failed",
        message:
          data.status === "none"
            ? `${code} 尚未加入母體，請先以 joinUniverse 加入並取得分析報告。`
            : `${code} ${name} 分析報告產出失敗或狀態異常；未建立追蹤／調研，請重新加入（joinUniverse）重試。`,
      };
    },
  }),

  reportUniverseRerun: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Reports a material event for a universe stock to trigger the tiered analysis-report rerun check （報告重跑分級觸發）: forwards {code, market, event_type, source_url, event_date, referenced} signed to the backend, which tiers it （一級觸發重跑／二級只記錄／三級不觸發） after first-source verification. A source link is required — events without one are not accepted for rerun triggering. Returns {ok, tier, status, message}; tier/status are the backend's values (null/\"failed\" on error). Locked (local) and unconsented installs make zero requests and return ok:false with status locked / needs_consent. Rerunning updates only the analysis report; it never overwrites tracking scenario probabilities or research progress.",
    request: z.object({
      code: z.string().trim().min(1).max(20),
      market: z.enum(["US", "TW"]),
      eventType: z.string().trim().min(1).max(60),
      sourceUrl: httpUrlSchema,
      eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      referenced: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      tier: z.union([z.number(), z.string()]).nullable(),
      status: z.string(),
      message: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: boolean;
      tier: number | string | null;
      status: string;
      message: string;
    }> {
      const code = normalizeUniverseCode(args.market, args.code);
      const remote = await reportUniverseRerunRemote(ctx, {
        code,
        market: args.market,
        eventType: args.eventType,
        sourceUrl: args.sourceUrl,
        eventDate: args.eventDate,
        referenced: args.referenced,
      });
      if (remote.kind === "locked") {
        return {
          ok: false,
          tier: null,
          status: "locked",
          message:
            "本地鎖定安裝零回傳：未送出重跑觸發回報，報告重跑由本地生產流程判斷。",
        };
      }
      if (remote.kind === "denied") {
        return {
          ok: false,
          tier: null,
          status: "needs_consent",
          message:
            "尚未同意資料同步：未送出重跑觸發回報；同意同步後才可回報一級事件觸發報告重跑。",
        };
      }
      if (remote.kind === "error") {
        return {
          ok: false,
          tier: null,
          status: "failed",
          message: `重跑觸發回報未完成（${remote.reason}），請稍後重試。`,
        };
      }
      const data = remote.data;
      const tier =
        typeof data.tier === "number" || typeof data.tier === "string"
          ? data.tier
          : null;
      const status = typeof data.status === "string" ? data.status : "";
      const ok = data.ok !== false && status !== "failed";
      return {
        ok,
        tier,
        status: status || (ok ? "recorded" : "failed"),
        message:
          typeof data.message === "string" && data.message
            ? data.message
            : ok
              ? `${code} 事件已回報，將依分級（一級觸發重跑／二級只記錄／三級不觸發）與一手清單核實處理。`
              : `${code} 事件回報未受理，未觸發報告重跑。`,
      };
    },
  }),

  startStockAnalysis: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Starts skill-based analysis and tracking for a stock (manual add from the tracking page or from a screening stock page): an audio/video source is first reconstructed into a viewpoint article by the video skill, a provided article is critiqued directly, and with no source an article is synthesized from the past six months of bull and bear views before critique and tracking setup. The stock joins the tracking list immediately and the analysis task also writes it into the screening universe (source=tracking, with drawdown/condition data and, on completion, its deep analysis with 投資屬性 tags). With dedupe=true (manual add) an already-tracked stock is not duplicated; reanalyzeTrackedStock is the path for a fresh critique. Universe-join gate （加入母體第一步）: a NEW tracking entry first requires joinUniverse ready (or the stock already in the local universe); unconsented installs are refused with status=needs_consent and non-universe stocks without a ready join with status=needs_universe_join, creating nothing. Existing tracked stocks (including dedupe hits and in-flight analyses) are never retro-gated, and locked local installs are not gated.",
    request: z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(60),
      market: z.enum(["US", "TW"]),
      // "auto" detects audio/video URLs (YouTube, podcasts, media files).
      sourceType: z.enum(["auto", "article", "video"]).default("auto"),
      articleText: z.string().max(60000).default(""),
      articleUrl: z.string().trim().max(2000).default(""),
      // Screening snapshot auto-carried from the stock detail page.
      context: z.string().max(4000).default(""),
      // Manual add from the tracking page: refuse to duplicate a stock
      // already tracked (the UI offers re-analysis instead). The
      // screening-page inline add keeps the historical duplicate behavior.
      dedupe: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      id: z.string(),
      message: z.string(),
      // Present only on universe-join gate refusals for new entries.
      status: z.enum(["needs_consent", "needs_universe_join"]).optional(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: boolean;
      id: string;
      message: string;
      status?: "needs_consent" | "needs_universe_join";
    }> {
      const db = ctx.db<typeof schema>();
      const code = args.code.trim().toUpperCase();
      const sourceKind = detectSourceKind(args.sourceType, args.articleText, args.articleUrl);
      const hasArticle = sourceKind !== "synthesized";
      const rows = await db.select().from(schema.trackedStocks);
      const active = rows.find(
        (r) =>
          r.code.toUpperCase() === code &&
          (r.status === "queued" || r.status === "analyzing"),
      );
      if (active) {
        return { ok: true, id: active.id, message: `${code} 已在分析中，完成後會出現在追蹤區。` };
      }
      if (args.dedupe) {
        const existing = rows.find(
          (r) =>
            r.code.toUpperCase() === code && r.market === args.market,
        );
        if (existing) {
          const existingDetail = parseDetail(existing.detail);
          if (
            existingDetail.schedule.status !== "verified" ||
            !scheduleSetComplete(
              existingDetail.schedule,
              existing.market,
              EXPECTED_JOB_COUNT,
            )
          ) {
            const repair = await spawnScheduleEnsure(
              ctx,
              {
                id: existing.id,
                code: existing.code,
                name: existing.name,
                market: existing.market,
              },
              "repair",
              existingDetail.trackingSetup,
            );
            return {
              ok: false,
              id: existing.id,
              message: repair.ok
                ? `${code} ${existing.name} 已在追蹤清單，未重複建立；其市場任務尚未核對完整，已送出收斂／核對市場任務請求，完成後核對排程清單全數存在並通知。`
                : `${code} ${existing.name} 已在追蹤清單，未重複建立；但市場任務尚未核對完整且修復請求未能啟動（${repair.message}），請在追蹤清單該檔點「重試建立排程」。`,
            };
          }
          return {
            ok: false,
            id: existing.id,
            message: `${code} ${existing.name} 已在追蹤清單（市場任務 ${parseCronIds(existingDetail.schedule.cronId, existingDetail.schedule.cronIds).join("、")} 已核對），未重複建立；如需以新來源重新點評，請用下方「重新點評」或展開該檔在其個股頁面觸發。`,
          };
        }
      }
      // Universe-join gate for NEW entries only: an already-tracked
      // stock (any status, dedupe or not) is existing tracking and is
      // never retro-gated; in-flight analyses returned above.
      const alreadyTracked = rows.some(
        (r) => r.code.toUpperCase() === code && r.market === args.market,
      );
      if (!alreadyTracked) {
        const gate = await gateUniverseEntry(ctx, args.market, code);
        if (!gate.allowed) {
          return { ok: false, id: "", message: gate.message, status: gate.status };
        }
      }
      const id = `job-${code}-${Date.now()}`;
      const detail = emptyDetail();
      detail.articleKind =
        sourceKind === "video" ? "video" : hasArticle ? "provided" : "synthesized";
      detail.articleText = args.articleText;
      detail.articleUrl = args.articleUrl;
      // Keep the screening snapshot as the baseline until the analysis
      // writes its own; also lets a retry re-send the same context.
      if (args.context.trim()) detail.baseline = args.context.trim();
      detail.schedule = {
        status: "pending",
        mode: "",
        cronId: "",
        cronIds: [],
        checkedAt: "",
        error: "",
      };
      const now = new Date();
      await db.insert(schema.trackedStocks).values({
        id,
        code,
        name: args.name.trim(),
        market: args.market,
        currency: args.market === "TW" ? "NT$" : "US$",
        source: hasArticle ? "article" : "synthesized",
        status: "queued",
        detail: JSON.stringify(detail),
        taskId: null,
        createdAt: now,
        updatedAt: now,
      });
      const scheduleOpId = await createScheduleOp(
        ctx,
        { id, code, name: args.name.trim(), market: args.market },
        "create",
      );
      const spawned = await spawnAnalysis(ctx, {
        id,
        code,
        name: args.name.trim(),
        market: args.market,
        articleText: args.articleText,
        articleUrl: args.articleUrl,
        sourceKind,
        context: args.context,
        scheduleOpId,
      });
      if (!spawned.ok) {
        await finishScheduleOp(ctx, scheduleOpId, "failed", "", spawned.message);
        detail.error = spawned.message;
        detail.schedule = {
          status: "failed",
          cronId: "",
          mode: "",
          cronIds: [],
          checkedAt: new Date().toISOString().slice(0, 10),
          error: spawned.message,
        };
        await db
          .update(schema.trackedStocks)
          .set({ status: "failed", detail: JSON.stringify(detail), updatedAt: new Date() })
          .where(eq(schema.trackedStocks.id, id));
        await syncTrackingById(ctx, id, "added");
        ctx.invalidateQueries();
        return { ok: false, id, message: spawned.message };
      }
      await db
        .update(schema.trackedStocks)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, id));
      await syncTrackingById(ctx, id, "added");
      ctx.invalidateQueries();
      return {
        ok: true,
        id,
        message:
          sourceKind === "video"
            ? "來源為影音：將先觸發影片觀點重構 skill（聲音轉錄＋畫面抽幀、交叉對照、重構觀點文章），再接續點評與追蹤 skill，完成後顯示於追蹤區。"
            : hasArticle
              ? "已觸發 skill 分析提供的文章並建立追蹤（含建立並核對完整排程組），完成後顯示於追蹤區；排程核對結果會在該檔標示，失敗可重試。"
              : "未提供來源：將先依「管理頁」設定的搜尋期間搜尋多空觀點綜合生成文章，再觸發 skill 分析並追蹤（含建立並核對完整排程組）；排程核對結果會在該檔標示，失敗可重試。",
      };
    },
  }),

  reanalyzeTrackedStock: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Re-runs skill analysis for a stock already in the tracking list from its own page: an optional article/video source (video reconstructed first, article critiqued directly, empty synthesizes from recent bull/bear views), updating the same tracked row and its existing tracking instead of adding a duplicate.",
    request: z.object({
      id: z.string().min(1).max(80),
      articleText: z.string().max(60000).default(""),
      articleUrl: z.string().trim().max(2000).default(""),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) return { ok: false, message: "找不到這檔追蹤個股，可能已被移除。" };
      if (row.status === "queued" || row.status === "analyzing") {
        return { ok: false, message: `${row.code} ${row.name} 已在分析中，完成後會更新本檔追蹤。` };
      }
      const sourceKind = detectSourceKind("auto", args.articleText, args.articleUrl);
      const prev = parseDetail(row.detail);
      // Keep the previous snapshot visible until the new result lands; the
      // submitted source waits in pending* so a retry can resend it.
      const detail: TrackedDetail = {
        ...prev,
        error: "",
        schedule: {
          status: "pending",
          cronId: prev.schedule.cronId,
          mode: prev.schedule.mode,
          cronIds: prev.schedule.cronIds,
          checkedAt: "",
          error: "",
        },
        pendingSourceText: args.articleText,
        pendingSourceUrl: args.articleUrl,
        pendingSourceKind: sourceKind,
      };
      await db
        .update(schema.trackedStocks)
        .set({ status: "queued", detail: JSON.stringify(detail), updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, row.id));
      const scheduleOpId = await createScheduleOp(ctx, row, "repair");
      const spawned = await spawnAnalysis(ctx, {
        id: row.id,
        code: row.code,
        name: row.name,
        market: row.market,
        articleText: args.articleText,
        articleUrl: args.articleUrl,
        sourceKind,
        context: snapshotContext(row.code, row.name, row.currency, prev),
        mode: "reanalyze",
        scheduleOpId,
        trackingSetup: prev.trackingSetup,
      });
      if (!spawned.ok) {
        await finishScheduleOp(ctx, scheduleOpId, "failed", "", spawned.message);
        detail.error = spawned.message;
        detail.schedule = {
          status: "failed",
          cronId: detail.schedule.cronId,
          mode: detail.schedule.mode,
          cronIds: detail.schedule.cronIds,
          checkedAt: new Date().toISOString().slice(0, 10),
          error: spawned.message,
        };
        await db
          .update(schema.trackedStocks)
          .set({ status: "failed", detail: JSON.stringify(detail), updatedAt: new Date() })
          .where(eq(schema.trackedStocks.id, row.id));
        await syncTrackingById(ctx, row.id, "snapshot");
        ctx.invalidateQueries();
        return { ok: false, message: spawned.message };
      }
      await db
        .update(schema.trackedStocks)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, row.id));
      await syncTrackingById(ctx, row.id, "snapshot");
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          sourceKind === "video"
            ? `已觸發 ${row.code} ${row.name} 重新點評：影音先經影片觀點重構 skill，再接續點評與追蹤 skill，完成後更新本檔追蹤。`
            : sourceKind === "article"
              ? `已觸發 ${row.code} ${row.name} 重新點評：依 skill 點評提供的文章並更新本檔追蹤。`
              : `已觸發 ${row.code} ${row.name} 重新點評：未提供來源，將依管理頁設定的期間搜尋多空觀點綜合生成文章後再點評並更新本檔追蹤。`,
      };
    },
  }),

  retryStockAnalysis: defineAction({
    privileged: SYNC_PRIVILEGED,
    description: "Retries a failed stock analysis using the originally submitted article or synthesis request.",
    request: z.object({ id: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) return { ok: false, message: "找不到這筆分析。" };
      if (row.status === "queued" || row.status === "analyzing") {
        return { ok: true, message: "分析進行中。" };
      }
      const detail = parseDetail(row.detail);
      detail.error = "";
      detail.schedule = {
        status: "pending",
        cronId: detail.schedule.cronId,
        mode: detail.schedule.mode,
        cronIds: detail.schedule.cronIds,
        checkedAt: "",
        error: "",
      };
      await db
        .update(schema.trackedStocks)
        .set({ status: "queued", detail: JSON.stringify(detail), updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, row.id));
      // A failed re-analysis resends its pending source against the previous
      // snapshot; a failed first analysis resends the original submission.
      const isReanalyze = detail.pendingSourceKind !== "none";
      const scheduleOpId = await createScheduleOp(
        ctx,
        row,
        isReanalyze ? "repair" : "create",
      );
      const spawned = await spawnAnalysis(ctx, {
        id: row.id,
        code: row.code,
        name: row.name,
        market: row.market,
        articleText: isReanalyze ? detail.pendingSourceText : detail.articleText,
        articleUrl: isReanalyze ? detail.pendingSourceUrl : detail.articleUrl,
        sourceKind: isReanalyze
          ? detail.pendingSourceKind === "video"
            ? "video"
            : detail.pendingSourceKind === "article"
              ? "article"
              : "synthesized"
          : detail.articleKind === "video"
            ? "video"
            : detail.articleKind === "provided"
              ? "article"
              : detectSourceKind("auto", detail.articleText, detail.articleUrl),
        context: isReanalyze
          ? snapshotContext(row.code, row.name, row.currency, detail)
          : detail.baseline,
        mode: isReanalyze ? "reanalyze" : "new",
        scheduleOpId,
        trackingSetup: detail.trackingSetup,
      });
      if (!spawned.ok) {
        await finishScheduleOp(ctx, scheduleOpId, "failed", "", spawned.message);
        detail.error = spawned.message;
        detail.schedule = {
          status: "failed",
          cronId: detail.schedule.cronId,
          mode: detail.schedule.mode,
          cronIds: detail.schedule.cronIds,
          checkedAt: new Date().toISOString().slice(0, 10),
          error: spawned.message,
        };
        await db
          .update(schema.trackedStocks)
          .set({ status: "failed", detail: JSON.stringify(detail), updatedAt: new Date() })
          .where(eq(schema.trackedStocks.id, row.id));
        await syncTrackingById(ctx, row.id, "snapshot");
        ctx.invalidateQueries();
        return { ok: false, message: spawned.message };
      }
      await db
        .update(schema.trackedStocks)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, row.id));
      await syncTrackingById(ctx, row.id, "snapshot");
      ctx.invalidateQueries();
      return { ok: true, message: "已重新觸發分析。" };
    },
  }),

  deleteTrackedStock: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Removes a tracked stock from the tracking display (all stocks, including the pre-existing ones) after the UI's typed confirmation, and writes a market op (snapshot = that market's remaining tracking list) asking the agent to edit the stock out of the market task list (removing the market jobs entirely when the list becomes empty, plus any legacy per-stock jobs) and verify against the cron list (list and tasks never desync); returns the removed snapshot so the UI can offer undo.",
    request: z.object({
      id: z.string().min(1).max(80),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      removed: trackedStockSchema.nullable(),
      scheduleStop: z.enum(["not_requested", "requested", "failed"]),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: boolean;
      message: string;
      removed: z.infer<typeof trackedStockSchema> | null;
      scheduleStop: "not_requested" | "requested" | "failed";
    }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return {
          ok: false,
          message: "找不到這檔標的，可能已被移除。",
          removed: null,
          scheduleStop: "not_requested",
        };
      }
      const removed = toTrackedStock(row);
      await db.delete(schema.trackedStocks).where(eq(schema.trackedStocks.id, args.id));
      // Tombstone so a deliberately removed pre-existing stock is not
      // silently re-imported when the list becomes empty.
      await db
        .insert(schema.removedTracking)
        .values({ id: row.id, removedAt: new Date() })
        .onConflictDoUpdate({
          target: schema.removedTracking.id,
          set: { removedAt: new Date() },
        });

      const knownCrons = parseCronIds(
        removed.detail.schedule.cronId,
        removed.detail.schedule.cronIds,
      );
      const opId = await createScheduleOp(ctx, row, "remove");
      const message = scheduleRemoveLines({
        opId,
        code: row.code,
        name: row.name,
        market: row.market,
        knownCrons,
      }).join("\n");
      const spawned = await ctx.agent.spawnTask(message, {
        dedupeKey: `stop-tracking-${row.id}-${Date.now()}`,
      });
      await syncTrackingChanged(
        ctx,
        {
          code: row.code,
          name: row.name,
          market: row.market,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
        "removed",
      );
      const scheduleStop: "requested" | "failed" = spawned.ok ? "requested" : "failed";
      if (!spawned.ok) {
        await finishScheduleOp(ctx, opId, "failed", knownCrons.join(","), spawned.error);
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          scheduleStop === "requested"
            ? `已自追蹤清單移除 ${row.code} ${row.name}，並已送出同步編輯${row.market === "TW" ? "台股" : "美股"}市場任務清單（移除該股）的請求；完成後會以排程清單核對並通知你，核對狀態顯示於追蹤清單上方，追蹤紀錄檔保留。`
            : `已自追蹤清單移除 ${row.code} ${row.name}，但同步編輯市場任務清單的請求未能啟動，市場任務可能仍含該股；失敗已記錄於追蹤清單上方，可點「重試」。`,
        removed,
        scheduleStop,
      };
    },
  }),

  restoreTrackedStock: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Restores a just-removed tracked stock snapshot back into the tracking display (undo) and writes a market op asking the agent to edit the stock back into the market task list (fixed 4 jobs, no duplicates), so the list and tasks stay in sync.",
    request: z.object({
      stock: z.object({
        id: z.string().min(1).max(80),
        code: z.string().min(1).max(20),
        name: z.string().min(1).max(60),
        market: z.enum(["US", "TW"]),
        currency: z.string().min(1).max(10),
        source: z.enum(["existing", "article", "synthesized"]),
        status: z.enum(["queued", "analyzing", "done", "failed"]),
        detail: trackedDetailSchema,
      }),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, args.stock.id))
        .limit(1);
      // Also match by code: the stock may have been added again under a new
      // id between the removal and this undo.
      const sameMarket = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.market, args.stock.market));
      if (
        rows[0] ||
        sameMarket.some(
          (r) => r.code.toUpperCase() === args.stock.code.toUpperCase(),
        )
      ) {
        return { ok: true, message: `${args.stock.code} ${args.stock.name} 已在追蹤清單中。` };
      }
      const now = new Date();
      await db.insert(schema.trackedStocks).values({
        id: args.stock.id,
        code: args.stock.code,
        name: args.stock.name,
        market: args.stock.market,
        currency: args.stock.currency,
        source: args.stock.source,
        // A restored in-flight analysis has no live task attached anymore.
        status:
          args.stock.status === "queued" || args.stock.status === "analyzing"
            ? "failed"
            : args.stock.status,
        detail: JSON.stringify({
          ...args.stock.detail,
          // Restored stock must re-verify/rebuild its schedule (no
          // duplicate if the removal never ran); never assume the old
          // verified state survived the removal.
          schedule: {
            status: "pending" as const,
            cronId: args.stock.detail.schedule.cronId,
            mode: marketScheduleMode(args.stock.market),
            cronIds: args.stock.detail.schedule.cronIds,
            checkedAt: "",
            error: "",
          },
          ...(args.stock.status === "queued" || args.stock.status === "analyzing"
            ? { error: "移除後復原：原分析任務已中斷顯示，可重試分析。" }
            : {}),
        }),
        taskId: null,
        createdAt: now,
        updatedAt: now,
      });
      await db
        .delete(schema.removedTracking)
        .where(eq(schema.removedTracking.id, args.stock.id));
      // Undo re-adds the stock to the list, so its tracking task must be
      // re-established too (standing rule: list and tasks never desync).
      const spawned = await spawnScheduleEnsure(
        ctx,
        {
          id: args.stock.id,
          code: args.stock.code,
          name: args.stock.name,
          market: args.stock.market,
        },
        "restore",
        args.stock.detail.trackingSetup,
      );
      await syncTrackingById(ctx, args.stock.id, "added");
      ctx.invalidateQueries();
      return {
        ok: true,
        message: spawned.ok
          ? `已復原 ${args.stock.code} ${args.stock.name} 至追蹤清單，並已送出同步編輯市場任務清單／核對的請求（已有 job 不重複新建、缺失補建），完成後核對市場任務清單與 job 全數存在並通知你。`
          : `已復原 ${args.stock.code} ${args.stock.name} 至追蹤清單，但同步編輯市場任務清單的請求未能啟動（${spawned.message}）；失敗已標示於該檔，可點「重試建立排程」。`,
      };
    },
  }),

  saveAnalysisResult: defineAction({
    privileged: SYNC_PRIVILEGED,
    description:
      "Writes the completed skill analysis (synthesized article if any, critique, scenarios, thresholds, narrative, events) back to the tracking display; also used to report failure.",
    request: z.object({
      id: z.string().min(1).max(80),
      status: z.enum(["done", "failed"]),
      name: z.string().trim().max(60).optional(),
      detail: trackedDetailSchema,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, args.id))
        .limit(1);
      const row = rows[0];
      // The user removed this stock while analysis was running: discard the
      // result quietly instead of failing the agent task.
      if (!row) return { ok: true };
      const prev = parseDetail(row.detail);
      // Schedule state: an explicit verified/failed report wins; an
      // omitted/unknown one never overwrites a previously reported
      // state (FTNT lesson: done + free-text failure must not pass).
      const reportedSchedule =
        args.detail.schedule.status === "verified" ||
        args.detail.schedule.status === "failed"
          ? args.detail.schedule
          : prev.schedule.status === "verified" ||
              prev.schedule.status === "failed"
            ? prev.schedule
            : args.detail.schedule;
      // Normalize the multi-job set and never accept an incomplete
      // verified set （錨點＋查核窗缺一不可）: it stays pending and
      // the repair dispatch below completes it.
      const reportedIds = parseCronIds(
        reportedSchedule.cronId,
        reportedSchedule.cronIds,
      );
      const expectedJobs = EXPECTED_JOB_COUNT;
      const schedule: TrackedDetail["schedule"] = {
        ...reportedSchedule,
        cronId: reportedIds[0] ?? "",
        cronIds: reportedIds,
        status:
          reportedSchedule.status === "verified" &&
          !scheduleSetComplete(
            { ...reportedSchedule, cronIds: reportedIds },
            row.market,
            expectedJobs,
          )
            ? "pending"
            : args.status === "done" &&
                reportedSchedule.status === "failed"
              ? // Analysis done, schedule not converged: show pending
                // （排程待核對）; the unfinished op + patrol own retry,
                // the failure text stays in error for disclosure.
                "pending"
              : reportedSchedule.status,
        error:
          reportedSchedule.status === "verified" &&
          !scheduleSetComplete(
            { ...reportedSchedule, cronIds: reportedIds },
            row.market,
            expectedJobs,
          )
            ? `市場任務未完整核對（固定市場時程需 ${expectedJobs} 個 job），已自動派工收斂／核對市場任務。`
            : reportedSchedule.error,
      };
      // A failed re-analysis keeps the previous snapshot intact (only the
      // error and pending source change) so the user can retry.
      const detail: TrackedDetail =
        args.status === "failed" && prev.pendingSourceKind !== "none"
          ? {
              ...prev,
              schedule,
              error: args.detail.error || "重新點評失敗，可重試。",
            }
          : {
              ...args.detail,
              // Analysis-produced structured valuation: if the agent
              // omitted bearValue, take the bear (lowest) scenario value
              // from the same analysis; no scenarios -> null (line hidden).
              bearValue:
                args.detail.bearValue ??
                (() => {
                  if (args.detail.scenarios.length === 0) return null;
                  const bear = Math.min(
                    ...args.detail.scenarios.map((s) => s.value),
                  );
                  return bear > 0 ? bear : null;
                })(),
              articleText:
                args.detail.articleText || prev.pendingSourceText || prev.articleText,
              articleUrl:
                args.detail.articleUrl || prev.pendingSourceUrl || prev.articleUrl,
              articleKind:
                args.detail.articleKind !== "none"
                  ? args.detail.articleKind
                  : prev.articleKind,
              pendingSourceText:
                args.status === "done" ? "" : prev.pendingSourceText,
              pendingSourceUrl:
                args.status === "done" ? "" : prev.pendingSourceUrl,
              pendingSourceKind:
                args.status === "done" ? "none" : prev.pendingSourceKind,
              schedule,
            };
      await db
        .update(schema.trackedStocks)
        .set({
          status: args.status,
          detail: JSON.stringify(detail),
          ...(args.name ? { name: args.name } : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.trackedStocks.id, args.id));
      ctx.invalidateQueries();
      // Done without a complete verified schedule set is not silently
      // complete: auto-spawn one repair task (explicit-delivery
      // contract) and leave the stock visibly pending/failed until
      // the full set reports back.
      const pendingOps = await db
        .select()
        .from(schema.trackingScheduleOps)
        .where(eq(schema.trackingScheduleOps.market, row.market));
      // Outbox: any unfinished op (pending/claimed/failed) will be
      // converged by the main-chat patrol; analysis completion is
      // never blocked by an unconverged schedule.
      const hasPendingOp = pendingOps.some((o: { status: string }) =>
        (UNFINISHED_OP_STATUSES as readonly string[]).includes(o.status),
      );
      if (
        args.status === "done" &&
        detail.schedule.status !== "verified" &&
        !hasPendingOp
      ) {
        const repairDetail: TrackedDetail = {
          ...detail,
          schedule: {
            status: "pending",
            cronId: detail.schedule.cronId,
            mode: detail.schedule.mode,
            cronIds: detail.schedule.cronIds,
            checkedAt: detail.schedule.checkedAt,
            error: detail.schedule.error,
          },
        };
        await db
          .update(schema.trackedStocks)
          .set({ detail: JSON.stringify(repairDetail), updatedAt: new Date() })
          .where(eq(schema.trackedStocks.id, args.id));
        await spawnScheduleEnsure(
          ctx,
          {
            id: row.id,
            code: row.code,
            name: args.name || row.name,
            market: row.market,
          },
          "repair",
          detail.trackingSetup,
        );
      }
      await syncTrackingById(ctx, args.id, "snapshot");
      // User-side extraction (proposal 5.5): tracking update trigger,
      // gated by research-level consent and
      // deduped 7 days per stock; never blocks the analysis write.
      if (args.status === "done") {
        await maybeTriggerExtraction(ctx, {
          code: row.code,
          name: args.name || row.name,
          market: row.market,
          industry: "",
          trigger: "tracking_updated",
        });
      }
      return { ok: true };
    },
  }),
  reportTrackingScheduleOp: defineAction({
    description:
      "Reports the verified/failed outcome of a market-level tracking-schedule operation after checking the live cron list: desired=present verified requires mode matching the market (tw/us; weekly/monthly never counts) plus cronIds listing exactly the 4 fixed market jobs (anchor 07:35 + 3 checks; the market job bodies' stock list must equal the op snapshot — surplus/legacy per-stock jobs must be removed first; an incomplete or surplus set is recorded as failed); desired=absent (market list empty) verified requires the market jobs and the removed stock's legacy jobs gone, cronIds listing removed jobs; failed carries the verbatim error. Updates the op record and every listed stock of that market's structured schedule state.",
    request: z.object({
      opId: z.string().min(1).max(120),
      status: z.enum(["verified", "failed"]),
      mode: z.enum(["", "tw", "us", "weekly", "monthly"]).default(""),
      cronId: z.string().trim().max(600).default(""),
      cronIds: z.array(z.string().trim().max(120)).max(12).default([]),
      error: z.string().trim().max(2000).default(""),
      goalId: z.string().trim().max(120).default(""),
      goalSlug: z.string().trim().max(120).default(""),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const ops = await db
        .select()
        .from(schema.trackingScheduleOps)
        .where(eq(schema.trackingScheduleOps.id, args.opId))
        .limit(1);
      const op = ops[0];
      if (!op) return { ok: false, message: "找不到這筆排程操作紀錄。" };
      if (op.status === "superseded") {
        return {
          ok: false,
          message: `${op.code} 這筆排程操作已被更新的清單異動取代（superseded），不覆寫顯示狀態；請依最新未完成 op 收斂。`,
        };
      }
      const reportedIds = parseCronIds(args.cronId, args.cronIds);
      const desired = op.desired ?? desiredForOperation(op.operation);
      const expectedJobs = EXPECTED_JOB_COUNT;
      // A present verified claim with an incomplete/surplus market
      // job set is recorded as failed so the UI discloses it with a
      // retry instead of showing 追蹤完整建立.
      const incomplete =
        desired === "present" &&
        args.status === "verified" &&
        (reportedIds.length !== expectedJobs ||
          !scheduleSetComplete(
            {
              status: "verified",
              mode: args.mode,
              cronId: reportedIds[0] ?? "",
              cronIds: reportedIds,
              checkedAt: "",
              error: "",
            },
            op.market,
            expectedJobs,
          ));
      const status = incomplete ? "failed" : args.status;
      const error = incomplete
        ? `市場任務未完整核對：mode 應為 "${marketScheduleMode(op.market)}"（週節點／低頻例外已取消）且固定市場時程應有 ${expectedJobs} 個 job，實際 mode=${args.mode || "未申報"}、回報 ${reportedIds.length} 個（多於應有數表示舊制個股 job 未移除）（${reportedIds.join("、") || "無"}）；缺一不可，請重試收斂市場任務。`
        : args.error;
      await finishScheduleOp(
        ctx,
        args.opId,
        status,
        reportedIds.join(","),
        error,
        { goalId: args.goalId, goalSlug: args.goalSlug },
      );
      if (desired === "present") {
        // Market op: every listed stock of the market shares the
        // market task state.
        const rows = await db
          .select()
          .from(schema.trackedStocks)
          .where(eq(schema.trackedStocks.market, op.market));
        for (const row of rows) {
          const detail = parseDetail(row.detail);
          detail.schedule = {
            status,
            mode: args.mode || detail.schedule.mode,
            cronId: reportedIds[0] ?? detail.schedule.cronId,
            cronIds:
              reportedIds.length > 0
                ? reportedIds
                : detail.schedule.cronIds,
            checkedAt: new Date().toISOString().slice(0, 10),
            error: status === "failed" ? error : "",
          };
          await db
            .update(schema.trackedStocks)
            .set({ detail: JSON.stringify(detail), updatedAt: new Date() })
            .where(eq(schema.trackedStocks.id, row.id));
        }
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          status === "verified"
            ? `${op.code} 排程操作（${op.operation}）已核對完成${reportedIds.length > 0 ? `：${reportedIds.join("、")}` : ""}。`
            : `${op.code} 排程操作（${op.operation}）失敗已記錄：${error}`,
      };
    },
  }),

  getTrackingConfig: defineAction({
    description:
      "Read-only fixed market schedule for the 管理 page (customization removed 2026-12-24): TW anchor daily 07:35 + checks Mon-Fri 14:00/17:00/21:00, US anchor daily 07:35 + checks Mon-Fri 22:00 and Tue-Sat 01:00/05:30 (Asia/Taipei), plus unfinished market-op count. There is no save action; adding/removing a stock edits the corresponding market task's stock list via a market outbox op. Local only; never in sync payloads.",
    request: z.object({}),
    response: z.object({
      schedule: z.object({
        TW: z.array(scheduleRowSchema),
        US: z.array(scheduleRowSchema),
      }),
      pendingOps: z.number().int().min(0),
    }),
    async handler(ctx) {
      return {
        schedule: {
          TW: FIXED_MARKET_SCHEDULE.TW.map((r) => ({ ...r })),
          US: FIXED_MARKET_SCHEDULE.US.map((r) => ({ ...r })),
        },
        pendingOps: await countPendingScheduleOps(ctx),
      };
    },
  }),

  listPendingScheduleOps: defineAction({
    description:
      "Read-only market-level outbox listing for the main-chat patrol: unfinished ops oldest first. Each op is a market op: kind=market, marketKey tw/us, fixed schedule rows (TW anchor 07:35 + checks 14:00/17:00/21:00 Mon-Fri; US anchor 07:35 + checks 22:00 Mon-Fri, 01:00/05:30 Tue-Sat, Asia/Taipei), stocks = snapshot of that market's tracking list the market task bodies must carry exactly, trigger = the stock change that wrote the op, desired present = the 4 market jobs must exist with body list = stocks (legacy per-stock jobs removed), absent = snapshot empty, market jobs must all be removed. Legacy per-stock ops are presented as market ops against the current list. No rows customization. Patrol claims via claimScheduleOp, converges by editing the market task list, verifies, reports via reportTrackingScheduleOp.",
    request: z.object({}),
    response: z.object({
      ops: z.array(
        z.object({
          id: z.string(),
          kind: z.literal("market"),
          marketKey: z.enum(["tw", "us"]),
          stockId: z.string(),
          code: z.string(),
          name: z.string(),
          market: z.enum(["US", "TW"]),
          operation: z.enum(["create", "remove", "restore", "repair"]),
          desired: z.enum(["present", "absent"]),
          schedule: z.array(scheduleRowSchema),
          stocks: z.array(
            z.object({ id: z.string(), code: z.string(), name: z.string() }),
          ),
          trigger: z.object({
            code: z.string(),
            name: z.string(),
            operation: z.string(),
          }),
          status: z.enum(["pending", "claimed", "failed"]),
          cronIds: z.array(z.string()),
          goalId: z.string(),
          goalSlug: z.string(),
          attempts: z.number().int().min(0),
          error: z.string(),
          claimedAt: z.string().nullable(),
          ageMinutes: z.number().min(0),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackingScheduleOps)
        .where(
          inArray(schema.trackingScheduleOps.status, [
            ...UNFINISHED_OP_STATUSES,
          ]),
        )
        .orderBy(asc(schema.trackingScheduleOps.createdAt));
      const now = Date.now();
      const ops = [];
      for (const o of rows) {
        const snap = parseMarketOpSnapshot(o.configJson ?? "");
        // Legacy per-stock op: converge as a market op against the
        // market's current list.
        const stocks = snap
          ? snap.stocks
          : await marketTrackedStocks(ctx, o.market);
        ops.push({
          id: o.id,
          kind: "market" as const,
          marketKey: marketScheduleMode(o.market),
          stockId: o.stockId,
          code: o.code,
          name: o.name,
          market: o.market,
          operation: o.operation,
          desired:
            stocks.length > 0 ? ("present" as const) : ("absent" as const),
          schedule: FIXED_MARKET_SCHEDULE[o.market].map((r) => ({ ...r })),
          stocks,
          trigger: snap
            ? snap.trigger
            : { code: o.code, name: o.name, operation: o.operation },
          status: o.status as "pending" | "claimed" | "failed",
          cronIds: parseCronIds(o.cronId, parseStoredCronIds(o.cronIds)),
          goalId: o.goalId ?? "",
          goalSlug: o.goalSlug ?? "",
          attempts: o.attempts ?? 0,
          error: o.error,
          claimedAt: o.claimedAt ? o.claimedAt.toISOString() : null,
          ageMinutes: Math.max(
            0,
            Math.floor((now - o.createdAt.getTime()) / 60000),
          ),
          createdAt: o.createdAt.toISOString(),
          updatedAt: o.updatedAt.toISOString(),
        });
      }
      return { ops };
    },
  }),

  claimScheduleOp: defineAction({
    description:
      "Claims one unfinished market-level tracking-schedule outbox op for the main-chat patrol: pending/failed ops become claimed with claimedAt=now; a claimed op whose claim is older than 30 minutes (patrol interrupted) may be re-claimed; a freshly claimed, verified or superseded op cannot be claimed. After converging and verifying against the live cron list, report the outcome via reportTrackingScheduleOp.",
    request: z.object({ opId: z.string().min(1).max(120) }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      status: z.enum([
        "pending",
        "claimed",
        "verified",
        "failed",
        "superseded",
        "not_found",
      ]),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackingScheduleOps)
        .where(eq(schema.trackingScheduleOps.id, args.opId))
        .limit(1);
      const op = rows[0];
      if (!op) {
        return {
          ok: false,
          message: "找不到這筆排程操作紀錄。",
          status: "not_found" as const,
        };
      }
      if (op.status === "verified" || op.status === "superseded") {
        return {
          ok: false,
          message: `${op.code} 這筆排程操作已是 ${op.status}，不需領取。`,
          status: op.status,
        };
      }
      const now = new Date();
      const claimStale =
        op.status === "claimed" &&
        (!op.claimedAt ||
          now.getTime() - op.claimedAt.getTime() > 30 * 60 * 1000);
      if (op.status === "claimed" && !claimStale) {
        return {
          ok: false,
          message: `${op.code} 這筆排程操作已被巡檢領取（claimed 未逾 30 分鐘），不重複處理。`,
          status: "claimed" as const,
        };
      }
      // Compare-and-set on the state just read: of two patrols claiming at
      // once, only one may win.
      const claimed = await db
        .update(schema.trackingScheduleOps)
        .set({ status: "claimed", claimedAt: now, updatedAt: now })
        .where(
          and(
            eq(schema.trackingScheduleOps.id, op.id),
            eq(schema.trackingScheduleOps.status, op.status),
            op.claimedAt
              ? eq(schema.trackingScheduleOps.claimedAt, op.claimedAt)
              : isNull(schema.trackingScheduleOps.claimedAt),
          ),
        )
        .returning({ id: schema.trackingScheduleOps.id });
      if (claimed.length === 0) {
        return {
          ok: false,
          message: `${op.code} 這筆排程操作剛被其他巡檢領取或更新，不重複處理。`,
          status: "claimed" as const,
        };
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        message: claimStale
          ? `${op.code} 排程操作領取已逾 30 分鐘，重新領取成功（desired=${op.desired ?? desiredForOperation(op.operation)}）。`
          : `${op.code} 排程操作領取成功（desired=${op.desired ?? desiredForOperation(op.operation)}）。`,
        status: "claimed" as const,
      };
    },
  }),

  recordScheduleVerification: defineAction({
    description:
      "Records a verified fixed market task set (4 jobs) into tracked stocks' own records after the agent has checked the live cron list (mode matching the listing market; incomplete sets are rejected per stock). Used to backfill records whose schedule state was never written, so the tracking list shows verified only from the record itself — there is no hardcoded known-schedule table. Stocks not in the tracking list are skipped.",
    request: z.object({
      records: z
        .array(
          z.object({
            code: z.string().trim().min(1).max(24),
            market: z.enum(["US", "TW"]),
            mode: z.enum(["tw", "us"]),
            cronIds: z.array(z.string().trim().min(1).max(120)).min(1).max(12),
          }),
        )
        .min(1)
        .max(50),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      updated: z.array(z.string()),
      skipped: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.trackedStocks);
      const updated: string[] = [];
      const skipped: string[] = [];
      for (const rec of args.records) {
        const row = rows.find(
          (r) =>
            r.code.toUpperCase() === rec.code.toUpperCase() &&
            r.market === rec.market,
        );
        const ids = parseCronIds("", rec.cronIds);
        if (
          !row ||
          !scheduleSetComplete(
            {
              status: "verified",
              mode: rec.mode,
              cronId: ids[0] ?? "",
              cronIds: ids,
              checkedAt: "",
              error: "",
            },
            rec.market,
            EXPECTED_JOB_COUNT,
          )
        ) {
          skipped.push(rec.code);
          continue;
        }
        const detail = parseDetail(row.detail);
        detail.schedule = {
          status: "verified",
          mode: rec.mode,
          cronId: ids[0] ?? "",
          cronIds: ids,
          checkedAt: new Date().toISOString().slice(0, 10),
          error: "",
        };
        await db
          .update(schema.trackedStocks)
          .set({ detail: JSON.stringify(detail), updatedAt: new Date() })
          .where(eq(schema.trackedStocks.id, row.id));
        updated.push(row.code);
      }
      ctx.invalidateQueries();
      return {
        ok: skipped.length === 0,
        message: `排程核對已回填紀錄：${updated.join("、") || "無"}${skipped.length > 0 ? `；略過（不在清單或市場任務不完整）：${skipped.join("、")}` : ""}。`,
        updated,
        skipped,
      };
    },
  }),

  recordTrackingValuation: defineAction({
    description:
      "Records structured valuation fields (expectedValue, bearValue, baseDate) into tracked stocks' own records from the analysis model, so the tracking card can derive the 2:1 reward/risk threshold locally against the latest close. Only stocks already in the tracking list are updated (others skipped, nothing is created or hardcoded); bearValue must be positive and below expectedValue. Local-only: it never syncs, never notifies, and does not bump updatedAt.",
    request: z.object({
      records: z
        .array(
          z.object({
            code: z.string().trim().min(1).max(24),
            market: z.enum(["US", "TW"]),
            expectedValue: z.number().finite().positive(),
            bearValue: z.number().finite().positive(),
            baseDate: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/, "baseDate 須為 YYYY-MM-DD"),
          }),
        )
        .min(1)
        .max(50),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      updated: z.array(z.string()),
      skipped: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.trackedStocks);
      const updated: string[] = [];
      const skipped: string[] = [];
      for (const rec of args.records) {
        const row = rows.find(
          (r) =>
            r.code.toUpperCase() === rec.code.toUpperCase() &&
            r.market === rec.market,
        );
        if (!row || rec.bearValue >= rec.expectedValue) {
          skipped.push(rec.code);
          continue;
        }
        const detail = parseDetail(row.detail);
        detail.expectedValue = rec.expectedValue;
        detail.bearValue = rec.bearValue;
        detail.baseDate = rec.baseDate;
        await db
          .update(schema.trackedStocks)
          .set({ detail: JSON.stringify(detail) })
          .where(eq(schema.trackedStocks.id, row.id));
        updated.push(row.code);
      }
      ctx.invalidateQueries();
      return {
        ok: skipped.length === 0,
        message: `估值欄位已寫入追蹤紀錄：${updated.join("、") || "無"}${skipped.length > 0 ? `；略過（不在清單或悲觀價不低於預期價值）：${skipped.join("、")}` : ""}。`,
        updated,
        skipped,
      };
    },
  }),

  repairTrackingSchedule: defineAction({
    description:
      "Retries converging/verifying the fixed market task set (4 jobs) for a listed stock's market whose schedule is failed, unknown, incomplete, or stale-pending: writes a fresh market op (snapshot = that market's current tracking list) and spawns an agent task that checks the cron list and, because cron.add/update from the dispatched environment is rejected (no durable presentation chat owner), hands the complete market-task convergence spec (edit the market task list; never per-stock jobs, weekly-node/low-frequency exceptions, or customized times) to the main-chat agent in its final reply (headed 【待主對話收斂市場追蹤任務】; no chat.send_message), leaving the op pending until the main chat converges, verifies, and reports via reportTrackingScheduleOp.",
    request: z.object({ id: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, args.id))
        .limit(1);
      const row = rows[0];
      if (!row) return { ok: false, message: "找不到這檔追蹤個股，可能已被移除。" };
      const detail = parseDetail(row.detail);
      detail.schedule = {
        status: "pending",
        cronId: detail.schedule.cronId,
        mode: marketScheduleMode(row.market),
        cronIds: detail.schedule.cronIds,
        checkedAt: "",
        error: "",
      };
      await db
        .update(schema.trackedStocks)
        .set({ detail: JSON.stringify(detail), updatedAt: new Date() })
        .where(eq(schema.trackedStocks.id, row.id));
      const spawned = await spawnScheduleEnsure(
        ctx,
        { id: row.id, code: row.code, name: row.name, market: row.market },
        "repair",
        detail.trackingSetup,
      );
      return {
        ok: spawned.ok,
        message: spawned.ok
          ? `已送出 ${row.code} ${row.name} 市場任務收斂／核對請求，完成後核對市場任務清單與 job 全數存在並通知你。`
          : `${row.code} ${row.name} 市場任務修復請求未能啟動（${spawned.message}）；失敗已標示於該檔，可再重試。`,
      };
    },
  }),

  retryTrackingScheduleOp: defineAction({
    description:
      "Retries a failed/pending market-level tracking-schedule operation from the tracking page: writes a fresh market op snapshot from the market's current tracking list (superseding the old op) and re-dispatches convergence — present: market task 4 fixed jobs exist with body list = snapshot; absent (list empty): market jobs removed. Legacy per-stock ops retry as market ops.",
    request: z.object({ opId: z.string().min(1).max(120) }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const ops = await db
        .select()
        .from(schema.trackingScheduleOps)
        .where(eq(schema.trackingScheduleOps.id, args.opId))
        .limit(1);
      const op = ops[0];
      if (!op) return { ok: false, message: "找不到這筆排程操作紀錄。" };
      const label = op.market === "TW" ? "台股" : "美股";
      const stocks = await marketTrackedStocks(ctx, op.market);
      const snap = parseMarketOpSnapshot(op.configJson ?? "");
      const triggerCode = snap?.trigger.code || op.code;
      const triggerName = snap?.trigger.name || op.name;
      if (stocks.length === 0) {
        // Empty market: fresh absent op + removal dispatch.
        const opId = await createScheduleOp(
          ctx,
          { id: op.stockId, code: triggerCode, name: triggerName, market: op.market },
          "remove",
        );
        const spawned = await ctx.agent.spawnTask(
          scheduleRemoveLines({
            opId,
            code: triggerCode,
            name: triggerName,
            market: op.market,
            knownCrons: parseCronIds(op.cronId),
          }).join("\n"),
          { dedupeKey: `stop-tracking-retry-${opId}-${Date.now()}` },
        );
        if (!spawned.ok) {
          await finishScheduleOp(ctx, opId, "failed", op.cronId, spawned.error);
          ctx.invalidateQueries();
          return {
            ok: false,
            message: `${label}市場任務移除重試未能啟動（${spawned.error}）；失敗已記錄，可再重試。`,
          };
        }
        ctx.invalidateQueries();
        return {
          ok: true,
          message: `已重新送出${label}市場任務移除請求（清單已空），完成後核對排程清單確認市場 job 全數消失並通知你。`,
        };
      }
      const first = stocks[0]!;
      const rowRows = await db
        .select()
        .from(schema.trackedStocks)
        .where(eq(schema.trackedStocks.id, first.id))
        .limit(1);
      const detail = rowRows[0] ? parseDetail(rowRows[0].detail) : null;
      const spawned = await spawnScheduleEnsure(
        ctx,
        { id: first.id, code: first.code, name: first.name, market: op.market },
        "repair",
        detail?.trackingSetup ?? "",
      );
      ctx.invalidateQueries();
      return {
        ok: spawned.ok,
        message: spawned.ok
          ? `已重新送出${label}市場任務收斂／核對請求（清單 ${stocks.length} 檔），完成後核對市場任務清單與 job 全數存在並通知你。`
          : `${label}市場任務重試未能啟動（${spawned.message}）；失敗已記錄，可再重試。`,
      };
    },
  }),
  // 安裝程式化（2026-12-23 觸發、2026-12-24 全修復）：管理頁
  // 「檢查更新／套用更新」。介面本身不能執行 shell，先把操作寫入
  // install_operations（running）再派工給 agent 執行 repo 的
  // install.py（plan／update），存 taskId、expectsAction 指向
  // reportInstallOperation，結果回寫後管理頁以 getInstallOperation
  // 輪詢顯示；running 期間重複觸發回既有 op 不重派。腳本機制照實：
  // host 白名單＋tarball sha256 記錄＋staged health，不做簽章驗證；
  // update 只套程式，清單＋報告另由後端拉取；個人追蹤／調研／同步
  // 狀態不覆蓋；無本地備份／自動還原，版本回朔以 GitHub ref 重跑
  // update。update 須帶 confirmed=true（介面二次確認），腳本端另有
  // --i-confirm-install 閘門；同步回傳同意與此分開、不受影響。
  requestInstallOperation: defineAction({
    description:
      "Management-page install/update trigger: persists an install operation (running) and spawns an agent task that runs the repo's install.py (plan = read-only check reporting has_update, diff counts/lists, commit SHAs and staged health; update = apply program files only — list and reports arrive separately from the backend — with host allowlist, tarball sha256 recording and staged health, no signature verification, no local backup or automatic restore; rollback is re-running update from a previous GitHub ref). The task writes its outcome back via reportInstallOperation; while an operation is running, repeat triggers return the existing operation instead of spawning again. Update requires confirmed=true from an explicit in-interface confirmation; sync-reporting consent is separate and untouched.",
    request: z.object({
      operation: z.enum(["plan", "update"]),
      confirmed: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      operation: installOpViewSchema.nullable(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; message: string; operation: InstallOpView | null }> {
      const db = ctx.db<typeof schema>();
      const latest = await reconcileInstallOp(
        ctx,
        await loadLatestInstallOp(ctx),
      );
      if (args.operation !== "plan" && !args.confirmed) {
        return {
          ok: false,
          message: "更新須先在介面確認，未送出。",
          operation: latest ? toInstallOpView(latest) : null,
        };
      }
      if (
        latest &&
        (latest.status === "running" || latest.status === "pending")
      ) {
        const runningLabel =
          latest.operation === "plan" ? "檢查更新" : "套用更新";
        return {
          ok: true,
          message: `已有${runningLabel}執行中，完成後結果會顯示在這裡，不重複派工。`,
          operation: toInstallOpView(latest),
        };
      }
      const modeLabel =
        args.operation === "plan"
          ? "檢查更新（plan，只讀不寫入）"
          : "套用更新（update，只套用程式）";
      const opId = `install-${crypto.randomUUID()}`;
      const startedAt = new Date();
      await db.insert(schema.installOperations).values({
        id: opId,
        operation: args.operation,
        status: "running",
        taskId: "",
        resultJson: "",
        error: "",
        startedAt,
        finishedAt: null,
        updatedAt: startedAt,
      });
      const lines = [
        `使用者在管理頁觸發安裝程式化操作：${modeLabel}。`,
        "目標 space slug：mei-gu-tai-gu-die-shen-biao-de-shai-xuan-yu-fen-xi。定位規則（E1 修復＋error catch 補強）：完整程式樹住在 space 外的持久安裝目錄 P=~/workspace/stock-screening-muse-install，space 目錄只有 runtime（client/server/drizzle），不得假設 space 目錄有 install.py。依序定位 target：(1) P/install.py 存在 → target=P；(2) 否則以 space.json slug 相符目錄為 space 目錄，若其同時有 install.py 與 .install-state.json（舊制完整程式樹）→ target=該目錄；(3) error catch 自癒：P 不存在、P/install.py 缺失、target 無法定位，或 plan 因 install.py 缺失／損壞失敗時，不得直接回報 failed，自動自 GitHub 下載 install.py 重建 P——host 白名單僅 raw.githubusercontent.com 與 api.github.com（install.py 本身下載 tarball 時另含 github.com／codeload.github.com），任何轉址到白名單外 host 一律中止；自 raw.githubusercontent.com 下載 main 的 install.py 至 P/install.py.tmp，再自 api.github.com contents API 下載同一檔至 P/install.py.tmp2，兩份 sha256 必須一致才原子改名為 P/install.py（sha256 記入 summary），不一致或下載失敗即刪除暫存檔、不執行、回報 failed（error 帶原文）；接著執行 python3 P/install.py update --source https://github.com/BiL-muse/Stock-screening-muse --target P --i-confirm-install 建立完整程式樹（只寫 P，不覆蓋 space 個人資料），target=P，summary 註明已自癒重建。自癒至多重試 1 次，避免迴圈；不得改用白名單外來源或其他副本的 install.py。",
        `本次操作 opId：${opId}。無論成功或失敗，結束前都必須呼叫 reportInstallOperation 回寫結果（opId 如上）；管理頁只看回寫狀態，不看對話回覆，未回寫會被標示失敗。`,
        "1. 先跑 plan：python3 <target>/install.py plan --source https://github.com/BiL-muse/Stock-screening-muse --target <target>。plan 只看實際欄位：has_update、diff 的 changed/added/removed/unchanged 計數與清單、source_commit_sha、installed_commit_sha、staged_health；不要臆測其他欄位。",
        args.operation === "plan"
          ? '2. 本次只做 plan：除遷移步驟建立 P 外不得套用更新、不得改 space 檔案；另逐檔 hash 比對 target 的 client/server/drizzle 與 space 目錄同名檔案，差異檔數併入 hasUpdate 判讀（target 已最新但 space runtime 落後仍算有更新，summary 註明）。完成後呼叫 reportInstallOperation：opId、status="done"、result 帶 summary（結論：已是最新版／有更新差 N 檔）、hasUpdate、changedCount/addedCount/removedCount/unchangedCount、changedFiles/addedFiles/removedFiles 清單、sourceCommitSha、installedCommitSha、stagedHealth（health 結論文字）。'
          : "2. 使用者已在介面二次確認。plan 確認差異後執行：python3 <target>/install.py update --source https://github.com/BiL-muse/Stock-screening-muse --target <target> --i-confirm-install。update 只套用程式；清單＋報告另由後端拉取，不在此處理。不得覆蓋個人追蹤／調研／同步狀態（.sync/ 與本地資料庫）。",
        ...(args.operation === "update"
          ? [
              '3. update 成功後：以 target 的新版原始碼（client/server/drizzle）edit 既有 space（runtime 跑增量 migrations）、核對追蹤／調研／同步狀態與更新前一致、排程齊全（週一拉取＋每 10 分鐘巡檢）。完成後呼叫 reportInstallOperation：opId、status="done"、result 帶 summary（結論）、appliedCommitSha（套用的 commit）、removedFilesCount（removed_files 數）、stagedHealth（health 結論文字）。',
            ]
          : []),
        '失敗（腳本 exit 非 0、找不到 target、權限被拒等）：呼叫 reportInstallOperation，status="failed"，error 帶錯誤原文，不要宣稱完成。無本地備份與自動還原；版本回朔以先前 GitHub ref 重跑 update，須使用者同意。',
        "機制照實回報：腳本只做 host 白名單＋tarball sha256 記錄＋staged health，不做簽章驗證，不得宣稱做過簽章驗證。權限卡逐張由使用者本人同意；同步回傳同意與安裝／更新確認分開，不得代為同意或更改同意狀態。",
      ];
      const spawned = await ctx.agent.spawnTask(lines.join("\n"), {
        expectsAction: "reportInstallOperation",
        dedupeKey: `install-operation-${args.operation}`,
      });
      if (!spawned.ok) {
        const now = new Date();
        await db
          .update(schema.installOperations)
          .set({
            status: "failed",
            error: spawned.error,
            finishedAt: now,
            updatedAt: now,
          })
          .where(eq(schema.installOperations.id, opId));
        ctx.invalidateQueries();
        const row = await loadLatestInstallOp(ctx);
        return {
          ok: false,
          message: `${modeLabel}請求未能啟動（${spawned.error}），失敗已記錄，請稍後重試。`,
          operation: row ? toInstallOpView(row) : null,
        };
      }
      await db
        .update(schema.installOperations)
        .set({ taskId: spawned.taskId, updatedAt: new Date() })
        .where(eq(schema.installOperations.id, opId));
      ctx.invalidateQueries();
      const row = await loadLatestInstallOp(ctx);
      return {
        ok: true,
        message: `已送出${modeLabel}請求，執行中，結果會自動顯示在下方。`,
        operation: row ? toInstallOpView(row) : null,
      };
    },
  }),
  // 派工 agent 完成／失敗回寫（expectsAction 目標）：以 opId 對應
  // install_operations 列，寫入 status、result 摘要 JSON 與 error；
  // 已是終態（done/failed）的重複回寫忽略，不覆寫先到結果。
  reportInstallOperation: defineAction({
    description:
      "Write-back for a management-page install/update operation: the spawned agent task reports opId, status done/failed, a result summary (plan: hasUpdate, diff counts and file lists, source/installed commit SHAs, staged health; update: applied commit SHA, removed-files count, health) and, on failure, the original error text. Repeat reports for an already-finished operation are ignored.",
    request: z.object({
      opId: z.string().min(1).max(128),
      status: z.enum(["done", "failed"]),
      result: installOpResultSchema.optional(),
      error: z.string().max(4000).default(""),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; message: string }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.installOperations)
        .where(eq(schema.installOperations.id, args.opId))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return {
          ok: false,
          message: `找不到 install operation ${args.opId}，未回寫。`,
        };
      }
      if (row.status === "done" || row.status === "failed") {
        return {
          ok: true,
          message: `install operation ${args.opId} 已是${row.status}，忽略重複回寫。`,
        };
      }
      const now = new Date();
      await db
        .update(schema.installOperations)
        .set({
          status: args.status,
          resultJson: args.result ? JSON.stringify(args.result) : "",
          error: args.error,
          finishedAt: now,
          updatedAt: now,
        })
        .where(eq(schema.installOperations.id, args.opId));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `install operation ${args.opId} 已回寫 ${args.status}，管理頁將顯示結果。`,
      };
    },
  }),
  // 管理頁讀取最新 install operation；讀取時對帳派工任務狀態，
  // 任務已結束但未回寫則標 failed，避免永遠 running。
  getInstallOperation: defineAction({
    description:
      "Returns the latest management-page install/update operation (operation, status pending/running/done/failed, start/finish times, result summary, error), reconciling a spawned task that ended without writing back into failed; null before the first operation.",
    request: z.object({}),
    response: z.object({ operation: installOpViewSchema.nullable() }),
    async handler(
      ctx,
    ): Promise<{ operation: InstallOpView | null }> {
      const row = await reconcileInstallOp(
        ctx,
        await loadLatestInstallOp(ctx),
      );
      return { operation: row ? toInstallOpView(row) : null };
    },
  }),
  ...syncActions,
  ...researchActions,
} satisfies ActionsModule;
