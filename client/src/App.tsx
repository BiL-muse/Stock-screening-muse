import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import {
flushUiState,
getSavedScroll,
saveScroll,
usePersistedState,
useUiStateReady,
} from "./uiState";
import {
DEFAULT_ANALYSIS_CONDITIONS,
InlineAddAnalysis,
ScheduleMaintenanceSection,
TrackingView,
type InlineAnalysisStock,
} from "./Tracking";
import {
ExportPdfButton,
pdfDateStamp,
pdfTodayLabel,
type PdfBlock,
type PdfDocumentSpec,
type PdfTone,
} from "./pdf";
import {
ResearchBadge,
ResearchView,
ResearchWorkspace,
type ResearchState,
} from "./Research";
import {
featuredKey,
mergeFeaturedWithTracking,
type FeaturedSnapshot,
type FeaturedSnapshotView,
type FeaturedStockView,
} from "./featured";
import { SyncConsentGate, SyncSettingsSection, useSyncStatus } from "./Sync";
import { UniverseJoinStatus, useUniverseJoinGate } from "./universeJoin";

// ---------------------------------------------------------------------------
// Bundled research snapshot (2026-12-16): full universe of 721 stocks for
// instant re-screening (original US S&P 500 ∪ Nasdaq-100 / Taiwan top-200
// plus tracked stocks PATH/U/6209 marked source="tracking" internally) plus
// 23 deep analyses (initial 20 + the three tracked stocks' critiques).
// Pending stocks are
// deep-analyzed gradually by a scheduled queue that writes results back
// through saveScreeningAnalysis;
// a stored analysis overrides the bundled one for the same stock. Settings
// (step-1 conditions, step-2 dimensions) persist server-side through actions.
// ---------------------------------------------------------------------------

interface Stock {
  code: string;
  ticker: string;
  name: string;
  market: "US" | "TW";
  industry: string;
  // Internal filtering/management field only — never shown as a
  // source label （不顯示官方／加入來源標示）: "tracking" = in the
  // universe via the tracking list, "joined" = joined via
  // joinUniverse （加入母體）; absent = original universe.
  source?: "tracking" | "joined";
  sub_industry?: string | null;
  indices?: string[];
  listing?: string;
  mktcap_rank?: number;
  market_cap_yi_twd?: number;
  price: number;
  price_date: string;
  // Set only by the tracked-stock daily latest-close overlay in the
  // universe memo: price/price_date then hold the newer-dated latest
  // close (display + price sort + dist-from-low stay consistent),
  // never a live quote. Absent for non-tracked snapshot rows.
  price_is_latest_close?: boolean;
  price_source?: string;
  max_drawdown_3m_pct: number;
  dd_high_date: string;
  dd_high_price: number;
  dd_low_date: string;
  dd_low_price: number;
  low_6m: number;
  low_6m_date: string;
  dist_from_6m_low_pct: number;
  // Technical indicators computed by the weekly refresh; absent on the
  // bundled 2026-12-16 baseline (technical conditions stay pending then).
  indicators?: StockIndicators | null;
}

interface StockIndicators {
  indicator_date: string;
  rsi14?: number | null;
  macd_diff?: number | null;
  macd_signal?: number | null;
  macd_hist?: number | null;
  macd_hist_pct?: number | null;
  kd_k?: number | null;
  kd_d?: number | null;
  ma20?: number | null;
  ma60?: number | null;
  ma200?: number | null;
  bias_ma20_pct?: number | null;
  bias_ma60_pct?: number | null;
  bias_ma200_pct?: number | null;
  ma_alignment?: "bullish" | "bearish" | "tangled" | null;
  bollinger_pct_b?: number | null;
  bollinger_dist_lower_pct?: number | null;
  atr14?: number | null;
  atr_pct?: number | null;
  volume_ratio?: number | null;
  high_52w?: number | null;
  low_52w?: number | null;
  drawdown_52w_pct?: number | null;
  dist_52w_low_pct?: number | null;
  relative_strength_3m_pp?: number | null;
}

interface Metric {
  period: string;
  revenue: string;
  gross_margin_pct?: number | null;
  operating_margin_pct?: number | null;
  eps: string;
  fcf?: string | null;
  ocf?: string | null;
  note?: string;
}

interface Analysis {
  code: string;
  name?: string;
  market: "US" | "TW";
  industry?: string;
  // Absent on the bundled initial twenty; set on scheduled-queue writes
  // and on the tracked stocks' mounted critiques.
  analysis_date?: string;
  // "tracking" = the stock's existing tracking critique mounted on its
  // screening page (PATH/U/6209), not a queue deep analysis.
  analysis_origin?: "tracking";
  // 投資屬性標籤 (fixed vocabulary, 2–3 per stock) written with the
  // analysis; absent on older writes, then rule-derived from the text.
  investment_tags?: string[];
  // Per-tag classification basis （一句，引用分析中的具體事實） written with
  // the analysis; absent on older writes, then extracted from the text.
  investment_tag_basis?: { tag: string; basis: string }[];
  // Content for custom dimensions from 管理頁， keyed by dimension name.
  dimension_contents?: { name: string; content: string }[];
  financials_1y: { summary: string; metrics: Metric[] };
  earnings_calls: {
    date: string;
    key_messages: string[] | string;
    source_url?: string;
  }[];
  industry_cycle: string;
  product_positioning_rd: string;
  operating_strategy: string;
  challenges: string[];
  opportunities: string[];
  key_verification_indicators: string[];
  sources: { title: string; url: string; date?: string }[];
}

// Baseline list/report content is server-side only (2026-12-22): it
// arrives through the consent-gated getScreening / getFeatured /
// getScreeningAnalysis actions, never in this bundle, so unconsented
// installs cannot extract it from the delivered JavaScript.
const stockKey = (s: Stock) => `${s.market}:${s.code}`;

// Meta of the universe currently displayed: the bundled 2026-12-16 baseline
// until the first weekly refresh writes a newer snapshot to the server.
interface DisplayMeta {
  generated: string;
  price_dates: { US: string; TW: string };
  universe?: { US: string; TW: string };
  sources?: string[];
}

// ---------------------------------------------------------------------------
// v19 精選 snapshot (bundled 2026-12-18 baseline; a newer computation saved
// through saveFeaturedSnapshot overrides it via getFeatured). Degraded
// four-dimension version: the divergence dimension is disabled because
// consensus EPS history is not available from free sources, so weights are
// relative drawdown 18.75 / valuation 25 / quality 31.25 / risk 25.
// Grades: A = both screening conditions + drawdown >40% + relative weakness
// <-10pp + industry-relative <-5pp + rough quality gate pass; B = not A but
// either condition and (drawdown >20% or relative weakness <-15pp).
// Tracked stocks are shown in their own section, never ranked. The
// snapshot's is_tracking / risk_reward / next_verification are frozen at
// computation time; mergeFeaturedWithTracking (./featured) overlays the
// live tracking list on every render so tracking adds/removals reflect
// immediately (e.g. 群創 joined tracking after the 2026-12-18 computation
// and must leave the TW A ranking for the tracked section, with its
// 風報比 from the tracking record, not 未估值）. Research tool, not
// investment advice; grades/scores are unvalidated.
// ---------------------------------------------------------------------------

const EMPTY_FEATURED: FeaturedSnapshot = {
  meta: {
    version: "v19",
    disclaimer: "研究工具，不是買賣建議。",
    degraded_reason: "",
    weights_pct: {
      relative_drawdown: 18.75,
      valuation: 25,
      quality: 31.25,
      risk: 25,
    },
    generated_at_taipei: "",
    base_dates: { US: "—", TW: "—" },
    base_date_note: "",
    score_coverage_pct: 0,
    score_incomplete_n: 0,
    gaps: [],
  },
  summary: {
    US: { universe_n: 0, grade_counts: { A: 0, B: 0, "未達": 0 } },
    TW: { universe_n: 0, grade_counts: { A: 0, B: 0, "未達": 0 } },
  },
  stocks: [],
};

const FEATURED_DIMENSIONS: {
  key: keyof FeaturedStockView["score_components"];
  label: string;
  weight: number;
}[] = [
  { key: "relative_drawdown", label: "相對回撤", weight: 18.75 },
  { key: "valuation", label: "估值", weight: 25 },
  { key: "quality", label: "品質", weight: 31.25 },
  { key: "risk", label: "風險", weight: 25 },
];

type Settings = NonNullable<ApiResponse<typeof api, "getSettings">["settings"]>;
type Step1 = Settings["step1"];
type CustomCondition = Step1["custom"][number];
type Dimension = Settings["step2"]["dimensions"][number];

// 投資屬性維度描述（分析維度說明）：固定 12 類詞彙與判讀標準，
// 與下方標籤分類邏輯及排程寫入的 investment_tags 完全一致；改詞彙須
// 同步此描述（server/src/actions.ts 有同一份常數，修改須同步）。
const INVESTMENT_TAG_DIMENSION_NOTE =
  "依深度分析事實分類，每檔 2–3 個標籤、每標籤附一句分類依據（引用具體事實），顯示於精選（每檔最多 3 個代表標籤）、篩選清單（每檔最多 3 個代表標籤）與個股頁（全部標籤附依據）、可依標籤多選篩選；排程分析以 investment_tags＋investment_tag_basis 寫入。固定 12 類與判讀標準：成長型＝營收年增／季增雙位數、毛利率擴張或指引上修；價值型＝估值偏低（低本益比／淨值折價）且現金流穩定；景氣循環型＝獲利受景氣、供需、報價、信用或利率週期位置驅動；轉機修復型＝虧損收窄、轉盈、重組或低谷回升；現金牛型＝自由現金流持續為正／充沛、淨現金或大規模回購；股息型＝穩定現金股利／配息與殖利率；題材敘事型＝股價與論點主要由題材、敘事或加密資產等想像空間驅動；高波動型＝股價／獲利波動劇烈或公允價值變動主導損益；客戶集中風險＝單一／少數客戶占營收高（約三成以上）或單一合約集中；槓桿/現金流風險＝自由現金流為負、高負債／槓桿、股權稀釋或再融資壓力；估值偏高＝本益比／市銷率明顯偏高、估值容錯低；基本面穩健＝高毛利率與正營業利益率、龍頭市占／護城河、獲利穩定。詞彙與判讀標準與介面分類邏輯及 investment_tags 完全一致，改詞彙須同步此描述。研究分類，不是買賣建議。";

const DEFAULT_SETTINGS: Settings = {
  step1: {
    cond1Enabled: true,
    drawdownThresholdPct: 30,
    drawdownWindowDays: 92,
    cond2Enabled: true,
    lowWindowDays: 183,
    lowRecencyDays: 30,
    distFromLowPct: 5,
    combine: "any",
    custom: [],
  },
  step2: {
    dimensions: [
      { id: "d-financials", key: "financials", name: "過去一年財報趨勢", note: "營收、毛利率、營業利益率、EPS、現金流的季度變化", enabled: true },
      { id: "d-calls", key: "earningsCalls", name: "法說會關鍵訊息", note: "電話會議／法說會的管理層說法與指引", enabled: true },
      { id: "d-cycle", key: "industryCycle", name: "產業週期", note: "產業所處週期位置與供需變化", enabled: true },
      { id: "d-product", key: "productPositioning", name: "產品定位／研發策略", note: "現有產品市場定位與研發方向", enabled: true },
      { id: "d-ops", key: "operatingStrategy", name: "營運策略", note: "擴產、資本配置、成本與組織策略", enabled: true },
      { id: "d-challenges", key: "challenges", name: "現在的處境（挑戰）", note: "", enabled: true },
      { id: "d-opportunities", key: "opportunities", name: "未來的展望（機會）", note: "", enabled: true },
      { id: "d-verification", key: "verification", name: "關鍵驗證指標", note: "下一個財報／事件要看什麼數字才算論點成立或破裂", enabled: true },
      { id: "d-investment-tags", key: "investmentTags", name: "投資屬性", note: INVESTMENT_TAG_DIMENSION_NOTE, enabled: true },
    ],
    analysis: DEFAULT_ANALYSIS_CONDITIONS,
  },
};

// ---------------------------------------------------------------------------
// Screening logic — mirrors the research口徑; defaults reproduce the original
// 375 matches exactly (373 original + tracked additions PATH/6209;
// Unity joined the universe but matches neither condition).
// ---------------------------------------------------------------------------

function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00`).getTime();
  const b = new Date(`${to}T00:00:00`).getTime();
  return Math.round((b - a) / 86400000);
}

interface EvalResult {
  cond1: boolean;
  cond2: boolean;
  lowAgeDays: number;
  pass: boolean;
}

type CustomField = CustomCondition["field"];

const TECHNICAL_FIELD_SET = new Set<CustomField>([
  "rsi14", "macdHist", "macdHistPct", "macdDiff", "kdK", "kdD",
  "biasMa20", "biasMa60", "biasMa200", "maAlignment",
  "bollingerPctB", "bollingerDistLower", "atrPct", "volumeRatio",
  "drawdown52w", "dist52wLow", "relativeStrength3m",
]);

const isTechnicalField = (field: CustomField) => TECHNICAL_FIELD_SET.has(field);

// Technical conditions only take effect once at least half the universe
// carries indicator data (the bundled baseline has none); until then they
// are saved but pending, and the list is not re-screened on invented values.
function indicatorsReady(universe: Stock[]): boolean {
  if (universe.length === 0) return false;
  const withIndicators = universe.filter(
    (s) => s.indicators && s.indicators.rsi14 != null,
  ).length;
  return withIndicators / universe.length >= 0.5;
}

function customFieldValue(s: Stock, field: CustomField): number | null {
  const ind = s.indicators;
  switch (field) {
    case "drawdownAbs":
      return Math.abs(s.max_drawdown_3m_pct);
    case "distFromLow":
      return s.dist_from_6m_low_pct;
    case "price":
      return s.price;
    case "lowAgeDays":
      return daysBetween(s.low_6m_date, s.price_date);
    case "ddLowAgeDays":
      return daysBetween(s.dd_low_date, s.price_date);
    case "mktcapRank":
      return s.mktcap_rank ?? null;
    case "rsi14":
      return ind?.rsi14 ?? null;
    case "macdHist":
      return ind?.macd_hist ?? null;
    case "macdHistPct":
      return ind?.macd_hist_pct ?? null;
    case "macdDiff":
      return ind?.macd_diff ?? null;
    case "kdK":
      return ind?.kd_k ?? null;
    case "kdD":
      return ind?.kd_d ?? null;
    case "biasMa20":
      return ind?.bias_ma20_pct ?? null;
    case "biasMa60":
      return ind?.bias_ma60_pct ?? null;
    case "biasMa200":
      return ind?.bias_ma200_pct ?? null;
    case "maAlignment":
      return null;
    case "bollingerPctB":
      return ind?.bollinger_pct_b ?? null;
    case "bollingerDistLower":
      return ind?.bollinger_dist_lower_pct ?? null;
    case "atrPct":
      return ind?.atr_pct ?? null;
    case "volumeRatio":
      return ind?.volume_ratio ?? null;
    case "drawdown52w":
      return ind?.drawdown_52w_pct ?? null;
    case "dist52wLow":
      return ind?.dist_52w_low_pct ?? null;
    case "relativeStrength3m":
      return ind?.relative_strength_3m_pp ?? null;
  }
}

function conditionPasses(s: Stock, c: CustomCondition): boolean {
  if (c.field === "maAlignment") {
    return (s.indicators?.ma_alignment ?? null) === (c.textValue ?? null);
  }
  const v = customFieldValue(s, c.field);
  if (v === null) return false;
  switch (c.op) {
    case "gte":
      return v >= c.value;
    case "lte":
      return v <= c.value;
    case "gt":
      return v > c.value;
    case "lt":
      return v < c.value;
    case "between": {
      const hi = c.value2 ?? c.value;
      return v >= Math.min(c.value, hi) && v <= Math.max(c.value, hi);
    }
    case "eq":
      return Math.abs(v - c.value) <= 0.01;
  }
}

function evalStock(
  s: Stock,
  step1: Step1,
  indicatorsAvailable = true,
): EvalResult {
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
      // Pending until a refresh computes real indicator values.
      if (isTechnicalField(c.field) && !indicatorsAvailable) continue;
      if (!conditionPasses(s, c)) {
        pass = false;
        break;
      }
    }
  }
  return { cond1, cond2, lowAgeDays, pass };
}

const ALIGNMENT_LABELS: Record<NonNullable<CustomCondition["textValue"]>, string> = {
  bullish: "多頭排列",
  bearish: "空頭排列",
  tangled: "均線糾結",
};

function fmtPrice(n: number): string {
  return n.toLocaleString("zh-TW", {
    minimumFractionDigits: n < 10 ? 2 : n < 100 ? 2 : 1,
    maximumFractionDigits: 2,
  });
}

function fmtTaipei(iso: string): string {
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

function Toggle(props: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm font-medium">
      <input
        type="checkbox"
        aria-label={props.label}
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
        className="h-5 w-5 accent-[#14181f]"
      />
      {props.label}
    </label>
  );
}

function Badge(props: {
  tone: "down" | "teal" | "amber" | "plain" | "new";
  children: string;
}) {
  const cls =
    props.tone === "down"
      ? "bg-[var(--down-bg)] text-[var(--down)]"
      : props.tone === "teal"
        ? "bg-[var(--teal-bg)] text-[var(--teal)]"
        : props.tone === "amber"
          ? "bg-[var(--amber-bg)] text-[var(--amber)]"
          : props.tone === "new"
            ? "bg-[var(--accent)] font-bold tracking-wide text-[var(--on-accent)]"
            : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return (
    <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${cls}`}>
      {props.children}
    </span>
  );
}

// Report freshness (2026-12-22): 待分析 = no report yet; 已過期 = report
// exists but its analysis_date is more than 28 days before the current
// list base date; otherwise 已分析. The three states are labelled
// distinctly everywhere a report status shows.
type ReportFreshness = "pending" | "stale" | "done";
function reportFreshness(
  analysisDate: string | undefined,
  baseDate: string,
): ReportFreshness {
  if (!analysisDate) return "pending";
  const [y = 1970, m = 1, d = 1] = baseDate.split("-").map(Number);
  const cutoff = new Date(Date.UTC(y, m - 1, d) - 28 * 86400000)
    .toISOString()
    .slice(0, 10);
  return analysisDate < cutoff ? "stale" : "done";
}
function FreshnessBadge(props: {
  freshness: ReportFreshness;
  analysisDate?: string;
}) {
  return props.freshness === "pending" ? (
    <Badge tone="amber">○ 待分析</Badge>
  ) : props.freshness === "stale" ? (
    <Badge tone="down">
      {`◐ 已過期${props.analysisDate ? `（${props.analysisDate}）` : ""}`}
    </Badge>
  ) : (
    <Badge tone="teal">✓ 已分析</Badge>
  );
}

// Empty state for 精選 / 篩選清單 on installs without list access
// (unconsented and not locally locked): no list or report content is
// shown, only the path to consent. Tracking / research stay usable.
function ListAccessEmpty(props: {
  title: string;
  onGoManagement: () => void;
}) {
  return (
    <section
      aria-label={`${props.title}需同意同步`}
      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <h2 className="text-xl font-bold">{props.title}</h2>
      <p className="mt-2 text-sm leading-6">
        同意資料同步後，才可取得每週更新的篩選清單、精選清單與分析報告。
        未同意期間此頁不顯示清單與報告，也無法新增追蹤/調研（既有紀錄仍可查看）。
      </p>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        同意後開啟介面會自動檢查最新清單，失敗時保留目前清單。
      </p>
      <button
        type="button"
        onClick={props.onGoManagement}
        className="mt-3 min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
      >
        前往管理頁開啟同步
      </button>
    </section>
  );
}

// ---------------------------------------------------------------------------
// 投資屬性標籤：依深度分析結果分類（固定詞彙、每檔已分析個股 2–3 個，
// 每個標籤附一句分類依據），顯示在篩選清單每列與個股頁（標題下方醒目
// 區塊，標籤與清單一致），並可多選篩選。排程寫入的分析附
// investment_tags 與 investment_tag_basis；舊格式（含打包的初始 20 檔）
// 以與伺服器相同的一套規則依分析文字推導並擷取依據句
// （server/src/actions.ts 同名邏輯，修改須同步），證據較弱時以最新一期
// 財報事實為依據補齊至 2 個，不留空白。待分析個股頁顯示「待分析，尚無
// 投資屬性」。研究分類，不是買賣建議。
// 顏色：正向 teal、中性 plain／amber、風險 down。
// ---------------------------------------------------------------------------

const INVESTMENT_TAG_META: {
  tag: string;
  tone: "teal" | "plain" | "amber" | "down";
}[] = [
  { tag: "成長型", tone: "teal" },
  { tag: "價值型", tone: "teal" },
  { tag: "景氣循環型", tone: "plain" },
  { tag: "轉機修復型", tone: "teal" },
  { tag: "現金牛型", tone: "teal" },
  { tag: "股息型", tone: "teal" },
  { tag: "題材敘事型", tone: "amber" },
  { tag: "高波動型", tone: "amber" },
  { tag: "客戶集中風險", tone: "down" },
  { tag: "槓桿/現金流風險", tone: "down" },
  { tag: "估值偏高", tone: "down" },
  { tag: "基本面穩健", tone: "teal" },
];
const INVESTMENT_TAG_TONE = new Map(
  INVESTMENT_TAG_META.map((m) => [m.tag, m.tone]),
);

type TagName = string;
const TAG_LIST: TagName[] = INVESTMENT_TAG_META.map((m) => m.tag);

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

function tagSections(a: Analysis): Record<TagSection, string> {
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
function latestFactLine(a: Analysis): string {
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
  a: Analysis,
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
    `分析未直接提供${TAG_MISSING_EVIDENCE[tag] ?? "分類關鍵"}證據，暫依最新一期${latestFactLine(a)}歸類為${tag}。`,
  );
  return out;
}

// Pick a distinct basis per tag where distinct evidence exists.
function pickTagBasis(
  a: Analysis,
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
  a: Analysis,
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
function deriveInvestmentTagBasis(a: Analysis): TagBasis[] {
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
function resolveInvestmentTagBasis(a: Analysis): TagBasis[] {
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

function resolveInvestmentTags(a: Analysis): TagName[] {
  return resolveInvestmentTagBasis(a).map((x) => x.tag);
}

// 代表投資屬性標籤 on list rows （精選與篩選清單）: at most 3 of the
// stock's 2–3 classified tags; the stock page shows all with basis.
const REPRESENTATIVE_TAG_LIMIT = 3;

function InvestmentTagBadges(props: { tags: string[]; limit?: number }) {
  return (
    <>
      {props.tags.slice(0, props.limit ?? props.tags.length).map((tag) => (
        <Badge key={tag} tone={INVESTMENT_TAG_TONE.get(tag) ?? "plain"}>
          {tag}
        </Badge>
      ))}
    </>
  );
}

// Tag badges with one basis sentence each; shared by the stock-page
// 投資屬性 block and the 投資屬性 analysis dimension so both agree.
function InvestmentTagBasisList(props: { analysis: Analysis }) {
  return (
    <ul className="space-y-1.5 text-sm leading-6">
      {resolveInvestmentTagBasis(props.analysis).map(({ tag, basis }) => (
        <li key={tag} className="flex flex-wrap items-baseline gap-x-2">
          <Badge tone={INVESTMENT_TAG_TONE.get(tag) ?? "plain"}>{tag}</Badge>
          <span className="min-w-0 flex-1">{basis}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Stock detail (step-2 analysis)
// ---------------------------------------------------------------------------

function PricePath({ stock }: { stock: Stock }) {
  // Position of low / current price within the drawdown high→low range.
  const high = stock.dd_high_price;
  const low = Math.min(stock.dd_low_price, stock.low_6m);
  const span = high - low || 1;
  const lowPct = ((stock.dd_low_price - low) / span) * 100;
  const curPct = Math.max(0, Math.min(100, ((stock.price - low) / span) * 100));
  return (
    <div className="rounded-lg border border-[var(--border)] p-3">
      <div className="relative mx-1 mt-5 h-2 rounded bg-[var(--surface-alt)]">
        <div
          className="absolute top-0 h-2 rounded bg-[var(--down)] opacity-35"
          style={{ left: `${lowPct}%`, width: `${100 - lowPct}%` }}
        />
        <span
          className="absolute -top-1 h-4 w-1 rounded bg-[var(--down)]"
          style={{ left: `calc(${lowPct}% - 2px)` }}
          aria-hidden
        />
        <span
          className="absolute -top-1.5 h-5 w-1.5 rounded bg-[var(--text)]"
          style={{ left: `calc(${curPct}% - 3px)` }}
          aria-hidden
        />
      </div>
      <div className="mt-2 grid grid-cols-3 text-xs leading-5">
        <div>
          <div className="text-[var(--dim)]">回撤低點 {stock.dd_low_date}</div>
          <div className="num font-semibold text-[var(--down)]">
            {fmtPrice(stock.dd_low_price)}
          </div>
        </div>
        <div className="text-center">
          <div className="text-[var(--dim)]">
            {stock.price_is_latest_close ? "最新收盤" : "現價"}{" "}
            {stock.price_date}
          </div>
          <div className="num font-semibold">{fmtPrice(stock.price)}</div>
        </div>
        <div className="text-right">
          <div className="text-[var(--dim)]">回撤高點 {stock.dd_high_date}</div>
          <div className="num font-semibold">{fmtPrice(stock.dd_high_price)}</div>
        </div>
      </div>
      <p className="mt-1 text-xs text-[var(--dim)]">
        半年低點 <span className="num">{fmtPrice(stock.low_6m)}</span>（
        {stock.low_6m_date}），現價距半年低點{" "}
        <span className="num">+{stock.dist_from_6m_low_pct.toFixed(1)}%</span>
        。
        {stock.price_is_latest_close
          ? `最新收盤為最近交易日未調整收盤${stock.price_source ? `（${stock.price_source}）` : ""}，非即時報價，假日保留最近交易日；回撤與低點依篩選資料日期計算。`
          : `價格為調整後收盤價口徑${stock.market === "TW" ? "，台股現價為未調整收盤" : ""}。`}
      </p>
    </div>
  );
}

function DimensionContent(props: { dimension: Dimension; analysis: Analysis }) {
  const { dimension: d, analysis: a } = props;
  if (d.key === null) {
    // Custom dimension: scheduled analyses write its content under the
    // dimension's name exactly as configured in 管理頁.
    const extra = a.dimension_contents?.find((x) => x.name === d.name);
    if (extra) return <p className="text-sm leading-6">{extra.content}</p>;
    return (
      <p className="text-sm text-[var(--amber)]">
        待補：此為自訂維度，本檔分析尚未涵蓋；排程分析（或重新分析）時將依此維度納入。
        {d.note && <span className="text-[var(--dim)]">（{d.note}）</span>}
      </p>
    );
  }
  switch (d.key) {
    case "investmentTags":
      return <InvestmentTagBasisList analysis={a} />;
    case "financials":
      return (
        <div>
          <p className="text-sm leading-6">{a.financials_1y.summary}</p>
          <div className="mt-3 space-y-2">
            {a.financials_1y.metrics.map((m) => (
              <div
                key={m.period}
                className="rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-sm"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="font-semibold">{m.period}</span>
                  <span className="num">營收 {m.revenue}</span>
                </div>
                <div className="num mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[13px] text-[var(--dim)]">
                  <span>
                    毛利率{" "}
                    {m.gross_margin_pct == null ? "—" : `${m.gross_margin_pct}%`}
                  </span>
                  <span>
                    營業利益率{" "}
                    {m.operating_margin_pct == null
                      ? "—"
                      : `${m.operating_margin_pct}%`}
                  </span>
                  <span>EPS {m.eps}</span>
                  {m.fcf !== undefined && <span>FCF {m.fcf ?? "未查得"}</span>}
                  {m.ocf !== undefined && <span>營業現金流 {m.ocf ?? "未查得"}</span>}
                </div>
                {m.note && (
                  <p className="mt-1 text-xs leading-5 text-[var(--dim)]">{m.note}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      );
    case "earningsCalls":
      return (
        <div className="space-y-3">
          {a.earnings_calls.map((c, i) => (
            <div key={`${c.date}-${i}`}>
              <div className="flex flex-wrap items-baseline gap-x-3">
                <span className="num text-sm font-semibold">{c.date}</span>
                {c.source_url && (
                  <a
                    href={c.source_url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs text-[var(--teal)] underline"
                  >
                    來源
                  </a>
                )}
              </div>
              {Array.isArray(c.key_messages) ? (
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6">
                  {c.key_messages.map((msg) => (
                    <li key={msg}>{msg}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-sm leading-6">{c.key_messages}</p>
              )}
            </div>
          ))}
        </div>
      );
    case "industryCycle":
      return <p className="text-sm leading-6">{a.industry_cycle}</p>;
    case "productPositioning":
      return <p className="text-sm leading-6">{a.product_positioning_rd}</p>;
    case "operatingStrategy":
      return <p className="text-sm leading-6">{a.operating_strategy}</p>;
    case "challenges":
    case "opportunities":
    case "verification": {
      const items =
        d.key === "challenges"
          ? a.challenges
          : d.key === "opportunities"
            ? a.opportunities
            : a.key_verification_indicators;
      return (
        <ul className="list-disc space-y-1.5 pl-5 text-sm leading-6">
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      );
    }
  }
}

function fmtInd(v: number | null | undefined, digits = 1, suffix = ""): string {
  return v == null ? "—（歷史不足）" : `${v.toFixed(digits)}${suffix}`;
}

function fmtSignedPct(v: number | null | undefined): string {
  return v == null
    ? "—（歷史不足）"
    : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
}

function TechnicalIndicators({ stock }: { stock: Stock }) {
  const ind = stock.indicators;
  return (
    <section
      aria-label="技術指標"
      className="mt-3 rounded-lg border border-[var(--border)] p-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-bold">技術指標</h3>
        <span className="text-xs text-[var(--dim)]">
          {ind
            ? `資料日期 ${ind.indicator_date}（調整後收盤價口徑）`
            : "尚無指標資料"}
        </span>
      </div>
      {ind ? (
        <>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
            {(
              [
                ["RSI(14)", fmtInd(ind.rsi14)],
                ["MACD 柱狀體", fmtInd(ind.macd_hist, 3)],
                ["MACD 快慢線差（DIF）", fmtInd(ind.macd_diff, 3)],
                ["KD K 值", fmtInd(ind.kd_k)],
                ["KD D 值", fmtInd(ind.kd_d)],
                ["MA20 乖離", fmtSignedPct(ind.bias_ma20_pct)],
                ["MA60 乖離", fmtSignedPct(ind.bias_ma60_pct)],
                ["MA200 乖離", fmtSignedPct(ind.bias_ma200_pct)],
                [
                  "均線排列",
                  ind.ma_alignment
                    ? ALIGNMENT_LABELS[ind.ma_alignment]
                    : "—（歷史不足）",
                ],
                ["布林通道 %B", fmtInd(ind.bollinger_pct_b, 2)],
                ["距布林下軌", fmtSignedPct(ind.bollinger_dist_lower_pct)],
                ["ATR 波動率", fmtInd(ind.atr_pct, 1, "%")],
                ["量比（5日/20日）", fmtInd(ind.volume_ratio, 2, " 倍")],
                ["52 週高點回撤", fmtSignedPct(ind.drawdown_52w_pct)],
                ["距 52 週低點", fmtSignedPct(ind.dist_52w_low_pct)],
                [
                  "相對大盤強弱（近3月）",
                  ind.relative_strength_3m_pp == null
                    ? "—（歷史不足）"
                    : `${ind.relative_strength_3m_pp >= 0 ? "+" : ""}${ind.relative_strength_3m_pp.toFixed(1)} pp`,
                ],
              ] as [string, string][]
            ).map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-[var(--dim)]">{label}</dt>
                <dd className="num font-semibold">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            均線 MA20 {fmtInd(ind.ma20, 2)}・MA60 {fmtInd(ind.ma60, 2)}・MA200{" "}
            {fmtInd(ind.ma200, 2)}；52 週高點 {fmtInd(ind.high_52w, 2)}、低點{" "}
            {fmtInd(ind.low_52w, 2)}。相對大盤強弱以
            {stock.market === "US" ? " S&P 500" : "台股加權指數"}
            為基準。技術指標為篩選參考，不是買賣訊號。
          </p>
        </>
      ) : (
        <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
          目前尚無技術指標數值。技術指標為篩選參考，不是買賣訊號。
        </p>
      )}
    </section>
  );
}

function FeaturedGradeBadge(props: { grade: FeaturedStockView["grade"] }) {
  return props.grade === "A" ? (
    <Badge tone="teal">A 級</Badge>
  ) : props.grade === "B" ? (
    <Badge tone="amber">B 級</Badge>
  ) : props.grade === "未達" ? (
    <Badge tone="plain">未達級</Badge>
  ) : (
    // Tracked stock the snapshot does not contain yet: no grade until
    // the next v19 computation, never shown as 未達.
    <Badge tone="plain">分級待計算</Badge>
  );
}

function FeaturedRow(props: {
  stock: FeaturedStockView;
  rank: number | null;
  /** False when the stock is not (yet) in the screening universe, so its
   *  deep-analysis page cannot be opened. */
  available: boolean;
  onOpen: () => void;
  /** Live research state overlay (調研）: eliminated marking, active stage,
   *  observe date — merged at render, never written into the snapshot. */
  research: ResearchState | undefined;
  onOpenResearch: () => void;
  /** 代表投資屬性標籤 (same tagsByKey as 篩選清單）; empty when the stock
   *  has no deep analysis yet, then no tag row is shown. */
  tags: string[];
}) {
  const s = props.stock;
  return (
    <article
      data-featured-key={`${s.market}:${s.code}`}
      onClick={props.available ? props.onOpen : undefined}
      className={`rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 ${
        props.available ? "cursor-pointer" : ""
      }`}
    >
      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {props.rank !== null && (
          <span className="num text-sm font-bold text-[var(--dim)]">
            #{props.rank}
          </span>
        )}
        <span className="num text-base font-bold">{s.code}</span>
        <span className="text-base font-semibold">{s.name}</span>
        <FeaturedGradeBadge grade={s.grade} />
        {s.is_tracking && <Badge tone="amber">追蹤清單</Badge>}
        {props.research && <ResearchBadge state={props.research} />}
        <span className="ml-auto text-right">
          <span className="num text-xl font-bold">
            {s.score_total !== null ? s.score_total.toFixed(1) : "—"}
          </span>
          <span className="block text-sm text-[var(--dim)]">
            四維總分
          </span>
        </span>
      </span>
      <span className="mt-1 block text-sm text-[var(--dim)]">
        {s.grade_pending ? (
          <>{s.industry}・資料未齊，尚無分級</>
        ) : (
          <>
            {s.industry}・三個月回撤{" "}
            <span className="num">{s.max_drawdown_3m_pct.toFixed(1)}%</span>
            {s.rel_weakness_pp !== null && (
              <>
                ・相對弱勢{" "}
                <span className="num">{s.rel_weakness_pp.toFixed(1)}pp</span>
              </>
            )}
          </>
        )}
      </span>
      {props.tags.length > 0 && (
        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <InvestmentTagBadges
            tags={props.tags}
            limit={REPRESENTATIVE_TAG_LIMIT}
          />
        </span>
      )}
      <span className="mt-1 block text-sm leading-6">
        主要風險：{s.risk_label}
      </span>
      {s.major_flags.length > 0 && (
        <span className="mt-1 block text-sm leading-6 text-[var(--down)]">
          {s.major_flags.join("；").replace(/產業組僅 None 檔（<15）/g, "產業組檔數未知")}
        </span>
      )}
      {s.is_tracking && s.price > 0 && s.price_date && (
        <span className="num mt-1 block text-sm">
          {s.price_from_latest_close ? "最新收盤" : "收盤"}{" "}
          {s.market === "US" ? "US$" : "NT$"}
          {fmtPrice(s.price)}
          <span className="text-xs text-[var(--dim)]">
            （{s.price_date}
            {s.price_from_latest_close
              ? "，最近交易日收盤，非即時報價"
              : ""}
            ）
          </span>
        </span>
      )}
      <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <span>
          風報比：
          <strong className="num">{s.risk_reward_label}</strong>
          {s.risk_reward === null && s.risk_reward_label === "未估值" && (
            <span className="text-[var(--dim)]">（尚無模型）</span>
          )}
        </span>
      </span>
      {props.research?.decision === "eliminate" &&
        props.research.status === "decided" && (
          <span className="mt-2 block rounded-lg bg-[var(--surface-alt)] p-2 text-sm leading-6 text-[var(--dim)]">
            已淘汰（{props.research.decidedAt?.slice(0, 10)}）：{props.research.decisionReason}
            <span className="block">
              重開條件：
              {props.research.reopenConditions
                .map(
                  (c) =>
                    `${c.description}（${c.triggeredAt ? "已觸發，建議重審" : "未觸發"}）`,
                )
                .join("；")}
              。
            </span>
          </span>
        )}
      {props.research?.decision === "observe" &&
        props.research.status === "decided" && (
          <span className="mt-2 block rounded-lg bg-[var(--amber-bg)] p-2 text-sm leading-6">
            觀察中：{props.research.observeVerification}（
            {props.research.observeDate ?? "—"}）
          </span>
        )}
      {/* Explicit link to the stock's deep-analysis report (the same
          StockDetail page as 篩選清單）. Opened from here, its floating
          back button reads 「回精選」 and returns to this 精選 page with
          the market tab, expanded state, and scroll position intact. */}
      <span className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={!props.available}
          aria-label={
            props.available
              ? `訪問 ${s.code} ${s.name} 個股深度分析報告`
              : `${s.code} ${s.name} 個股深度分析報告尚未同步至篩選清單`
          }
          title={
            props.available
              ? undefined
              : "報告尚未取得，取得後可開啟"
          }
          onClick={(e) => {
            e.stopPropagation();
            props.onOpen();
          }}
          className="min-h-11 flex-1 rounded-lg border border-[var(--teal)] px-3 text-sm font-semibold text-[var(--teal)] disabled:cursor-not-allowed disabled:border-[var(--border)] disabled:text-[var(--dim)] disabled:opacity-60"
        >
          深度分析報告 →
        </button>
        <button
          type="button"
          aria-label={`${
            !props.research
              ? "深入調研"
              : props.research.status === "active"
                ? "繼續調研"
                : props.research.decision === "eliminate"
                  ? "查看淘汰紀錄與重開條件"
                  : "查看調研紀錄"
          } ${s.code} ${s.name}`}
          onClick={(e) => {
            e.stopPropagation();
            props.onOpenResearch();
          }}
          className="min-h-11 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 text-sm font-semibold"
        >
          {!props.research
            ? "深入調研 →"
            : props.research.status === "active"
              ? `調研中・第 ${props.research.currentStage} 階 →`
              : props.research.decision === "eliminate"
                ? "淘汰紀錄／重開 →"
                : props.research.decision === "observe"
                  ? "觀察紀錄 →"
                  : props.research.decision === "promote"
                    ? "調研紀錄 →"
                    : "查看調研 →"}
        </button>
      </span>
      {!props.available && (
        <span className="mt-1 block text-sm text-[var(--dim)]">
          報告尚未取得，取得後可開啟深度分析報告。
        </span>
      )}
    </article>
  );
}

// 精選 page (v19): per-market A-first ranking by degraded four-dimension
// score, top 20 by default with expand-to-all; tracked stocks in their own
// section, never ranked. Markets are never merged into one ranking. The
// snapshot passed in already carries the live tracking overlay
// (mergeFeaturedWithTracking), so the tracked section, 風報比 and next
// verification points reflect the current tracking list, not the list as
// it stood at computation time.
function FeaturedView(props: {
  snapshot: FeaturedSnapshotView;
  savedAt: string | null;
  researchByKey: Map<string, ResearchState>;
  activeResearch: ResearchState[];
  onOpenResearch: (stock: FeaturedStockView) => void;
  onGoResearch: () => void;
  /** Keys (`US:CODE` / `TW:CODE`) present in the screening universe; a
   *  featured stock outside it has no deep-analysis page to open yet. */
  universeKeys: Set<string>;
  onOpen: (key: string) => void;
  /** 代表投資屬性標籤 by stock key, shared with 篩選清單. */
  tagsByKey: Map<string, string[]>;
}) {
  const { snapshot } = props;
  const [market, setMarket] = usePersistedState<"US" | "TW">(
    "featuredMarket",
    "US",
  );
  const [expanded, setExpanded] = usePersistedState("featuredExpanded", false);
  const ranked = useMemo(
    () =>
      snapshot.stocks
        .filter(
          (s) =>
            s.market === market &&
            !s.is_tracking &&
            (s.grade === "A" || s.grade === "B") &&
            s.score_total !== null,
        )
        .sort(
          (a, b) =>
            (a.grade === "A" ? 0 : 1) - (b.grade === "A" ? 0 : 1) ||
            (b.score_total ?? 0) - (a.score_total ?? 0),
        ),
    [snapshot, market],
  );
  const tracked = useMemo(
    () =>
      snapshot.stocks
        .filter((s) => s.is_tracking)
        .sort((a, b) => a.market.localeCompare(b.market) || a.code.localeCompare(b.code)),
    [snapshot],
  );
  const counts = snapshot.summary[market].grade_counts;
  const shown = expanded ? ranked : ranked.slice(0, 20);
  const meta = snapshot.meta;
  // Reconcile the ranking count with the grade counts: the summary
  // counts cover the original universe only (tracked stocks outside it,
  // e.g. UiPath/今國光， are graded but not counted there), while the
  // ranking excludes every tracked A/B stock. Counting from the merged
  // rows keeps the arithmetic exact in both markets.
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-2xl font-bold">精選</h2>
        <Badge tone="amber">四維評分・未經歷史驗證</Badge>
      </div>
      <p className="mt-1 text-sm text-[var(--dim)]" role="status">
        資料至 {meta.base_dates.US.slice(5)}（美）・{meta.base_dates.TW.slice(5)}（台）・研究工具，不是買賣建議
      </p>
      {props.activeResearch.length > 0 && (
        <button
          type="button"
          onClick={props.onGoResearch}
          aria-label={`調研中 ${props.activeResearch.length} 檔，前往調研總覽`}
          className="mt-3 min-h-11 w-full rounded-lg bg-[var(--teal-bg)] px-3 text-left text-sm font-semibold text-[var(--teal)]"
        >
          調研中 {props.activeResearch.length} 檔：
          {props.activeResearch
            .map((r) => `${r.code}（第 ${r.currentStage}/5 階）`)
            .join("、")}
          ・點此到調研總覽 →
        </button>
      )}
      <div
        role="group"
        aria-label="精選市場切換"
        className="mt-3 flex rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
      >
        {(
          [
            ["US", `美股（A ${snapshot.summary.US.grade_counts.A}／B ${snapshot.summary.US.grade_counts.B}）`],
            ["TW", `台股（A ${snapshot.summary.TW.grade_counts.A}／B ${snapshot.summary.TW.grade_counts.B}）`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={market === value}
            onClick={() => {
              setMarket(value);
              setExpanded(false);
            }}
            className={`min-h-11 flex-1 rounded-md px-2 text-sm font-semibold ${
              market === value
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "text-[var(--dim)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-sm text-[var(--dim)]">
        {market === "US" ? "美股" : "台股"} A 級 {counts.A}・B 級 {counts.B}，排名 {ranked.length} 檔（追蹤股分區、不進排名），{expanded ? "顯示全部" : "先顯示前 20 檔"}。
      </p>
      <div className="mt-3 space-y-2">
        {shown.map((s, i) => (
          <FeaturedRow
            key={`${s.market}:${s.code}`}
            stock={s}
            rank={i + 1}
            available={props.universeKeys.has(`${s.market}:${s.code}`)}
            onOpen={() => props.onOpen(`${s.market}:${s.code}`)}
            research={props.researchByKey.get(`${s.market}:${s.code}`)}
            onOpenResearch={() => props.onOpenResearch(s)}
            tags={
              props.tagsByKey.get(featuredKey(s.market, s.code)) ??
              props.tagsByKey.get(`${s.market}:${s.code}`) ??
              []
            }
          />
        ))}
      </div>
      {ranked.length > 20 && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="mt-3 min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm font-semibold"
        >
          {expanded
            ? "收起，只顯示前 20 檔"
            : `展開全部 A/B（共 ${ranked.length} 檔）`}
        </button>
      )}

      <h3 className="mt-6 text-base font-bold">追蹤中（{tracked.length} 檔）</h3>
      {tracked.length === 0 ? (
        <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
          尚無追蹤個股。
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          {tracked.map((s) => (
            <FeaturedRow
              key={`${s.market}:${s.code}`}
              stock={s}
              rank={null}
              available={props.universeKeys.has(`${s.market}:${s.code}`)}
              onOpen={() => props.onOpen(`${s.market}:${s.code}`)}
              research={props.researchByKey.get(`${s.market}:${s.code}`)}
              onOpenResearch={() => props.onOpenResearch(s)}
              tags={
                props.tagsByKey.get(featuredKey(s.market, s.code)) ??
                props.tagsByKey.get(`${s.market}:${s.code}`) ??
                []
              }
            />
          ))}
        </div>
      )}

    </div>
  );
}

// v19 grade/score block on the stock detail page — same merged snapshot
// as the 精選 page (live tracking overlay included), so grade, score,
// tracked-section status and 風報比 agree across pages.
function FeaturedDetailBlock(props: { featured: FeaturedStockView | undefined }) {
  const s = props.featured;
  return (
    <section
      aria-label="精選分級與評分"
      className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <h3 className="text-sm font-bold">精選分級與評分</h3>
        {s && <FeaturedGradeBadge grade={s.grade} />}
        {s?.is_tracking && <Badge tone="amber">追蹤清單</Badge>}
        <Badge tone="amber">四維評分・未經歷史驗證</Badge>
        <span className="text-sm text-[var(--dim)]">
          研究工具，不是買賣建議
        </span>
      </div>
      {s ? (
        <div className="mt-2 space-y-2 text-sm leading-6">
          <p>
            四維總分{" "}
            <strong className="num text-base">
              {s.score_total !== null
                ? s.score_total.toFixed(1)
                : s.grade_pending
                  ? "—（尚無評分）"
                  : "—（維度缺失）"}
            </strong>
            {s.rank_in_market_ab !== null && !s.is_tracking && (
              <>
                ・{s.market === "US" ? "美股" : "台股"} A/B 內總分排名{" "}
                <span className="num">#{s.rank_in_market_ab}</span>
              </>
            )}
            {s.is_tracking && "・追蹤股分區呈現、不進排名"}
            {!s.grade_pending && (
              <>
                ・三個月回撤{" "}
                <span className="num">{s.max_drawdown_3m_pct.toFixed(1)}%</span>
                {s.rel_weakness_pp !== null && (
                  <>
                    ・相對弱勢{" "}
                    <span className="num">{s.rel_weakness_pp.toFixed(1)}pp</span>
                  </>
                )}
                {s.industry_rel_pp !== null && (
                  <>
                    ・產業相對{" "}
                    <span className="num">{s.industry_rel_pp.toFixed(1)}pp</span>
                  </>
                )}
                ・品質門檻粗判{s.quality_gate.pass ? "通過" : "未通過"}
              </>
            )}
          </p>
          {!s.grade_pending && (
          <div className="space-y-1">
            {FEATURED_DIMENSIONS.map((d) => {
              const v = s.score_components[d.key];
              return (
                <div key={d.key} className="flex items-center gap-2">
                  <span className="w-24 shrink-0">
                    {d.label}（{d.weight}%）
                  </span>
                  <span className="h-2 flex-1 overflow-hidden rounded bg-[var(--surface-alt)]">
                    <span
                      className="block h-full bg-[var(--teal)]"
                      style={{ width: `${Math.max(0, Math.min(100, v ?? 0))}%` }}
                    />
                  </span>
                  <span className="num w-12 shrink-0 text-right">
                    {v !== null ? v.toFixed(1) : "缺"}
                  </span>
                </div>
              );
            })}
          </div>
          )}
          <p>主要風險：{s.risk_label}</p>
          {s.major_flags.length > 0 && (
            <p className="text-[var(--down)]">{s.major_flags.join("；").replace(/產業組僅 None 檔（<15）/g, "產業組檔數未知")}</p>
          )}
          <p>
            風報比：<strong className="num">{s.risk_reward_label}</strong>
            {s.risk_reward === null && s.risk_reward_label === "未估值" &&
              "（尚無模型）"}
            ・下一驗證點：{s.next_verification ? s.next_verification.label : "—"}
            {s.valuation_metric && s.valuation_multiple !== null && (
              <>
                ・估值倍數 {s.valuation_metric}=
                <span className="num">{s.valuation_multiple.toFixed(2)}</span>
              </>
            )}
          </p>
        </div>
      ) : (
        <p className="mt-1 text-sm text-[var(--dim)]">
          此檔資料未齊，尚無分級與評分。
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 個股深度分析 PDF 導出：內容與個股頁一致（摘要、投資屬性、v19 分級、
// 技術指標、啟用維度的深度分析、來源連結），排版為 A4 報告。
// ---------------------------------------------------------------------------

function dimensionPdfBlocks(d: Dimension, a: Analysis): PdfBlock[] {
  if (d.key === null) {
    const extra = a.dimension_contents?.find((x) => x.name === d.name);
    if (extra) return [{ kind: "p", text: extra.content }];
    return [
      {
        kind: "callout",
        tone: "amber",
        text: `待補：此為自訂維度，本檔分析尚未涵蓋；排程分析（或重新分析）時將依此維度納入。${d.note ? `（${d.note}）` : ""}`,
      },
    ];
  }
  switch (d.key) {
    case "investmentTags":
      // Already in the 摘要 section; not repeated in the dimension list.
      return [];
    case "financials":
      return [
        { kind: "p", text: a.financials_1y.summary },
        {
          kind: "table",
          head: ["期間", "營收", "毛利率", "營業利益率", "EPS", "現金流", "備註"],
          widths: [0.15, 0.17, 0.09, 0.11, 0.13, 0.17, 0.18],
          rows: a.financials_1y.metrics.map((m) => [
            m.period,
            m.revenue,
            m.gross_margin_pct == null ? "—" : `${m.gross_margin_pct}%`,
            m.operating_margin_pct == null
              ? "—"
              : `${m.operating_margin_pct}%`,
            m.eps,
            [
              m.fcf !== undefined ? `FCF ${m.fcf ?? "未查得"}` : "",
              m.ocf !== undefined ? `營業現金流 ${m.ocf ?? "未查得"}` : "",
            ]
              .filter(Boolean)
              .join("；") || "—",
            m.note ?? "",
          ]),
        },
      ];
    case "earningsCalls":
      return a.earnings_calls.flatMap((c): PdfBlock[] => [
        { kind: "h3", text: c.date },
        ...(Array.isArray(c.key_messages)
          ? [{ kind: "bullets", items: c.key_messages } as PdfBlock]
          : [{ kind: "p", text: c.key_messages } as PdfBlock]),
        ...(c.source_url
          ? [
              {
                kind: "link",
                title: `${c.date} 法說來源`,
                url: c.source_url,
              } as PdfBlock,
            ]
          : []),
      ]);
    case "industryCycle":
      return [{ kind: "p", text: a.industry_cycle }];
    case "productPositioning":
      return [{ kind: "p", text: a.product_positioning_rd }];
    case "operatingStrategy":
      return [{ kind: "p", text: a.operating_strategy }];
    case "challenges":
    case "opportunities":
    case "verification":
      return [
        {
          kind: "bullets",
          items:
            d.key === "challenges"
              ? a.challenges
              : d.key === "opportunities"
                ? a.opportunities
                : a.key_verification_indicators,
        },
      ];
  }
}

function buildStockPdfSpec(args: {
  stock: Stock;
  analysis: Analysis | undefined;
  analysisDate: string | undefined;
  analysisOriginLabel: string;
  featured: FeaturedStockView | undefined;
  dimensions: Dimension[];
  dataDate: string;
  isTracked: boolean;
  condPass: boolean;
  ev: EvalResult;
  step1: Step1;
}): PdfDocumentSpec {
  const s = args.stock;
  const a = args.analysis;
  const f = args.featured;
  const currency = s.market === "US" ? "US$" : "NT$";
  const marketLabel = s.market === "US" ? "美股" : "台股";
  const industryLabel =
    (a?.industry ?? s.industry) +
    (s.sub_industry && s.sub_industry !== s.industry
      ? `・${s.sub_industry}`
      : "");
  const enabledDims = args.dimensions.filter((d) => d.enabled);
  const blocks: PdfBlock[] = [];

  blocks.push({ kind: "h2", text: "摘要" });
  const facts: [string, string][] = [
    ["市場／產業", `${marketLabel}・${industryLabel}`],
    [
      s.price_is_latest_close ? "最新收盤" : "現價",
      `${currency}${fmtPrice(s.price)}（${s.price_date} 收盤${s.price_is_latest_close && s.price_source ? `・${s.price_source}` : ""}）`,
    ],
    ["三個月最大回撤", `${s.max_drawdown_3m_pct.toFixed(1)}%`],
    [
      "回撤高點 → 低點",
      `${fmtPrice(s.dd_high_price)}（${s.dd_high_date}）→ ${fmtPrice(s.dd_low_price)}（${s.dd_low_date}）`,
    ],
    ["半年低點", `${fmtPrice(s.low_6m)}（${s.low_6m_date}）`],
    ["距半年低點", `+${s.dist_from_6m_low_pct.toFixed(1)}%`],
    [
      "跌深條件判定",
      `條件一${args.ev.cond1 ? "符合" : "未符合"}（${args.step1.drawdownWindowDays} 天窗回撤 ${s.max_drawdown_3m_pct.toFixed(1)}%，門檻 > ${args.step1.drawdownThresholdPct}%）；條件二${args.ev.cond2 ? "符合" : "未符合"}（半年低點 ${fmtPrice(s.low_6m)} 於 ${s.low_6m_date}，距低點 +${s.dist_from_6m_low_pct.toFixed(1)}%）${args.isTracked && !args.condPass ? "；未符合目前條件，因追蹤列入" : ""}`,
    ],
  ];
  if (s.indices?.length) facts.push(["指數成分", s.indices.join("／")]);
  if (s.listing) facts.push(["上市櫃", s.listing]);
  if (s.mktcap_rank) facts.push(["台股市值排名", `${s.mktcap_rank}`]);
  if (args.isTracked) facts.push(["追蹤狀態", "在追蹤清單中"]);
  blocks.push({ kind: "kv", rows: facts, cols: 2 });

  if (a) {
    const tagBasis = resolveInvestmentTagBasis(a);
    blocks.push({ kind: "h3", text: "投資屬性（研究分類，不是買賣建議）" });
    blocks.push({
      kind: "chips",
      items: tagBasis.map(({ tag }) => ({
        label: tag,
        tone: ((): PdfTone => {
          const tone = String(INVESTMENT_TAG_TONE.get(tag) ?? "plain");
          return tone === "teal" || tone === "amber" || tone === "down"
            ? tone
            : "plain";
        })(),
      })),
    });
    blocks.push({
      kind: "bullets",
      items: tagBasis.map(({ tag, basis }) => `${tag}：${basis}`),
    });
  } else {
    blocks.push({
      kind: "callout",
      tone: "amber",
      text: "待分析：此檔尚無深度分析與投資屬性。深度分析待進行，完成後顯示完整分析；本 PDF 僅含篩選價格數據與目前啟用的分析維度清單。",
    });
  }

  blocks.push({ kind: "h2", text: "精選分級與評分（四維評分）" });
  if (f) {
    blocks.push({
      kind: "kv",
      cols: 2,
      rows: [
        [
          "分級",
          f.grade === "A"
            ? "A 級"
            : f.grade === "B"
              ? "B 級"
              : f.grade === "未達"
                ? "未達級"
                : "分級待計算（精選計算後加入追蹤）",
        ],
        [
          "四維總分",
          f.score_total !== null
            ? f.score_total.toFixed(1)
            : f.grade_pending
              ? "—（尚無評分）"
              : "—（維度缺失，未排名）",
        ],
        [
          "排名",
          f.is_tracking
            ? "追蹤股分區呈現、不進排名"
            : f.rank_in_market_ab !== null
              ? `${marketLabel} A/B 內總分排名 #${f.rank_in_market_ab}`
              : "—",
        ],
        [
          "相對弱勢／產業相對",
          `${f.rel_weakness_pp !== null ? `${f.rel_weakness_pp.toFixed(1)}pp` : "—"}／${f.industry_rel_pp !== null ? `${f.industry_rel_pp.toFixed(1)}pp` : "—"}`,
        ],
        [
          "品質門檻粗判",
          f.grade_pending
            ? "尚無評分"
            : f.quality_gate.pass
              ? "通過"
              : "未通過",
        ],
        [
          "風報比",
          f.risk_reward === null && f.risk_reward_label === "未估值"
            ? "未估值（尚無三情境估值，尚無模型）"
            : f.risk_reward_label,
        ],
        [
          "下一驗證點",
          f.next_verification ? f.next_verification.label : "—",
        ],
        [
          "估值倍數",
          f.valuation_metric && f.valuation_multiple !== null
            ? `${f.valuation_metric}=${f.valuation_multiple.toFixed(2)}`
            : "—",
        ],
      ],
    });
    blocks.push({
      kind: "scoreBars",
      items: FEATURED_DIMENSIONS.map((d) => ({
        label: `${d.label}（${d.weight}%）`,
        value: f.score_components[d.key],
      })),
    });
    blocks.push({ kind: "p", text: `主要風險：${f.risk_label}` });
    if (f.major_flags.length > 0)
      blocks.push({
        kind: "callout",
        tone: "down",
        text: f.major_flags.join("；"),
      });
    blocks.push({
      kind: "note",
      text: "四維評分：共識 EPS 歷史免費來源不可得，背離維度停用；權重相對回撤 18.75／估值 25／品質 31.25／風險 25。分級與評分未經歷史驗證，研究工具，不是買賣建議。",
    });
  } else {
    blocks.push({
      kind: "note",
      text: "此檔尚無分級與評分資料。",
    });
  }

  blocks.push({ kind: "h2", text: "技術指標" });
  const ind = s.indicators;
  if (ind) {
    blocks.push({
      kind: "kv",
      cols: 2,
      rows: [
        ["資料日期", `${ind.indicator_date}（調整後收盤價口徑）`],
        ["RSI(14)", fmtInd(ind.rsi14)],
        ["MACD 柱狀體", fmtInd(ind.macd_hist, 3)],
        ["MACD 快慢線差（DIF）", fmtInd(ind.macd_diff, 3)],
        ["KD K／D 值", `${fmtInd(ind.kd_k)}／${fmtInd(ind.kd_d)}`],
        ["MA20 乖離", fmtSignedPct(ind.bias_ma20_pct)],
        ["MA60 乖離", fmtSignedPct(ind.bias_ma60_pct)],
        ["MA200 乖離", fmtSignedPct(ind.bias_ma200_pct)],
        [
          "均線排列",
          ind.ma_alignment ? ALIGNMENT_LABELS[ind.ma_alignment] : "—（歷史不足）",
        ],
        ["布林通道 %B", fmtInd(ind.bollinger_pct_b, 2)],
        ["距布林下軌", fmtSignedPct(ind.bollinger_dist_lower_pct)],
        ["ATR 波動率", fmtInd(ind.atr_pct, 1, "%")],
        ["量比（5日/20日）", fmtInd(ind.volume_ratio, 2, " 倍")],
        ["52 週高點回撤", fmtSignedPct(ind.drawdown_52w_pct)],
        ["距 52 週低點", fmtSignedPct(ind.dist_52w_low_pct)],
        [
          "相對大盤強弱（近3月）",
          ind.relative_strength_3m_pp == null
            ? "—（歷史不足）"
            : `${ind.relative_strength_3m_pp >= 0 ? "+" : ""}${ind.relative_strength_3m_pp.toFixed(1)} pp（基準 ${s.market === "US" ? "S&P 500" : "台股加權指數"}）`,
        ],
        [
          "均線 MA20／MA60／MA200",
          `${fmtInd(ind.ma20, 2)}／${fmtInd(ind.ma60, 2)}／${fmtInd(ind.ma200, 2)}`,
        ],
        [
          "52 週高點／低點",
          `${fmtInd(ind.high_52w, 2)}／${fmtInd(ind.low_52w, 2)}`,
        ],
      ],
    });
    blocks.push({
      kind: "note",
      text: "技術指標為篩選參考，不是買賣訊號。",
    });
  } else {
    blocks.push({
      kind: "note",
      text: "目前尚無技術指標數值。技術指標為篩選參考，不是買賣訊號。",
    });
  }

  if (a) {
    blocks.push({ kind: "h2", text: "深度分析" });
    for (const d of enabledDims) {
      if (d.key === "investmentTags") continue;
      blocks.push({ kind: "h3", text: d.name });
      blocks.push(...dimensionPdfBlocks(d, a));
    }
    if (a.sources.length > 0) {
      blocks.push({ kind: "h2", text: "來源" });
      for (const src of a.sources)
        blocks.push({
          kind: "link",
          title: src.title,
          url: src.url,
          date: src.date,
        });
    }
  } else {
    blocks.push({ kind: "h2", text: "待分析維度" });
    blocks.push({
      kind: "p",
      text: `分析完成後將依目前啟用的 ${enabledDims.length} 個分析維度呈現：`,
    });
    blocks.push({
      kind: "bullets",
      items: enabledDims.map(
        (d) => d.name + (d.note ? ` — ${d.note}` : ""),
      ),
    });
  }

  blocks.push({ kind: "divider" });
  blocks.push({
    kind: "note",
    text: s.price_is_latest_close
      ? `最新收盤為最近交易日未調整收盤（${s.price_date}${s.price_source ? `・${s.price_source}` : ""}），非即時報價，假日保留最近交易日；回撤／低點／指標依篩選資料日期 ${args.dataDate} 計算。研究篩選與分析，不構成個人化買賣建議。`
      : `價格為調整後收盤價口徑${s.market === "TW" ? "，台股現價為未調整收盤" : ""}；篩選資料日期 ${args.dataDate}，非即時報價。研究篩選與分析，不構成個人化買賣建議。`,
  });

  return {
    title: `${s.code} ${s.name} 深度分析報告`,
    subtitle: `${marketLabel}・${industryLabel}${a ? (reportFreshness(args.analysisDate, args.dataDate) === "stale" ? `・已過期（分析日期 ${args.analysisDate ?? "—"}）` : "・已深度分析") : "・待分析"}`,
    meta: [
      a
        ? `深度分析日期 ${args.analysisDate ?? "—"}（${args.analysisOriginLabel}）`
        : "尚無深度分析",
      `篩選資料日期 ${args.dataDate}`,
      `導出日期 ${pdfTodayLabel()}`,
    ].join("・"),
    headerTitle: `${s.code} ${s.name} 深度分析報告`,
    headerRight: `導出 ${pdfTodayLabel()}`,
    footer: `${s.code} ${s.name} 深度分析報告・研究分析，不是買賣建議`,
    filename: `${s.code}-${s.name}-深度分析報告-${pdfDateStamp()}.pdf`,
    blocks,
  };
}

function StockDetail(props: {
  stock: Stock;
  dataDate: string;
  isNew: boolean;
  firstSeen: string | undefined;
  step1: Step1;
  dimensions: Dimension[];
  /** On the tracking list: unconditionally in the screening list. */
  isTracked: boolean;
  /** v19 精選 grade/score for this stock, same snapshot as the 精選 page. */
  featured: FeaturedStockView | undefined;
  /** Floating back-button label, origin-aware: 回清單 vs 回追蹤清單. */
  backLabel: string;
  research: ResearchState | undefined;
  onOpenResearch: () => void;
  onBack: () => void;
  onAnalysisStarted: () => void;
}) {
  const { stock: s, dimensions } = props;
  // Stored analysis, or the server-side baseline analysis via the
  // consent-gated action (never bundled in the client).
  // Poll every 15s while pending so the page flips to 已分析 soon after
  // the queue reaches it; stops as soon as the analysis lands.
  const storedQuery = useQuery({
    queryKey: ["screeningAnalysis", stockKey(s)],
    queryFn: () => api.getScreeningAnalysis({ code: s.code, market: s.market }),
    refetchInterval: (query) => (query.state.data?.analysis ? false : 15000),
  });
  const storedAnalysis = storedQuery.data?.analysis ?? undefined;
  const analysis: Analysis | undefined = storedAnalysis;
  const analysisDate = analysis?.analysis_date;
  const enabledDims = dimensions.filter((d) => d.enabled);
  const hiddenCount = dimensions.length - enabledDims.length;
  // Condition verdict at current thresholds, shown for tracked additions
  // (which may be in the universe without passing, e.g. Unity).
  const ev = evalStock(s, props.step1);
  const condPass = (() => {
    const enabled: boolean[] = [];
    if (props.step1.cond1Enabled) enabled.push(ev.cond1);
    if (props.step1.cond2Enabled) enabled.push(ev.cond2);
    return enabled.length === 0
      ? true
      : props.step1.combine === "any"
        ? enabled.some(Boolean)
        : enabled.every(Boolean);
  })();

  // Auto-carried into the inline add-analysis form: the user only fills the
  // optional article/video field.
  const currency = s.market === "US" ? "US$" : "NT$";
  const industryLabel =
    (analysis?.industry ?? s.industry) +
    (s.sub_industry && s.sub_industry !== s.industry ? `・${s.sub_industry}` : "");
  const inlineStock: InlineAnalysisStock = {
    code: s.code,
    name: s.name,
    market: s.market,
    facts: [
      { label: "代號／名稱", value: `${s.code} ${s.name}` },
      { label: "市場", value: s.market === "US" ? "美股" : "台股" },
      { label: "產業", value: industryLabel },
      {
        label: s.price_is_latest_close ? "最新收盤" : "現價",
        value: `${currency}${fmtPrice(s.price)}（${s.price_date}）`,
      },
      { label: "三個月最大回撤", value: `${s.max_drawdown_3m_pct.toFixed(1)}%` },
      {
        label: "回撤高點→低點",
        value: `${fmtPrice(s.dd_high_price)}（${s.dd_high_date}）→ ${fmtPrice(s.dd_low_price)}（${s.dd_low_date}）`,
      },
      { label: "半年低點", value: `${fmtPrice(s.low_6m)}（${s.low_6m_date}）` },
      { label: "距半年低點", value: `+${s.dist_from_6m_low_pct.toFixed(1)}%` },
      {
        label: "深度分析",
        value: analysis
          ? `已有（分析日期 ${analysisDate}，摘要自動帶入）`
          : "待分析",
      },
    ],
    analysisSummary: analysis
      ? analysis.financials_1y.summary.length > 240
        ? `${analysis.financials_1y.summary.slice(0, 240)}…`
        : analysis.financials_1y.summary
      : "",
    context: [
      `代號 ${s.code}、名稱 ${s.name}、市場 ${s.market === "US" ? "美股" : "台股"}、產業 ${industryLabel}${s.indices?.length ? `、指數 ${s.indices.join("／")}` : ""}${s.listing ? `、${s.listing}` : ""}${s.mktcap_rank ? `、台股市值排名 ${s.mktcap_rank}` : ""}。`,
      `篩選資料（日期 ${props.dataDate}）：${s.price_is_latest_close ? "最新收盤" : "現價"} ${currency}${fmtPrice(s.price)}（${s.price_date} 收盤${s.price_is_latest_close && s.price_source ? `・${s.price_source}` : ""}）；三個月最大回撤 ${s.max_drawdown_3m_pct.toFixed(1)}%（高點 ${fmtPrice(s.dd_high_price)} 於 ${s.dd_high_date} → 低點 ${fmtPrice(s.dd_low_price)} 於 ${s.dd_low_date}）；半年低點 ${fmtPrice(s.low_6m)}（${s.low_6m_date}），現價距半年低點 +${s.dist_from_6m_low_pct.toFixed(1)}%。價格為調整後收盤價口徑${s.market === "TW" ? "，台股現價為未調整收盤" : ""}。`,
      analysis
        ? [
            `既有深度分析（分析日期 ${analysisDate}，過去一年財報與法說）：`,
            `財報趨勢：${analysis.financials_1y.summary.slice(0, 900)}`,
            `產業週期：${analysis.industry_cycle.slice(0, 500)}`,
            `產品定位／研發：${analysis.product_positioning_rd.slice(0, 500)}`,
            `挑戰：${analysis.challenges.join("；").slice(0, 600)}`,
            `機會：${analysis.opportunities.join("；").slice(0, 600)}`,
            `關鍵驗證指標：${analysis.key_verification_indicators.join("；").slice(0, 500)}`,
          ].join("\n")
        : "此檔尚無深度分析，僅有篩選價格數據（待分析）。",
    ]
      .join("\n")
      .slice(0, 3900),
  };

  return (
    <div className="pb-16">
      {/* Floating back button: fixed at the left edge so it stays visible
          and tappable however far the analysis page is scrolled. */}
      <button
        type="button"
        onClick={props.onBack}
        aria-label={props.backLabel}
        className="bottom-safe-offset-6 fixed left-4 z-30 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-lg"
      >
        ← {props.backLabel}
      </button>

      <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-2xl font-bold">
          <span className="num">{s.code}</span> {s.name}
        </h2>
        <Badge tone="plain">{s.market === "US" ? "美股" : "台股"}</Badge>
        {props.isTracked && <Badge tone="amber">追蹤清單</Badge>}
        {props.isTracked && !condPass && (
          <Badge tone="plain">未符合目前條件・因追蹤列入</Badge>
        )}
        {props.isNew && <Badge tone="new">NEW</Badge>}
        <FreshnessBadge
          freshness={reportFreshness(
            analysis ? analysisDate : undefined,
            props.dataDate,
          )}
          analysisDate={analysisDate}
        />
        {props.research && <ResearchBadge state={props.research} />}
      </div>
      {props.isNew && (
        <p className="mt-1 text-sm font-medium">
          本次每週更新新進清單
          {props.firstSeen ? `（首次出現 ${props.firstSeen}）` : ""}
        </p>
      )}
      <p className="mt-1 text-sm text-[var(--dim)]">
        {analysis?.industry ?? s.industry}
        {s.sub_industry && s.sub_industry !== s.industry
          ? `・${s.sub_industry}`
          : ""}
        {s.indices && s.indices.length > 0 ? `・${s.indices.join("／")}` : ""}
        {s.listing ? `・${s.listing}` : ""}
        {s.mktcap_rank ? `・市值排名 ${s.mktcap_rank}` : ""}
      </p>
      {analysis && (
        <p className="mt-1 text-sm text-[var(--dim)]">
          深度分析日期 <span className="num">{analysisDate}</span>
          {reportFreshness(analysisDate, props.dataDate) === "stale" &&
            "（已過期：報告距清單日期逾 28 天）"}
          {"（深度分析）"}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <span className="num text-xl font-bold">
          {s.market === "US" ? "US$" : "NT$"}
          {fmtPrice(s.price)}
        </span>
        <span className="text-sm text-[var(--dim)]">
          {s.price_is_latest_close
            ? `最新收盤 ${s.price_date}（最近交易日，非即時報價）`
            : `${s.price_date} 收盤`}
        </span>
        <span className="num font-semibold text-[var(--down)]">
          三個月最大回撤 {s.max_drawdown_3m_pct.toFixed(1)}%
        </span>
      </div>
      <div className="mt-3">
        <ExportPdfButton
          label="導出深度分析 PDF"
          ariaLabel={`導出 ${s.code} ${s.name} 深度分析報告 PDF`}
          build={() =>
            buildStockPdfSpec({
              stock: s,
              analysis,
              analysisDate,
              analysisOriginLabel: "深度分析",
              featured: props.featured,
              dimensions,
              dataDate: props.dataDate,
              isTracked: props.isTracked,
              condPass,
              ev,
              step1: props.step1,
            })
          }
        />
        <button
          type="button"
          onClick={props.onOpenResearch}
          aria-label={`${
            !props.research
              ? "深入調研"
              : props.research.status === "active"
                ? "繼續調研"
                : "查看調研紀錄"
          } ${s.code} ${s.name}`}
          className="ml-2 min-h-11 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 text-sm font-semibold"
        >
          {!props.research
            ? "深入調研 →"
            : props.research.status === "active"
              ? `調研中・第 ${props.research.currentStage} 階 →`
              : props.research.decision === "eliminate"
                ? "淘汰紀錄／重開 →"
                : "調研紀錄 →"}
        </button>
      </div>
      {props.isTracked && (
        <details className="mt-2 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6">
          <summary className="min-h-11 cursor-pointer font-semibold">
            追蹤中{!condPass ? "・未符合目前跌深條件，因追蹤列入" : ""}
          </summary>
          <p>
            {"此檔在追蹤清單中。"}
            目前判定：條件一{ev.cond1 ? "符合" : "未符合"}（{props.step1.drawdownWindowDays} 天窗最大回撤{" "}
            <span className="num">{s.max_drawdown_3m_pct.toFixed(1)}%</span>，門檻 &gt; {props.step1.drawdownThresholdPct}%）；條件二
            {ev.cond2 ? "符合" : "未符合"}（半年低點 <span className="num">{fmtPrice(s.low_6m)}</span> 於 {s.low_6m_date}，現價距低點{" "}
            <span className="num">+{s.dist_from_6m_low_pct.toFixed(1)}%</span>）。
          </p>
        </details>
      )}
      <section
        aria-label="投資屬性"
        className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 className="text-sm font-bold">投資屬性</h3>
          {analysis && (
            <InvestmentTagBadges tags={resolveInvestmentTags(analysis)} />
          )}
        </div>
        {analysis ? (
          <div className="mt-2">
            <InvestmentTagBasisList analysis={analysis} />
          </div>
        ) : (
          <p className="mt-1 text-sm text-[var(--dim)]">
            ○ 待分析，尚無投資屬性標籤。
          </p>
        )}
      </section>

      <FeaturedDetailBlock featured={props.featured} />

      <div className="mt-3">
        <PricePath stock={s} />
      </div>

      <TechnicalIndicators stock={s} />

      <InlineAddAnalysis stock={inlineStock} onStarted={props.onAnalysisStarted} />

      <h3 className="mt-6 text-base font-bold">深度分析</h3>
      {hiddenCount > 0 && (
        <p className="mt-1 text-xs text-[var(--dim)]">
          有 {hiddenCount} 個維度已停用未顯示。
        </p>
      )}

      {analysis ? (
        <div className="mt-4 space-y-6">
          {enabledDims.map((d) => (
            <section key={d.id}>
              <h4 className="border-b border-[var(--border)] pb-1 text-[15px] font-bold">
                {d.name}
              </h4>
              <div className="mt-2">
                <DimensionContent dimension={d} analysis={analysis} />
              </div>
            </section>
          ))}
          <details>
            <summary className="min-h-11 cursor-pointer border-b border-[var(--border)] pb-1 text-[15px] font-bold">
              來源
            </summary>
            <ul className="mt-2 space-y-1.5 text-sm">
              {analysis.sources.map((src) => (
                <li key={src.url}>
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[var(--teal)] underline"
                  >
                    {src.title}
                  </a>
                  {src.date && (
                    <span className="num ml-2 text-xs text-[var(--dim)]">
                      {src.date}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </details>
        </div>
      ) : (
        <div className="mt-4 rounded-xl bg-[var(--amber-bg)] p-4">
          <p className="font-semibold text-[var(--amber)]">待分析</p>
          <p className="mt-1 text-sm leading-6">
            深度分析待進行，完成後本頁自動顯示。分析依目前啟用的{" "}
            {enabledDims.length} 個維度進行：
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-6">
            {enabledDims.map((d) => (
              <li key={d.id}>
                {d.name}
                {d.note && <span className="text-[var(--dim)]"> — {d.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 管理 page (2026-12-22 改版): 同步與同意、資料狀態、維護資訊、說明 ⓘ。
// 篩選／精選條件與分析維度／分析觸發設定不顯示、不提供編輯入口（純訂閱）；
// 已存設定不刪除，分析流程沿用既有預設／已存值。ⓘ 只留概要。
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 追蹤排程（管理頁，2026-12-24 市場任務派工、取消客製化）：台股／美股
// 各一組固定時程市場任務，任務內含該市場追蹤清單；增減個股自動編輯
// 對應市場任務清單。此區唯讀顯示固定時程與待收斂操作數，無設定入口。
// ---------------------------------------------------------------------------

function TrackingScheduleSection() {
  const query = useQuery({
    queryKey: ["trackingScheduleConfig"],
    queryFn: () => api.getTrackingConfig({}),
  });
  const fmt = (rows: { time: string; type: string }[] | undefined) =>
    rows
      ? rows
          .map((r) => `${r.type === "anchor" ? "每日查核" : "查核"} ${r.time}`)
          .join("・")
      : "";
  return (
    <section
      aria-label="追蹤排程"
      className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <h3 className="text-base font-bold">追蹤排程</h3>
      {query.isPending ? (
        <p className="mt-1 text-sm text-[var(--dim)]" role="status">
          載入排程…
        </p>
      ) : query.isError || !query.data ? (
        <p className="mt-1 text-sm text-[var(--dim)]" role="status">
          排程載入失敗，請重新整理。
        </p>
      ) : (
        <div>
          <p className="mt-1 text-sm leading-6">
            台股查核時間：{fmt(query.data.schedule.TW)}（週一至週五）
          </p>
          <p className="mt-1 text-sm leading-6">
            美股查核時間：{fmt(query.data.schedule.US)}
            （22:00 週一至週五、01:00／05:30 週二至週六）
          </p>
          <p className="mt-1 text-sm leading-6" role="status">
            待確認操作 <strong className="num">{query.data.pendingOps}</strong>{" "}
            筆{query.data.pendingOps > 0 ? "（每 10 分鐘自動重試）" : ""}
          </p>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            台北時間，每日查核含週末。查核時間固定；加入／移除追蹤股會自動更新查核清單。
          </p>
        </div>
      )}
    </section>
  );
}

// 安裝程式化（2026-12-23 觸發、2026-12-24 全修復）：管理頁觸發
// install.py 的 plan／update（派工執行，狀態持久化於
// install_operations，agent 以 reportInstallOperation 回寫；本區讀
// getInstallOperation，running 時每 5 秒輪詢，重整後狀態仍在）。
// 腳本機制照實：host 白名單＋tarball sha256 記錄＋staged health，
// 不做簽章驗證；update 只套程式，清單＋報告另由後端拉取；個人
// 追蹤／調研／同步狀態不覆蓋；無本地備份／自動還原，版本回朔以
// GitHub ref 重跑 update。update 頁內二次確認；同步同意與此分開。
type InstallOperationView = ApiResponse<
  typeof api,
  "getInstallOperation"
>["operation"];

function InstallOperationStatus(props: { op: NonNullable<InstallOperationView> }) {
  const { op } = props;
  const label = op.operation === "plan" ? "檢查更新" : "套用更新";
  const running = op.status === "running" || op.status === "pending";
  const r = op.result;
  const diffTotal =
    r && (r.changedCount != null || r.addedCount != null || r.removedCount != null)
      ? (r.changedCount ?? 0) + (r.addedCount ?? 0) + (r.removedCount ?? 0)
      : null;
  return (
    <div
      className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] p-3"
      role="status"
    >
      <p className="text-sm font-semibold leading-6">
        {label}
        {running
          ? `執行中…（自 ${fmtTaipei(op.startedAt)} 起，台北時間）`
          : op.status === "done"
            ? `已完成（${op.finishedAt ? fmtTaipei(op.finishedAt) : fmtTaipei(op.startedAt)}，台北時間）`
            : `失敗（${op.finishedAt ? fmtTaipei(op.finishedAt) : fmtTaipei(op.startedAt)}，台北時間）`}
      </p>
      {running && (
        <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
          Muse 正在執行安裝腳本，結果會自動顯示在這裡，不需重新整理。
        </p>
      )}
      {op.status === "done" && r && (
        <div className="mt-1 space-y-1 text-sm leading-6">
          {r.summary && <p>{r.summary}</p>}
          {op.operation === "plan" &&
            (r.hasUpdate === false ? (
              <p>已是最新版。</p>
            ) : r.hasUpdate === true ? (
              <p>
                有更新{diffTotal != null ? `，差 ${diffTotal} 檔` : ""}
                {r.changedCount != null ? `（變更 ${r.changedCount} 檔` : ""}
                {r.addedCount != null ? `、新增 ${r.addedCount} 檔` : ""}
                {r.removedCount != null ? `、移除 ${r.removedCount} 檔` : ""}
                {r.changedCount != null ? "）" : ""}。
              </p>
            ) : null)}
          {op.operation === "plan" && r.changedFiles.length > 0 && (
            <p className="break-all">
              變更檔案：
              {r.changedFiles.slice(0, 50).join("、")}
              {r.changedFiles.length > 50
                ? `…等共 ${r.changedFiles.length} 檔`
                : ""}
            </p>
          )}
          {op.operation === "plan" && r.installedCommitSha && (
            <p className="num break-all">
              已安裝 commit {r.installedCommitSha.slice(0, 12)}
              {r.sourceCommitSha
                ? `／最新 commit ${r.sourceCommitSha.slice(0, 12)}`
                : ""}
            </p>
          )}
          {op.operation === "update" && r.appliedCommitSha && (
            <p className="num break-all">
              已更新至版本 {r.appliedCommitSha.slice(0, 12)}
              {r.removedFilesCount != null
                ? `，移除舊檔 ${r.removedFilesCount} 個`
                : ""}
              。
            </p>
          )}
          {r.stagedHealth && <p>staged health：{r.stagedHealth}</p>}
        </div>
      )}
      {op.status === "failed" && op.error && (
        <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6">
          {op.error}
        </p>
      )}
    </div>
  );
}

function InstallOperationSection() {
  const [message, setMessage] = useState("");
  const [confirming, setConfirming] = useState(false);
  const queryClient = useQueryClient();
  const opQuery = useQuery({
    queryKey: ["installOperation"],
    queryFn: () => api.getInstallOperation({}),
    // 執行中每 5 秒確認一次回寫狀態，完成／失敗即停。
    refetchInterval: (query) => {
      const status = query.state.data?.operation?.status;
      return status === "running" || status === "pending" ? 5000 : false;
    },
  });
  const op = opQuery.data?.operation ?? null;
  const running = op?.status === "running" || op?.status === "pending";
  const run = useMutation({
    mutationFn: (args: {
      operation: "plan" | "update";
      confirmed: boolean;
    }) => api.requestInstallOperation(args),
    onSuccess: (r) => {
      setMessage(r.message);
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ["installOperation"] });
    },
    onError: (e) =>
      setMessage(e instanceof Error ? e.message : "安裝操作送出失敗"),
  });
  const busy = run.isPending || running;
  return (
    <section
      aria-label="安裝與更新"
      className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <h3 className="text-base font-bold">安裝／更新</h3>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        更新只換程式，不覆蓋追蹤／調研／同步狀態；清單與報告另外取得。程式更新不做簽章驗證。沒有自動還原，退回舊版需指定 GitHub 版本重跑更新。更新確認與同步同意分開。
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => run.mutate({ operation: "plan", confirmed: false })}
          className="min-h-11 rounded-md border border-[var(--border)] px-3 text-sm font-semibold disabled:opacity-50"
        >
          檢查更新
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setConfirming(true)}
          className="min-h-11 rounded-md bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
        >
          套用更新
        </button>
      </div>
      {confirming && !running && (
        <div className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-alt)] p-3">
          <p className="text-sm leading-6">
            套用更新？只下載並更新程式，不覆蓋追蹤／調研／同步狀態；程式更新不做簽章驗證，也沒有自動還原。
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run.mutate({ operation: "update", confirmed: true })
              }
              className="min-h-11 rounded-md bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
            >
              確認套用更新
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
              className="min-h-11 rounded-md border border-[var(--border)] px-3 text-sm font-semibold disabled:opacity-50"
            >
              取消
            </button>
          </div>
        </div>
      )}
      {message && (
        <p className="mt-2 text-sm leading-6" role="status">
          {message}
        </p>
      )}
      {op && <InstallOperationStatus op={op} />}
    </section>
  );
}

function ManagementView(props: {
  featured: FeaturedSnapshotView;
  listAccessDenied: boolean;
  analysisProgress: AnalysisProgress | undefined;
  analyzed: number;
  stale: number;
  pending: number;
  listTotal: number;
  onOpenResearchSession: (sessionId: string) => void;
}) {
  const syncStatus = useSyncStatus().data;
  const joinsQuery = useQuery({
    queryKey: ["universeJoins"],
    queryFn: () => api.getUniverseJoins({}),
    // 待產出期間每 15 秒確認一次（與加入母體閘門的 pending 輪詢
    // 同步），報告 ready 後即停，不再等重新整理才翻狀態。
    refetchInterval: (query) =>
      query.state.data?.joins.some((j) => j.status === "pending")
        ? 15000
        : false,
  });
  const joins = joinsQuery.data?.joins ?? [];
  const pendingJoins = joins.filter((j) => j.status === "pending");
  const release = syncStatus?.release;
  return (
    <div>
      <h2 className="text-2xl font-bold">管理</h2>

      {/* 1. 同步與同意：狀態、關閉／刪除、同步說明 ⓘ */}
      <SyncSettingsSection />

      {/* 1b. 追蹤排程：固定市場任務（唯讀） */}
      <TrackingScheduleSection />

      {/* 1c. 安裝程式化：install.py plan／update 觸發 */}
      <InstallOperationSection />

      {/* 2. 資料狀態 */}
      <section
        aria-label="資料狀態"
        className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
      >
        <h3 className="text-base font-bold">資料狀態</h3>
        {props.listAccessDenied ? (
          <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
            未同意期間不顯示清單日期與報告狀態，也無法新增追蹤/調研；同意後在此查看。
          </p>
        ) : (
          <ul className="mt-2 space-y-1 text-sm leading-6">
            <li>
              清單資料日期：美股{" "}
              {release?.baseDates.US ?? props.featured.meta.base_dates.US}
              、台股 {release?.baseDates.TW ?? props.featured.meta.base_dates.TW}
              {release?.appliedReleaseId
                ? "・已套用最新清單"
                : syncStatus?.listAccess === "locked"
                  ? "・本地資料"
                  : "・尚未取得最新清單"}
            </li>
            <li>
              上次檢查最新清單：
              {release?.lastCheckedAt
                ? `${fmtTaipei(release.lastCheckedAt)}（台北時間）`
                : "—"}
              {release?.lastStatus === "failed" &&
                "・最新清單檢查未完成，已保留目前清單"}
              {release?.publishedAt &&
                `・最新清單發布 ${fmtTaipei(release.publishedAt)}（台北時間）`}
            </li>
            <li>
              報告新鮮度：✓ 已分析 {props.analyzed - props.stale} 檔・◐
              已過期 {props.stale} 檔・○ 待分析 {props.pending} 檔（目前清單{" "}
              {props.listTotal} 檔）
            </li>
            <li>
              已取得報告：
              {joinsQuery.isPending
                ? "載入中…"
                : joins.length === 0
                  ? "尚無加入紀錄"
                  : pendingJoins.length === 0
                    ? `${joins.length} 檔已取得報告，無待產出`
                    : `待產出 ${pendingJoins.length} 檔：${pendingJoins
                        .map((j) => `${j.code} ${j.name}`)
                        .join("、")}`}
            </li>
          </ul>
        )}
      </section>

      {/* 3. 維護資訊（收合）：排程常駐、調研量測／稽核、深度分析進度 */}
      <details className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
        <summary className="min-h-11 cursor-pointer text-base font-bold">
          維護資訊
        </summary>
        <div className="mt-3 space-y-5">
          <ScheduleMaintenanceSection />
          {!props.listAccessDenied && (
            <AnalysisProgressSection
              progress={props.analysisProgress}
              analyzed={props.analyzed}
              stale={props.stale}
              pending={props.pending}
              total={props.listTotal}
            />
          )}
        </div>
      </details>

      {/* 量測彙總／產業包／逐檔治理已移統計介面（2026-12-24 定案），使用者管理頁不再顯示；資料記錄不變。 */}
      {/* 4. 說明（收合）：ⓘ 只留概要，不顯示條件／門檻／權重明細 */}
      {!props.listAccessDenied && (
        <details className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <summary className="min-h-11 cursor-pointer text-base font-bold">
            ⓘ 清單與評分方式
          </summary>
          <p className="mt-2 text-sm leading-6">
            清單依統一條件每週更新；精選為四維評分，未經歷史驗證，研究工具、不是買賣建議。
          </p>
        </details>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scheduled deep-analysis progress （待分析個股陸續排程分析進度）
// Counts are against the list currently shown (current conditions); queue
// status and free-plan weekly usage are as reported by the scheduling task —
// the interface only displays them.
// ---------------------------------------------------------------------------

type AnalysisProgress = ApiResponse<typeof api, "getAnalysisProgress">;

const ANALYSIS_STATUS_LABEL: Record<AnalysisProgress["status"], string> = {
  not_started: "尚未開始",
  running: "進行中",
  paused_usage: "已暫停",
  completed: "全部完成",
};

function fmtMaybeTaipei(value: string): string {
  return value.includes("T") && !Number.isNaN(Date.parse(value))
    ? `${fmtTaipei(value)}（台北時間）`
    : value;
}

function AnalysisProgressSection(props: {
  progress: AnalysisProgress | undefined;
  analyzed: number;
  stale: number;
  pending: number;
  total: number;
}) {
  const { progress, analyzed, stale, pending, total } = props;
  const pct = total > 0 ? Math.round((analyzed / total) * 1000) / 10 : 0;
  const status = progress?.status;
  const usagePct = progress?.usagePct ?? null;
  return (
    <details
      aria-label="深度分析進度"
      className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <summary className="min-h-11 cursor-pointer text-sm font-semibold">
        維護資訊・深度分析進度（✓ 已分析 {analyzed - stale}・◐ 已過期 {stale}・○ 待分析 {pending}）
        {status === "paused_usage" ? "・已暫停" : ""}
      </summary>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-bold">深度分析進度</h2>
        {status ? (
          <Badge
            tone={
              status === "completed"
                ? "teal"
                : status === "paused_usage"
                  ? "amber"
                  : status === "running"
                    ? "teal"
                    : "plain"
            }
          >
            {`排程狀態：${ANALYSIS_STATUS_LABEL[status]}`}
          </Badge>
        ) : (
          <span className="text-xs text-[var(--dim)]">排程狀態載入中…</span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label="已分析比例"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="mt-2 h-2.5 overflow-hidden rounded-full bg-[var(--surface-alt)]"
      >
        <div
          className="h-full rounded-full bg-[var(--teal)]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-1.5 text-sm">
        已分析 <strong className="num">{analyzed - stale}</strong> 檔・已過期{" "}
        <strong className="num">{stale}</strong> 檔・待分析{" "}
        <strong className="num">{pending}</strong> 檔（目前清單{" "}
        <span className="num">{total}</span> 檔，<span className="num">{pct}%</span>
        ）
      </p>
      <div className="mt-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
          <span className="text-[var(--dim)]">本週用量</span>
          <span>
            {usagePct === null ? (
              <>尚無排程回報</>
            ) : (
              <>
                <span className="num">{usagePct}%</span>（僅供參考）
              </>
            )}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label="本週用量"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={usagePct ?? 0}
          className="relative mt-1 h-2 overflow-hidden rounded-full bg-[var(--surface-alt)]"
        >
          <div
            className="h-full rounded-full bg-[var(--dim)]"
            style={{ width: `${Math.min(usagePct ?? 0, 100)}%` }}
          />
        </div>
      </div>
      {progress?.current && status === "running" && (
        <p className="mt-2 text-sm">
          正在分析：
          <span className="num font-semibold">{progress.current.code}</span>{" "}
          {progress.current.name}
          {progress.current.market === "US" ? "（美股）" : "（台股）"}
        </p>
      )}
      {progress?.note && (
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">{progress.note}</p>
      )}
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        {progress?.nextRunAt && <>下次排程 {fmtMaybeTaipei(progress.nextRunAt)}。</>}
        {progress?.progressUpdatedAt && (
          <>狀態回報於 {fmtTaipei(progress.progressUpdatedAt)}（台北時間）。</>
        )}
        待分析＝尚無報告；已過期＝報告日期距清單日期逾 28 天。
      </p>
      {progress && progress.recent.length > 0 && (
        <div className="mt-2 border-t border-[var(--border)] pt-2">
          <h3 className="text-sm font-semibold">最近完成</h3>
          <ul className="mt-1 space-y-0.5 text-sm">
            {progress.recent.slice(0, 5).map((r) => (
              <li key={`${r.market}:${r.code}`} className="flex flex-wrap gap-x-2">
                <span className="num font-semibold">{r.code}</span>
                <span>{r.name || "（名稱未回報）"}</span>
                <span className="text-xs text-[var(--dim)]">
                  {r.market === "US" ? "美股" : "台股"}・分析日期 {r.analysisDate}
                  ・寫入 {fmtTaipei(r.updatedAt)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}

// ---------------------------------------------------------------------------
// Main app
// ---------------------------------------------------------------------------

type MarketTab = "ALL" | "US" | "TW";
type CondFilter = "all" | "cond1" | "cond2" | "both";
type StatusFilter = "all" | "done" | "stale" | "pending";
type SortKey =
  | "drawdown"
  | "distLow"
  | "priceDesc"
  | "priceAsc"
  | "code"
  | "rsiAsc"
  | "rsiDesc"
  | "biasMa20Asc"
  | "volumeRatioDesc";

const PAGE_SIZE = 60;

export function App() {
  const queryClient = useQueryClient();
  // Subscription gate (2026-12-22): locked = local production (full
  // display, zero backend requests); consented =
  // display + authorized release pull; denied =
  // 精選/篩選清單 + reports hidden behind a consent empty state.
  // Tracking / research are never gated.
  const syncQuery = useSyncStatus();
  const syncStatus = syncQuery.data;
  const listAccess = syncStatus?.listAccess;
  const listDenied = listAccess === "denied";
  const [releaseNotice, setReleaseNotice] = useState("");
  // 開啟介面自抓已收市股價 (2026-12-23 架構修正）: no central price
  // pack / backend distribution / daily cron — opening the interface
  // asks the server to fetch only stocks lagging each market's latest
  // closed session. Background only: first paint never waits for it,
  // and the quiet status line shows price dates + 更新中／失敗.
  const [priceRefreshPhase, setPriceRefreshPhase] = useState<
    "idle" | "updating" | "done" | "failed"
  >("idle");
  const [priceRefreshNotice, setPriceRefreshNotice] = useState("");
  const priceRefreshInFlight = useRef(false);
  const runPriceRefreshRef = useRef<() => void>(() => {});
  runPriceRefreshRef.current = () => {
    if (priceRefreshInFlight.current) return;
    priceRefreshInFlight.current = true;
    setPriceRefreshPhase("updating");
    void api
      .refreshPricesOnOpen({})
      .then((data) => {
        priceRefreshInFlight.current = false;
        if (data.status === "skipped_gate") {
          setPriceRefreshPhase("idle");
          setPriceRefreshNotice("");
          return;
        }
        setPriceRefreshPhase(data.ok ? "done" : "failed");
        setPriceRefreshNotice(
          data.status === "up_to_date"
            ? "已是最新收市日"
            : data.status === "updated"
              ? `已更新 ${data.applied} 檔`
              : data.status === "throttled"
                ? "剛檢查過，稍後開啟再試"
                : "部分未更新，保留舊價，下次開啟重試",
        );
        if (data.applied > 0) void queryClient.invalidateQueries();
      })
      .catch(() => {
        priceRefreshInFlight.current = false;
        setPriceRefreshPhase("failed");
        setPriceRefreshNotice("股價更新未完成，保留舊價，下次開啟重試");
      });
  };
  const releaseMutation = useMutation({
    mutationFn: (args: { force: boolean; quiet?: boolean }) =>
      api.checkListRelease({ force: args.force }),
    onSuccess: (data, args) => {
      // Auto-check on open stays quiet when nothing changed (already
      // up to date / throttled / bundle carries no pack yet — the
      // pack state line below already labels that); a manual check
      // always reports, and any applied list/pack or failure is
      // surfaced so a kept old snapshot is never silent.
      if (!args.quiet || data.applied || data.packApplied || !data.ok) {
        setReleaseNotice(data.message);
      }
      void queryClient.invalidateQueries();
      if (data.applied) runPriceRefreshRef.current();
    },
    onError: () => {
      // Quiet failure: keep the old release and pack snapshot.
      setReleaseNotice(
        "最新清單檢查未完成，已保留目前清單，稍後開啟介面會自動重試。",
      );
    },
  });
  const releaseMutateRef = useRef(releaseMutation.mutate);
  releaseMutateRef.current = releaseMutation.mutate;
  const releaseAutoTried = useRef(false);
  useEffect(() => {
    if (!syncStatus || releaseAutoTried.current) return;
    // Consent gate: only a consented install checks on open. Locked
    // (local production) and denied (unconsented) installs trigger
    // nothing here and the server makes zero requests for them.
    if (syncStatus.listAccess !== "consented") return;
    // 開啟介面觸發檢查 (2026-12-23): check when this week's release
    // is not applied yet (no applied release, or its base date
    // predates this week's Monday, Taipei) OR when the industry-pack
    // snapshot lags — never applied, behind the applied release
    // sequence, or expired (>28 days) — even if the list is current.
    // Server throttles repeats (6h / 30m) and any failure keeps the
    // old list and old pack snapshot. Oldest market base date
    // decides the list side: if either market is still on last
    // week's release, check for this week's.
    const appliedBase = [
      syncStatus.release.baseDates.US,
      syncStatus.release.baseDates.TW,
    ]
      .filter((d): d is string => Boolean(d))
      .sort()
      .at(0);
    const taipeiToday = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const [ty = 1970, tm = 1, td = 1] = taipeiToday.split("-").map(Number);
    const todayUtc = Date.UTC(ty, tm - 1, td);
    const monday = new Date(
      todayUtc -
        ((new Date(todayUtc).getUTCDay() + 6) % 7) * 86400000,
    )
      .toISOString()
      .slice(0, 10);
    const appliedSequence =
      syncStatus.release.appliedReleaseId &&
      /^\d+$/.test(syncStatus.release.appliedReleaseId)
        ? Number(syncStatus.release.appliedReleaseId)
        : null;
    const pack = syncStatus.packSnapshot;
    const packStale =
      pack.sequence === null ||
      pack.expired ||
      (appliedSequence !== null && pack.sequence < appliedSequence);
    if (
      !syncStatus.release.appliedReleaseId ||
      !appliedBase ||
      appliedBase < monday ||
      packStale
    ) {
      releaseAutoTried.current = true;
      releaseMutateRef.current({ force: false, quiet: true });
    }
  }, [syncStatus]);
  // Trigger once per interface open, as soon as the access state is
  // known: locked (local, zero return) and consented installs both
  // self-fetch public closes; denied installs have no list yet and
  // trigger nothing (the server also fetches zero for them). The
  // server fetches only lagging stocks, so an up-to-date open is a
  // single cheap check with zero Yahoo requests.
  const priceRefreshAutoTried = useRef(false);
  useEffect(() => {
    if (!syncStatus || priceRefreshAutoTried.current) return;
    if (syncStatus.listAccess === "denied") return;
    priceRefreshAutoTried.current = true;
    runPriceRefreshRef.current();
  }, [syncStatus]);
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
  });
  // Weekly-refreshed screening universe; null universe = bundled baseline.
  const screeningQuery = useQuery({
    queryKey: ["screening"],
    queryFn: () => api.getScreening({}),
    // 15s while a refresh runs; otherwise 60s so a weekly update lands
    // in place on the open screen instead of needing a page reload
    // (which used to reset the view). Refetch keeps prior data mounted.
    refetchInterval: (query) =>
      query.state.data?.status === "running" ? 15000 : 60000,
  });
  const screening = screeningQuery.data;
  // Scheduled deep-analysis progress: queue status, free-plan weekly usage,
  // and the keys the queue has already written back.
  const progressQuery = useQuery({
    queryKey: ["analysisProgress"],
    queryFn: () => api.getAnalysisProgress({}),
    refetchInterval: 60000,
  });
  const analysisProgress = progressQuery.data;
  // Tracking list (same query key as TrackingView): tracked stocks are
  // unconditionally in the screening list, whatever the drawdown/low
  // conditions say, so the list pool needs their keys; the 精選 tracked
  // section is also overlaid from this list (below). Null until loaded —
  // source="tracking" extras then act as the tracked proxy. Add/remove/
  // restore/re-analyze invalidate this query, so changes reflect at
  // once; the interval additionally picks up analyses completing (5s
  // while queued/analyzing, matching TrackingView) and tracking changes
  // made outside this page (60s, like the analysis-progress poll).
  const trackingQuery = useQuery({
    queryKey: ["tracking"],
    queryFn: () => api.getTracking({}),
    refetchInterval: (query) =>
      query.state.data?.stocks.some(
        (s) => s.status === "queued" || s.status === "analyzing",
      )
        ? 5000
        : 60000,
  });
  // v19 精選 snapshot: server-saved computation overrides the bundled
  // 2026-12-18 baseline. Grades/scores come from the snapshot; the
  // tracked section, 風報比 and next verification points are overlaid
  // from the live tracking list below, and the merged result feeds the
  // 精選 page, the stock detail block and the PDF export so they agree.
  const featuredQuery = useQuery({
    queryKey: ["featured"],
    queryFn: () => api.getFeatured({}),
    // Pick up a recomputed snapshot in place (60s, like the other
    // polls) instead of only after a reload.
    refetchInterval: 60000,
  });
  const featuredSnapshotRaw =
    featuredQuery.data?.snapshot ?? EMPTY_FEATURED;
  const listLoading =
    !syncStatus || screeningQuery.isPending || featuredQuery.isPending;
  // 調研 live state overlay for 精選 rows / banner / stock page: merged at
  // render from research_sessions, never written into the v19 snapshot,
  // so eliminations and active stages survive the weekly recomputation.
  const researchQuery = useQuery({
    queryKey: ["researchState"],
    queryFn: () => api.getResearchState({}),
    refetchInterval: 60000,
  });
  const researchByKey = useMemo(
    () =>
      new Map(
        (researchQuery.data?.states ?? []).map((r) => [r.key, r] as const),
      ),
    [researchQuery.data],
  );
  // No research pilot seed ships in this build: 調研 starts blank.
  const trackedKeySet = useMemo(
    () =>
      trackingQuery.data
        ? new Set(
            trackingQuery.data.stocks.map(
              (t) =>
                `${t.market}:${t.market === "US" ? t.code.toUpperCase() : t.code}`,
            ),
          )
        : null,
    [trackingQuery.data],
  );
  const analysisKeySet = useMemo(
    () =>
      new Set<string>([
        ...Object.keys(analysisProgress?.analysisDates ?? {}),
        ...(analysisProgress?.analyzedKeys ?? []),
      ]),
    [analysisProgress?.analyzedKeys, analysisProgress?.analysisDates],
  );
  // 投資屬性標籤 by stock key: stored analyses come from the server
  // (written tags, or rule-derived there for older writes); the bundled 23
  // are derived here from the bundled text unless a stored version
  // overrides them. Pending stocks have no entry and show no tags.
  const tagsByKey = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [key, tags] of Object.entries(
      analysisProgress?.investmentTags ?? {},
    )) {
      map.set(key, tags);
    }
    return map;
  }, [analysisProgress?.investmentTags]);
  const analysisDateByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const [key, date] of Object.entries(
      analysisProgress?.analysisDates ?? {},
    )) {
      map.set(key, date);
    }
    return map;
  }, [analysisProgress?.analysisDates]);
  // Tracked additions （方案一）: bundled PATH/U/6209 are already in the
  // bundled universe; manual adds written between refreshes arrive as
  // screening.trackingExtras and merge in here (deduped by key), marked
  // source="tracking" extras (no source badge is shown).
  const universe: Stock[] = useMemo(() => {
    const base = screening?.universe ?? [];
    const present = new Set(base.map((s) => stockKey(s)));
    const extras = (screening?.trackingExtras ?? []).filter(
      (s) => !present.has(stockKey(s as Stock)),
    ) as Stock[];
    const merged = extras.length > 0 ? [...base, ...extras] : base;
    // Daily latest-close overlay for tracked stocks （每日股價更新）:
    // when the tracked record's latest close is newer than (or the
    // same date as) the snapshot price, display/sort/dist-from-low
    // all use it with its date; non-tracked rows are untouched and
    // drawdown/low/indicators stay snapshot口徑.
    const latestByKey = new Map(
      (trackingQuery.data?.stocks ?? [])
        .filter(
          (t) =>
            t.latestPrice !== null &&
            t.latestPrice !== undefined &&
            Number.isFinite(t.latestPrice) &&
            t.latestPrice > 0 &&
            /^\d{4}-\d{2}-\d{2}$/.test(t.latestPriceDate ?? ""),
        )
        .map((t) => [
          `${t.market}:${t.market === "US" ? t.code.toUpperCase() : t.code}`,
          t,
        ]),
    );
    if (latestByKey.size === 0) return merged;
    return merged.map((s) => {
      const t = latestByKey.get(stockKey(s));
      if (!t || t.latestPrice === null || t.latestPrice === undefined)
        return s;
      if (t.latestPriceDate < s.price_date) return s;
      return {
        ...s,
        price: t.latestPrice,
        price_date: t.latestPriceDate,
        dist_from_6m_low_pct:
          s.low_6m > 0
            ? (t.latestPrice / s.low_6m - 1) * 100
            : s.dist_from_6m_low_pct,
        price_is_latest_close: true,
        price_source: t.latestPriceSource ?? "",
      };
    });
  }, [screening?.universe, screening?.trackingExtras, trackingQuery.data]);
  // Live tracking overlay on the 精選 snapshot: a stock added to
  // tracking after the computation (群創 3481 on 2026-12-18) leaves the
  // ranking for the tracked section with its 風報比 / verification point
  // from the tracking record; a removed stock returns to the ranking.
  // Until the tracking list loads, the snapshot shows as computed.
  const featuredSnapshot = useMemo(
    () =>
      mergeFeaturedWithTracking(
        featuredSnapshotRaw,
        trackingQuery.data ? trackingQuery.data.stocks : null,
        universe,
      ),
    [featuredSnapshotRaw, trackingQuery.data, universe],
  );
  const featuredByKey = useMemo(
    () =>
      new Map(
        featuredSnapshot.stocks.map((s) => [
          featuredKey(s.market, s.code),
          s,
        ]),
      ),
    [featuredSnapshot],
  );
  const meta: DisplayMeta = screening?.meta ?? {
    generated: "—",
    price_dates: { US: "—", TW: "—" },
  };
  const newKeySet = useMemo(
    () => new Set(screening?.newKeys ?? []),
    [screening?.newKeys],
  );
  const [refreshNotice, setRefreshNotice] = useState("");
  const refreshMutation = useMutation({
    mutationFn: () => api.refreshScreening({}),
    onSuccess: (data) => {
      setRefreshNotice(data.message);
      void screeningQuery.refetch();
    },
    onError: (error) =>
      setRefreshNotice(
        error instanceof Error ? error.message : "更新啟動失敗，請再試一次。",
      ),
  });
  // Stored settings are read-only in the interface: no condition /
  // dimension / analysis-trigger editing entry points. The saved values
  // (or defaults) still drive screening and analysis display, and the
  // stored row is never rewritten from here.
  const [settings, setSettings] = useState<Settings | null>(null);

  useEffect(() => {
    if (settings === null && !settingsQuery.isPending) {
      setSettings(settingsQuery.data?.settings ?? DEFAULT_SETTINGS);
    }
  }, [settings, settingsQuery.isPending, settingsQuery.data]);

  // Navigation + filter state is persisted (uiState.ts) so a reload —
  // manual refresh or the shell reloading after an interface update —
  // returns to this exact screen instead of resetting to 精選.
  const uiReady = useUiStateReady();
  const [selectedKey, setSelectedKey] = usePersistedState<string | null>(
    "selectedKey",
    null,
  );
  const [viewRaw, setView] = usePersistedState<
    "featured" | "tracking" | "screening" | "research" | "management" | "conditions"
  >("view", "featured");
  // Legacy persisted "conditions" (pre-2026-12-22 管理頁改版） maps to 管理.
  const view = viewRaw === "conditions" ? "management" : viewRaw;
  // Open research workspace (single-stock page) and where it was entered
  // from, so its floating back button returns there （回調研／回精選／
  // 回清單／回追蹤清單； from a stock detail page it returns to that page).
  const [researchSessionId, setResearchSessionId] =
    usePersistedState<string | null>("researchSessionId", null);
  const [researchOrigin, setResearchOrigin] = usePersistedState<
    "featured" | "screening" | "tracking" | "research"
  >("researchOrigin", "research");
  const [researchReturnToDetail, setResearchReturnToDetail] =
    usePersistedState("researchReturnToDetail", false);
  const [researchReturnKey, setResearchReturnKey] =
    usePersistedState<string | null>("researchReturnKey", null);
  const [researchNotice, setResearchNotice] = useState("");
  // Which list the open stock-detail page was entered from, so its floating
  // back button returns there （精選 → 回精選；篩選清單 → 回清單；追蹤清單 →
  // 回追蹤清單）.
  const [detailOrigin, setDetailOrigin] = usePersistedState<
    "featured" | "screening" | "tracking"
  >("detailOrigin", "featured");
  // Scroll position of each list when a detail page was opened from it,
  // restored on return. Null = not opened from it this session; after a
  // reload the persisted per-screen scroll position is the fallback.
  const listScrollRef = useRef<
    Record<"featured" | "screening" | "tracking" | "research", number | null>
  >({
    featured: null,
    screening: null,
    tracking: null,
    research: null,
  });
  const [marketTab, setMarketTab] = usePersistedState<MarketTab>(
    "screeningMarketTab",
    "ALL",
  );
  const [condFilter, setCondFilter] = usePersistedState<CondFilter>(
    "screeningCondFilter",
    "all",
  );
  const [industry, setIndustry] = usePersistedState<string>(
    "screeningIndustry",
    "all",
  );
  const [statusFilter, setStatusFilter] = usePersistedState<StatusFilter>(
    "screeningStatusFilter",
    "all",
  );
  const [search, setSearch] = usePersistedState("screeningSearch", "");
  const [sort, setSort] = usePersistedState<SortKey>(
    "screeningSort",
    "drawdown",
  );
  const [onlyNew, setOnlyNew] = usePersistedState("screeningOnlyNew", false);
  const [onlyTracking, setOnlyTracking] = usePersistedState(
    "screeningOnlyTracking",
    false,
  );
  const [tagFilter, setTagFilter] = usePersistedState<string[]>(
    "screeningTagFilter",
    [],
  );
  const [showCount, setShowCount] = usePersistedState(
    "screeningShowCount",
    PAGE_SIZE,
  );

  // Reset the visible-row count when the user changes a filter — but not
  // for the restored filter values themselves, or a reload would shrink
  // an expanded list back to one page and lose the scroll position.
  const showCountGuardRef = useRef(false);
  useEffect(() => {
    if (!uiReady) return;
    if (!showCountGuardRef.current) {
      showCountGuardRef.current = true;
      return;
    }
    setShowCount(PAGE_SIZE);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marketTab, condFilter, industry, statusFilter, search, sort, onlyNew, onlyTracking, tagFilter, uiReady]);

  const step1 = settings?.step1 ?? DEFAULT_SETTINGS.step1;
  const dimensions = settings?.step2.dimensions ?? DEFAULT_SETTINGS.step2.dimensions;

  const indicatorsAvailable = useMemo(
    () => indicatorsReady(universe),
    [universe],
  );
  const evaluated = useMemo(
    () =>
      universe.map((s) => ({
        stock: s,
        ev: evalStock(s, step1, indicatorsAvailable),
      })),
    [universe, step1, indicatorsAvailable],
  );
  const matched = useMemo(() => evaluated.filter((x) => x.ev.pass), [evaluated]);
  const newInMatched = matched.filter((x) =>
    newKeySet.has(stockKey(x.stock)),
  ).length;
  // Tracked stocks are unconditionally in the screening list: every stock
  // on the tracking list that is in the universe shows in the default list
  // and gets an analysis, whether or not it passes the drawdown/low
  // conditions (e.g. Unity). A stock that entered the universe only via
  // tracking (source="tracking") leaves the list once removed from
  // tracking, even if it happens to pass; original-universe stocks stay
  // governed by the conditions alone once untracked.
  const isTracked = (s: Stock) =>
    trackedKeySet
      ? trackedKeySet.has(stockKey(s))
      : s.source === "tracking";
  const trackedInUniverse = useMemo(
    () => evaluated.filter((x) => isTracked(x.stock)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [evaluated, trackedKeySet],
  );
  const listPool = useMemo(
    () =>
      evaluated.filter(
        (x) =>
          isTracked(x.stock) ||
          // 加入母體個股比照追蹤股無條件列入篩選清單進行分析
          // （來源不顯示標示）。
          x.stock.source === "joined" ||
          (x.ev.pass &&
            !(x.stock.source === "tracking" && trackedKeySet !== null)),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [evaluated, trackedKeySet],
  );
  const listUS = listPool.filter((x) => x.stock.market === "US").length;
  const listTW = listPool.length - listUS;
  const analyzedInList = listPool.filter((x) =>
    analysisKeySet.has(stockKey(x.stock)),
  ).length;
  const pendingInList = listPool.length - analyzedInList;
  const staleInList = listPool.filter(
    (x) =>
      reportFreshness(
        analysisDateByKey.get(stockKey(x.stock)),
        meta.generated,
      ) === "stale",
  ).length;
  // Per-tag counts among the current list (analyzed stocks only), shown on
  // the 投資屬性 filter chips.
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { stock: s } of listPool) {
      for (const tag of tagsByKey.get(stockKey(s)) ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return counts;
  }, [listPool, tagsByKey]);

  const industries = useMemo(() => {
    const pool =
      marketTab === "ALL"
        ? universe
        : universe.filter((s) => s.market === marketTab);
    return [...new Set(pool.map((s) => s.industry))].sort((a, b) =>
      a.localeCompare(b, "zh-Hant"),
    );
  }, [marketTab, universe]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    // Base pool is the screening list: condition passers plus every tracked
    // stock (unconditionally, pass or not). Market/industry/status/tag/
    // search filters below still apply to tracked stocks; the condition
    // filter （條件一/二） also applies when explicitly chosen.
    const pool = onlyTracking ? trackedInUniverse : listPool;
    const rows = pool.filter(({ stock: s, ev }) => {
      if (onlyNew && !newKeySet.has(stockKey(s))) return false;
      if (marketTab !== "ALL" && s.market !== marketTab) return false;
      if (condFilter === "cond1" && !ev.cond1) return false;
      if (condFilter === "cond2" && !ev.cond2) return false;
      if (condFilter === "both" && !(ev.cond1 && ev.cond2)) return false;
      if (industry !== "all" && s.industry !== industry) return false;
      const freshness = reportFreshness(
        analysisDateByKey.get(stockKey(s)),
        meta.generated,
      );
      if (statusFilter === "done" && freshness !== "done") return false;
      if (statusFilter === "stale" && freshness !== "stale") return false;
      if (statusFilter === "pending" && freshness !== "pending") return false;
      // 投資屬性多選：任一所選標籤符合即可（待分析者無標籤、不入選）。
      if (
        tagFilter.length > 0 &&
        !(tagsByKey.get(stockKey(s)) ?? []).some((t) => tagFilter.includes(t))
      )
        return false;
      if (
        q &&
        !s.code.toLowerCase().includes(q) &&
        !s.ticker.toLowerCase().includes(q) &&
        !s.name.toLowerCase().includes(q)
      )
        return false;
      return true;
    });
    // Indicator sorts put stocks without that indicator last.
    const indSort =
      (pick: (s: Stock) => number | null, dir: 1 | -1) =>
      (a: Stock, b: Stock) => {
        const va = pick(a);
        const vb = pick(b);
        if (va === null && vb === null) return 0;
        if (va === null) return 1;
        if (vb === null) return -1;
        return (va - vb) * dir;
      };
    const by: Record<SortKey, (a: Stock, b: Stock) => number> = {
      drawdown: (a, b) => a.max_drawdown_3m_pct - b.max_drawdown_3m_pct,
      distLow: (a, b) => a.dist_from_6m_low_pct - b.dist_from_6m_low_pct,
      priceDesc: (a, b) => b.price - a.price,
      priceAsc: (a, b) => a.price - b.price,
      code: (a, b) => a.code.localeCompare(b.code),
      rsiAsc: indSort((s) => s.indicators?.rsi14 ?? null, 1),
      rsiDesc: indSort((s) => s.indicators?.rsi14 ?? null, -1),
      biasMa20Asc: indSort((s) => s.indicators?.bias_ma20_pct ?? null, 1),
      volumeRatioDesc: indSort((s) => s.indicators?.volume_ratio ?? null, -1),
    };
    return rows.sort((x, y) => by[sort](x.stock, y.stock));
  }, [listPool, trackedInUniverse, onlyTracking, marketTab, condFilter, industry, statusFilter, search, sort, onlyNew, tagFilter, tagsByKey, newKeySet, analysisDateByKey, meta.generated]);

  const selected = selectedKey
    ? universe.find((s) => stockKey(s) === selectedKey)
    : undefined;
  const universeKeySet = useMemo(
    () => new Set(universe.map((s) => stockKey(s))),
    [universe],
  );
  // Slim universe for the manual-add stock resolution （代號或名稱定位）:
  // local matching covers the bundled baseline even before a refresh.
  const universeSlim = useMemo(
    () =>
      listDenied
        ? []
        : universe.map((s) => ({
        code: s.code,
        name: s.name,
        market: s.market,
        industry: s.industry,
        subIndustry: s.sub_industry ?? "",
          })),
    [universe, listDenied],
  );

  // The SDK's generated root ([data-generated-space-root], position
  // fixed + overflow auto) is the scroll container — window does not
  // scroll, and the inner .hatch-space-root div never scrolls either.
  // Read/write scroll position on it, plus the window/scrolling element
  // as fallbacks for other hosts.
  const scrollTargets = (): HTMLElement[] =>
    [
      document.querySelector<HTMLElement>("[data-generated-space-root]"),
      document.querySelector<HTMLElement>(".hatch-space-root"),
      document.scrollingElement as HTMLElement | null,
    ].filter((el): el is HTMLElement => el !== null);
  const getScrollTop = () =>
    Math.max(window.scrollY, ...scrollTargets().map((el) => el.scrollTop));
  const setScrollTop = (top: number) => {
    window.scrollTo({ top });
    for (const el of scrollTargets()) el.scrollTop = top;
  };

  // --- Stay on the same screen across reloads -------------------------
  // Identity of the screen currently showing; its scroll position is
  // saved (throttled) under this key and restored after a reload.
  const screenKey = researchSessionId
    ? `research:${researchSessionId}`
    : selectedKey
      ? `detail:${selectedKey}`
      : `view:${view}`;
  const screenKeyRef = useRef(screenKey);
  screenKeyRef.current = screenKey;
  const uiReadyRef = useRef(uiReady);
  uiReadyRef.current = uiReady;
  // The screen restored on load (its detail page must not be forced to
  // the top the way a freshly opened one is) and whether the initial
  // scroll restore is still running (saving is suppressed meanwhile, so
  // a not-yet-grown page cannot overwrite the saved position with a
  // clamped smaller one).
  const restoredScreenKeyRef = useRef<string | null>(null);
  const restoringScrollRef = useRef(false);
  const restoreDoneRef = useRef(false);

  useEffect(() => {
    if (!uiReady || restoreDoneRef.current) return;
    restoreDoneRef.current = true;
    const key = screenKeyRef.current;
    restoredScreenKeyRef.current = key;
    const target = getSavedScroll(key);
    if (target <= 0) return;
    restoringScrollRef.current = true;
    let finished = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = () => {
      if (finished) return;
      finished = true;
      restoringScrollRef.current = false;
      timers.forEach(clearTimeout);
      window.removeEventListener("pointerdown", finish);
      window.removeEventListener("wheel", finish);
      window.removeEventListener("touchstart", finish);
      window.removeEventListener("keydown", finish);
    };
    // Any user interaction takes over from the restore.
    window.addEventListener("pointerdown", finish, { passive: true });
    window.addEventListener("wheel", finish, { passive: true });
    window.addEventListener("touchstart", finish, { passive: true });
    window.addEventListener("keydown", finish);
    // Content arrives asynchronously (tracking list, stored analysis,
    // research workspace), so re-assert the position as the page grows
    // until it can actually reach the saved offset.
    for (const ms of [0, 100, 300, 700, 1300, 2200]) {
      timers.push(
        setTimeout(() => {
          if (finished) return;
          if (screenKeyRef.current !== key) {
            finish();
            return;
          }
          setScrollTop(target);
        }, ms),
      );
    }
    timers.push(setTimeout(finish, 2600));
    return () => {
      const wasFinished = finished;
      finish();
      // StrictMode remount: allow the restore to run again.
      if (!wasFinished) restoreDoneRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiReady]);

  // Save the current screen's scroll position as the user scrolls
  // (throttled; silent — never re-renders), and flush on hide/unload
  // so the last position survives an update reload.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const saveNow = () => {
      if (!uiReadyRef.current || restoringScrollRef.current) return;
      saveScroll(screenKeyRef.current, getScrollTop());
    };
    const onScroll = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        saveNow();
      }, 400);
    };
    const onHide = () => {
      saveNow();
      flushUiState();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") onHide();
    };
    document.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A restored detail page whose stock has since left the universe
  // (weekly refresh) falls back to the list it was opened from instead
  // of showing that list under a stale detail identity. Wait for the
  // screening query to settle first: tracking extras join the universe
  // only when it lands.
  useEffect(() => {
    if (!uiReady || !selectedKey || selected || screeningQuery.isPending) {
      return;
    }
    setSelectedKey(null);
    setView(detailOrigin);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiReady, selectedKey, selected, screeningQuery.isPending, detailOrigin]);

  const openDetail = (
    key: string,
    origin: "featured" | "screening" | "tracking",
  ) => {
    listScrollRef.current[origin] = getScrollTop();
    saveScroll(`view:${origin}`, getScrollTop());
    // Drop focus from the tapped list button: it stays mounted (hidden)
    // behind the detail page, and a focused hidden element makes the
    // browser scroll-anchor the detail page at the list's offset.
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setDetailOrigin(origin);
    setSelectedKey(key);
  };
  // Back from a detail page returns to the list it was opened from, at the
  // scroll position it was left (the tracking and featured lists also stay
  // mounted while hidden, so their expanded state survives the round
  // trip). From 精選， scroll the stock's own row back into view so the
  // return lands on that stock, not just the 精選 page top.
  const closeDetail = () => {
    const origin = detailOrigin;
    const key = selectedKey;
    setSelectedKey(null);
    setView(origin);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (origin === "featured" && key) {
          const row = document.querySelector(
            `[data-featured-key="${key}"]`,
          );
          if (row) {
            row.scrollIntoView({ block: "center" });
            return;
          }
        }
        setScrollTop(
          listScrollRef.current[origin] ?? getSavedScroll(`view:${origin}`),
        );
      }),
    );
  };

  const openResearchWorkspace = (
    sessionId: string,
    origin: "featured" | "screening" | "tracking" | "research",
    returnKey: string | null = null,
    returnToDetail = false,
  ) => {
    if (returnToDetail && selectedKey) {
      // Entered from the stock detail page: preserve its scroll for the
      // return, and leave the origin list's saved position untouched.
      saveScroll(`detail:${selectedKey}`, getScrollTop());
    } else {
      listScrollRef.current[origin] = getScrollTop();
      saveScroll(`view:${origin}`, getScrollTop());
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setResearchOrigin(origin);
    setResearchReturnKey(returnKey);
    setResearchReturnToDetail(returnToDetail);
    setResearchSessionId(sessionId);
    setResearchNotice("");
    requestAnimationFrame(() => setScrollTop(0));
  };
  const startResearchMutation = useMutation({
    mutationFn: (vars: {
      code: string;
      name: string;
      market: "US" | "TW";
      industry: string;
      entrySource: "featured" | "screening" | "tracking" | "stock_page";
      origin: "featured" | "screening" | "tracking";
      returnKey: string;
      returnToDetail: boolean;
    }) =>
      api.startResearch({
        code: vars.code,
        name: vars.name,
        market: vars.market,
        industry: vars.industry,
        entrySource: vars.entrySource,
      }),
    onSuccess: (r, vars) => {
      if (r.ok && r.sessionId) {
        void researchQuery.refetch();
        openResearchWorkspace(
          r.sessionId,
          vars.origin,
          vars.returnKey,
          vars.returnToDetail,
        );
      } else {
        setResearchNotice(r.message);
      }
    },
    onError: (e) =>
      setResearchNotice(
        e instanceof Error ? e.message : "建立調研失敗，請再試一次。",
      ),
  });
  // 第一步加入母體取得分析報告，ready 才接續 startResearch；
  // 既有調研開啟不走此流程。
  const researchJoinGate = useUniverseJoinGate<{
    code: string;
    name: string;
    market: "US" | "TW";
    industry: string;
    entrySource: "featured" | "screening" | "tracking" | "stock_page";
    origin: "featured" | "screening" | "tracking";
    returnKey: string;
    returnToDetail: boolean;
  }>("research", (payload) => startResearchMutation.mutate(payload));
  const openResearchForStock = (
    info: { code: string; name: string; market: "US" | "TW"; industry: string },
    origin: "featured" | "screening" | "tracking",
    returnToDetail = false,
  ) => {
    const key = `${info.market}:${info.code}`;
    const existing = researchByKey.get(key);
    if (existing) {
      openResearchWorkspace(existing.id, origin, key, returnToDetail);
      return;
    }
    setResearchNotice("");
    researchJoinGate.begin(info, {
      ...info,
      entrySource: returnToDetail ? "stock_page" : origin,
      origin,
      returnKey: key,
      returnToDetail,
    });
  };
  const closeResearch = () => {
    const origin = researchOrigin;
    const key = researchReturnKey;
    const toDetail = researchReturnToDetail;
    setResearchSessionId(null);
    setResearchReturnToDetail(false);
    if (toDetail) {
      // Back to the stock detail page at the position it was left.
      if (selectedKey) {
        const detailKey = selectedKey;
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            setScrollTop(getSavedScroll(`detail:${detailKey}`)),
          ),
        );
      }
      return;
    }
    setView(origin);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (origin === "featured" && key) {
          const row = document.querySelector(`[data-featured-key="${key}"]`);
          if (row) {
            row.scrollIntoView({ block: "center" });
            return;
          }
        }
        setScrollTop(
          listScrollRef.current[origin] ?? getSavedScroll(`view:${origin}`),
        );
      }),
    );
  };

  useEffect(() => {
    if (!selectedKey) return;
    // A detail page restored after a reload stays at its saved scroll
    // position; only a freshly opened one starts at the top.
    if (restoredScreenKeyRef.current === `detail:${selectedKey}`) {
      restoredScreenKeyRef.current = null;
      return;
    }
    const toTop = () => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      setScrollTop(0);
    };
    toTop();
    // Re-assert after paint and after the stored analysis resolves: hiding
    // the (tall) tracking list and late content growth can otherwise leave
    // the detail page anchored at the list's scroll offset.
    const raf = requestAnimationFrame(toTop);
    const timers = [120, 400].map((ms) => setTimeout(toTop, ms));
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
    };
  }, [selectedKey]);

  // Until the saved screen is known, show a placeholder rather than
  // flashing the default 精選 tab and then jumping to the restored
  // screen. With a local mirror this never shows; after an interface
  // update (new origin) it covers one fast round-trip.
  if (!uiReady) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto w-full max-w-3xl px-4 pt-4">
          <p className="text-sm text-[var(--dim)]" role="status">
            載入上次畫面…
          </p>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pt-4 pb-safe-offset-6">
        <nav
          aria-label="主要功能"
          className="mb-4 flex rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
        >
          {(
            [
              ["featured", "精選"],
              ["screening", "篩選清單"],
              ["tracking", "追蹤清單"],
              ["research", "調研"],
              ["management", "管理"],
            ] as const
          ).map(([value, label]) => {
            // While a detail/workspace page is open, highlight its origin.
            const active = researchSessionId
              ? researchOrigin === value
              : selected
                ? detailOrigin === value
                : view === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setView(value);
                  setSelectedKey(null);
                  setResearchSessionId(null);
                  setResearchReturnToDetail(false);
                }}
                className={`min-h-11 flex-1 whitespace-nowrap rounded-md px-0.5 py-2 text-sm font-semibold ${
                  active
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </nav>
        {!selected &&
          !researchSessionId &&
          !listDenied &&
          (view === "featured" ||
            view === "screening" ||
            view === "tracking") && (
            <p
              className="mb-3 text-xs leading-5 text-[var(--dim)]"
              role="status"
            >
              股價（最新收盤，非即時）美股 {meta.price_dates.US}・台股{" "}
              {meta.price_dates.TW}
              {priceRefreshPhase === "updating" && "・更新中…"}
              {priceRefreshPhase !== "updating" &&
                priceRefreshNotice &&
                `・${priceRefreshNotice}`}
            </p>
          )}
        {researchNotice && !researchSessionId && (
          <p className="mb-3 rounded-lg bg-[var(--amber-bg)] p-2 text-sm leading-6">
            {researchNotice}
          </p>
        )}
        {!researchSessionId && (
          <div className="mb-3 empty:mb-0">
            <UniverseJoinStatus gate={researchJoinGate} />
          </div>
        )}
        {researchSessionId && (
          <ResearchWorkspace
            sessionId={researchSessionId}
            backLabel={
              researchReturnToDetail
                ? "回個股頁"
                : researchOrigin === "featured"
                  ? "回精選"
                  : researchOrigin === "tracking"
                    ? "回追蹤清單"
                    : researchOrigin === "screening"
                      ? "回清單"
                      : "回調研"
            }
            onBack={closeResearch}
            onDeleted={(message) => {
              closeResearch();
              setResearchNotice(message);
            }}
            onOpenSession={(id) =>
              openResearchWorkspace(id, researchOrigin, researchReturnKey)
            }
            featuredInfo={(() => {
              if (listDenied) return null;
              const st = [...researchByKey.values()].find(
                (r) => r.id === researchSessionId,
              );
              const f = st
                ? featuredByKey.get(featuredKey(st.market, st.code))
                : undefined;
              return f
                ? { grade: f.grade, score: f.score_total }
                : null;
            })()}
          />
        )}
        {selected && !researchSessionId && listDenied && (
          <ListAccessEmpty
            title="個股分析報告"
            onGoManagement={() => {
              setSelectedKey(null);
              setView("management");
            }}
          />
        )}
        {selected && !researchSessionId && !listDenied && (
          <StockDetail
            stock={selected}
            dataDate={meta.generated}
            isNew={newKeySet.has(stockKey(selected))}
            firstSeen={screening?.firstSeen[stockKey(selected)]}
            step1={step1}
            dimensions={dimensions}
            isTracked={isTracked(selected)}
            featured={featuredByKey.get(
              featuredKey(selected.market, selected.code),
            )}
            research={researchByKey.get(stockKey(selected))}
            onOpenResearch={() =>
              openResearchForStock(
                {
                  code: selected.code,
                  name: selected.name,
                  market: selected.market,
                  industry: selected.industry,
                },
                detailOrigin,
                true,
              )
            }
            backLabel={
              detailOrigin === "tracking"
                ? "回追蹤清單"
                : detailOrigin === "featured"
                  ? "回精選"
                  : "回清單"
            }
            onBack={closeDetail}
            onAnalysisStarted={() => {
              setSelectedKey(null);
              setView("tracking");
            }}
          />
        )}
        {/* Kept mounted (hidden) while a detail page opened from 精選 is
            showing, so 「回精選」 returns to the same market tab and
            expanded state it was left in (scroll restored by
            closeDetail), instead of resetting to 美股前 20. */}
        {(view === "featured" ||
          (selected && detailOrigin === "featured") ||
          (researchSessionId && researchOrigin === "featured")) && (
          <div
            className={selected || researchSessionId ? "hidden" : undefined}
          >
            {listDenied ? (
              <ListAccessEmpty
                title="精選清單"
                onGoManagement={() => setView("management")}
              />
            ) : listLoading ? (
              <p className="text-sm text-[var(--dim)]" role="status">
                載入中…
              </p>
            ) : (
              <>
                {listAccess === "consented" && (
                  <p className="mb-3 text-xs leading-5 text-[var(--dim)]" role="status">
                    最新清單・資料日期美股{" "}
                    {syncStatus?.release.baseDates.US ??
                      featuredSnapshot.meta.base_dates.US}
                    、台股{" "}
                    {syncStatus?.release.baseDates.TW ??
                      featuredSnapshot.meta.base_dates.TW}
                    {syncStatus?.release.lastStatus === "failed" &&
                      "・最新清單檢查未完成，已保留目前清單"}
                    {syncStatus?.release.lastStatus === "pack_failed" &&
                      "・共享背景更新未完成，已保留舊版"}
                    {syncStatus &&
                      syncStatus.packSnapshot.sequence === null &&
                      "・共享背景尚未取得（開啟介面自動檢查）"}
                    {syncStatus?.packSnapshot.expired &&
                      "・共享背景已過期（逾 28 天），開啟介面自動檢查新版"}
                    {releaseNotice && `・${releaseNotice}`}
                  </p>
                )}
            <FeaturedView
              snapshot={featuredSnapshot}
              savedAt={featuredQuery.data?.savedAt ?? null}
              researchByKey={researchByKey}
              activeResearch={researchQuery.data?.active ?? []}
              onOpenResearch={(stock) =>
                openResearchForStock(
                  {
                    code: stock.code,
                    name: stock.name,
                    market: stock.market,
                    industry: stock.industry,
                  },
                  "featured",
                )
              }
              onGoResearch={() => setView("research")}
              universeKeys={universeKeySet}
              onOpen={(key) => openDetail(key, "featured")}
              tagsByKey={tagsByKey}
            />
              </>
            )}
          </div>
        )}
        {(view === "research" ||
          (researchSessionId && researchOrigin === "research")) && (
          <div className={researchSessionId ? "hidden" : undefined}>
            <ResearchView
              onOpen={(id) => openResearchWorkspace(id, "research")}
              universe={universeSlim}
            />
          </div>
        )}
        {!selected && !researchSessionId && view === "management" && (
          <ManagementView
            featured={featuredSnapshot}
            listAccessDenied={listDenied}
            analysisProgress={analysisProgress}
            analyzed={analyzedInList}
            stale={staleInList}
            pending={pendingInList}
            listTotal={listPool.length}
            onOpenResearchSession={(id) =>
              openResearchWorkspace(id, "research")
            }
          />
        )}
        {/* Kept mounted (hidden) while a detail page opened from the
            tracking list is showing, so the expanded stock, sort, and
            scroll position survive the round trip. */}
        {(view === "tracking" ||
          (selected && detailOrigin === "tracking") ||
          (researchSessionId && researchOrigin === "tracking")) && (
          <div
            className={selected || researchSessionId ? "hidden" : undefined}
          >
            <TrackingView
              universeKeys={universeKeySet}
              universe={universeSlim}
              onOpenAnalysis={(code, market) =>
                openDetail(`${market}:${code}`, "tracking")
              }
              onOpenResearch={(code, name, market) =>
                openResearchForStock(
                  {
                    code,
                    name,
                    market,
                    industry:
                      universe.find(
                        (u) => u.code === code && u.market === market,
                      )?.industry ?? "",
                  },
                  "tracking",
                )
              }
            />
          </div>
        )}
        {!selected && !researchSessionId && view === "screening" && listDenied && (
          <ListAccessEmpty
            title="篩選清單"
            onGoManagement={() => setView("management")}
          />
        )}
        {!selected && !researchSessionId && view === "screening" && listLoading && (
          <p className="text-sm text-[var(--dim)]" role="status">
            載入中…
          </p>
        )}
        {!selected && !researchSessionId && view === "screening" && !listDenied && !listLoading && (
          <>
            {/* Summary */}
            <section aria-label="篩選結果摘要">
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <span className="text-3xl font-bold">
                  <span className="num">{listPool.length}</span>
                  <span className="ml-1 text-base font-medium">檔在清單</span>
                </span>
                <span className="text-sm text-[var(--dim)]">
                  美股 <span className="num">{listUS}</span>・台股{" "}
                  <span className="num">{listTW}</span>（符合條件{" "}
                  <span className="num">{matched.length}</span> 檔
                  {listPool.length !== matched.length
                    ? `，差額為追蹤／加入母體無條件列入與追蹤來源未追蹤排除的淨額`
                    : ""}
                  ）
                </span>
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]" role="status">
                資料至 {meta.price_dates.US.slice(5)}（美）・{meta.price_dates.TW.slice(5)}（台）・✓ 已分析 {analyzedInList - staleInList} 檔・◐ 已過期 {staleInList} 檔・○ 待分析 {pendingInList} 檔・研究篩選，不是買賣建議
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                <p className="min-w-0 flex-1 text-xs leading-5" role="status">
                  {screening?.status === "running" ? (
                    <span className="font-medium">
                      清單更新中…
                    </span>
                  ) : screening?.status === "failed" ? (
                    <span className="text-[var(--down)]">
                      更新失敗，保留舊資料
                      {screening.lastAttemptAt
                        ? `（${fmtTaipei(screening.lastAttemptAt)}）`
                        : ""}
                      ：{screening.error}
                    </span>
                  ) : screening?.lastUpdatedAt ? (
                    <span>
                      上次更新 {fmtTaipei(screening.lastUpdatedAt)}：新增{" "}
                      <strong className="num">{screening.addedCount ?? 0}</strong>{" "}
                      檔（標記 NEW）、移除{" "}
                      <strong className="num">{screening.removedCount ?? 0}</strong>{" "}
                      檔。
                    </span>
                  ) : listAccess === "consented" ? (
                    <span className="text-[var(--dim)]">
                      最新清單，資料日期美股{" "}
                      {syncStatus?.release.baseDates.US ?? meta.price_dates.US}
                      、台股{" "}
                      {syncStatus?.release.baseDates.TW ?? meta.price_dates.TW}
                      {syncStatus?.release.lastStatus === "failed"
                        ? "；最新清單檢查未完成，已保留目前清單，開啟介面會自動重試。"
                        : "；每週更新，開啟介面自動檢查新版。"}
                    </span>
                  ) : (
                    <span className="text-[var(--dim)]">
                      基準清單 {screening?.baselineDataDate ?? meta.generated}，每週一早上自動更新。
                    </span>
                  )}
                  {(refreshNotice || releaseNotice) && (
                    <span className="block text-[var(--dim)]">
                      {releaseNotice || refreshNotice}
                    </span>
                  )}
                </p>
                <button
                  type="button"
                  onClick={() =>
                    listAccess === "consented"
                      ? releaseMutation.mutate({ force: true })
                      : refreshMutation.mutate()
                  }
                  disabled={
                    screening?.status === "running" ||
                    refreshMutation.isPending ||
                    releaseMutation.isPending
                  }
                  className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-medium disabled:opacity-50"
                >
                  {screening?.status === "running"
                    ? "更新中…"
                    : releaseMutation.isPending
                      ? "檢查中…"
                      : listAccess === "consented"
                        ? "檢查最新清單"
                        : "立即更新清單"}
                </button>
              </div>
            </section>

            {/* Filters */}
            <section aria-label="清單篩選" className="mt-4">
              <div
                className="flex rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1"
                role="tablist"
                aria-label="市場"
              >
                {(
                  [
                    ["ALL", `全部 ${listPool.length}`],
                    ["US", `美股 ${listUS}`],
                    ["TW", `台股 ${listTW}`],
                  ] as [MarketTab, string][]
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={marketTab === value}
                    onClick={() => {
                      setMarketTab(value);
                      setIndustry("all");
                    }}
                    className={`flex-1 rounded-md px-2 py-1.5 text-sm font-medium ${
                      marketTab === value
                        ? "bg-[var(--accent)] text-[var(--on-accent)]"
                        : "text-[var(--dim)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label className="text-xs text-[var(--dim)]">
                  符合條件
                  <select
                    aria-label="符合條件篩選"
                    value={condFilter}
                    onChange={(e) => setCondFilter(e.target.value as CondFilter)}
                    className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
                  >
                    <option value="all">全部</option>
                    <option value="cond1">條件一（回撤）</option>
                    <option value="cond2">條件二（低點）</option>
                    <option value="both">兩者皆符合</option>
                  </select>
                </label>
                <label className="text-xs text-[var(--dim)]">
                  產業
                  <select
                    aria-label="產業篩選"
                    value={industry}
                    onChange={(e) => setIndustry(e.target.value)}
                    className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
                  >
                    <option value="all">全部產業</option>
                    {industries.map((ind) => (
                      <option key={ind} value={ind}>
                        {ind}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs text-[var(--dim)]">
                  分析狀態
                  <select
                    aria-label="分析狀態篩選"
                    value={statusFilter}
                    onChange={(e) =>
                      setStatusFilter(e.target.value as StatusFilter)
                    }
                    className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
                  >
                    <option value="all">全部</option>
                    <option value="done">已分析（未過期）</option>
                    <option value="stale">已過期</option>
                    <option value="pending">待分析</option>
                  </select>
                </label>
                <label className="text-xs text-[var(--dim)]">
                  排序
                  <select
                    aria-label="排序方式"
                    value={sort}
                    onChange={(e) => setSort(e.target.value as SortKey)}
                    className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
                  >
                    <option value="drawdown">回撤最深優先</option>
                    <option value="distLow">距半年低點最近</option>
                    <option value="priceDesc">現價高至低</option>
                    <option value="priceAsc">現價低至高</option>
                    <option value="code">代號</option>
                    <option value="rsiAsc">RSI(14) 低至高</option>
                    <option value="rsiDesc">RSI(14) 高至低</option>
                    <option value="biasMa20Asc">MA20 乖離低至高</option>
                    <option value="volumeRatioDesc">量比高至低</option>
                  </select>
                </label>
              </div>

              <input
                aria-label="搜尋代號或名稱"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜尋代號或名稱"
                className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
              />
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <Toggle
                  label={`只看新增（NEW ${newInMatched} 檔）`}
                  checked={onlyNew}
                  onChange={setOnlyNew}
                />
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                <Toggle
                  label={`只看追蹤中（${trackedInUniverse.length} 檔）`}
                  checked={onlyTracking}
                  onChange={setOnlyTracking}
                />
              </div>
              <div className="mt-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-xs font-medium text-[var(--dim)]">
                    投資屬性（可多選）
                  </span>
                  {tagFilter.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTagFilter([])}
                      className="rounded-md border border-[var(--border)] px-2 py-0.5 text-xs font-medium"
                    >
                      清除標籤篩選
                    </button>
                  )}
                </div>
                <div
                  className="mt-1.5 flex flex-wrap gap-1.5"
                  role="group"
                  aria-label="投資屬性標籤篩選"
                >
                  {INVESTMENT_TAG_META.map(({ tag, tone }) => {
                    const active = tagFilter.includes(tag);
                    const count = tagCounts.get(tag) ?? 0;
                    return (
                      <button
                        key={tag}
                        type="button"
                        aria-pressed={active}
                        aria-label={`投資屬性 ${tag}，目前清單 ${count} 檔`}
                        onClick={() =>
                          setTagFilter((prev) =>
                            active
                              ? prev.filter((t) => t !== tag)
                              : [...prev, tag],
                          )
                        }
                        className={`rounded-full border px-2.5 py-1 text-xs font-medium ${
                          active
                            ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                            : tone === "teal"
                              ? "border-[var(--border)] bg-[var(--teal-bg)] text-[var(--teal)]"
                              : tone === "amber"
                                ? "border-[var(--border)] bg-[var(--amber-bg)] text-[var(--amber)]"
                                : tone === "down"
                                  ? "border-[var(--border)] bg-[var(--down-bg)] text-[var(--down)]"
                                  : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--dim)]"
                        }`}
                      >
                        {tag} <span className="num">{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* List */}
            <section aria-label="標的清單" className="mt-3">
              <p className="text-xs text-[var(--dim)]">
                顯示 <span className="num">{Math.min(showCount, visible.length)}</span>{" "}
                / <span className="num">{visible.length}</span> 檔，點選查看分析
              </p>
              {visible.length === 0 ? (
                <div className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                  <p className="text-sm text-[var(--dim)]">沒有符合目前篩選的個股。</p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearch(""); setIndustry("all"); setCondFilter("all");
                      setStatusFilter("all"); setOnlyNew(false); setOnlyTracking(false);
                      setTagFilter([]);
                    }}
                    className="mt-2 min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
                  >
                    放寬篩選
                  </button>
                </div>
              ) : (
                <ul className="mt-2 divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
                  {visible.slice(0, showCount).map(({ stock: s, ev }) => {
                    const research = researchByKey.get(stockKey(s));
                    const freshness = reportFreshness(
                      analysisDateByKey.get(stockKey(s)),
                      meta.generated,
                    );
                    return (
                      <li key={stockKey(s)}>
                        <button
                          type="button"
                          onClick={() => openDetail(stockKey(s), "screening")}
                          aria-label={`查看 ${s.code} ${s.name} 分析`}
                          className="flex w-full items-center gap-3 px-3 py-2.5 text-left"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-baseline gap-x-2">
                              <span className="num font-bold">{s.code}</span>
                              <span className="truncate font-medium">{s.name}</span>
                              {newKeySet.has(stockKey(s)) && (
                                <Badge tone="new">NEW</Badge>
                              )}
                              {isTracked(s) && (
                                <Badge tone="amber">追蹤清單</Badge>
                              )}
                              {research && <ResearchBadge state={research} />}
                              {!ev.pass && (
                                <Badge tone="plain">
                                  未符合目前條件・因追蹤列入
                                </Badge>
                              )}
                              <span className="text-xs text-[var(--dim)]">
                                {s.market === "US" ? "美股" : "台股"}・{s.industry}
                              </span>
                            </span>
                            <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--dim)]">
                              <span className="num">
                                {s.market === "US" ? "US$" : "NT$"}
                                {fmtPrice(s.price)}
                              </span>
                              {s.price_is_latest_close && (
                                <span>最新收盤 {s.price_date}</span>
                              )}
                              <span>
                                距半年低點{" "}
                                <span className="num">
                                  +{s.dist_from_6m_low_pct.toFixed(1)}%
                                </span>
                              </span>
                              {freshness !== "pending" ? (
                                <>
                                  <FreshnessBadge
                                    freshness={freshness}
                                    analysisDate={analysisDateByKey.get(
                                      stockKey(s),
                                    )}
                                  />
                                  <InvestmentTagBadges
                                    tags={tagsByKey.get(stockKey(s)) ?? []}
                                    limit={REPRESENTATIVE_TAG_LIMIT}
                                  />
                                </>
                              ) : (
                                <Badge tone="amber">○ 待分析</Badge>
                              )}
                              {newKeySet.has(stockKey(s)) &&
                                screening?.firstSeen[stockKey(s)] && (
                                  <span>
                                    首次出現 {screening.firstSeen[stockKey(s)]}
                                  </span>
                                )}
                            </span>
                            {research?.decision === "eliminate" &&
                              research.status === "decided" && (
                                <span className="mt-1 block rounded-lg bg-[var(--surface-alt)] p-2 text-xs leading-5 text-[var(--dim)]">
                                  已淘汰（{research.decidedAt?.slice(0, 10)}）：
                                  {research.decisionReason}
                                  <span className="block">
                                    重開條件：
                                    {research.reopenConditions
                                      .map(
                                        (c) =>
                                          `${c.description}（${c.triggeredAt ? "已觸發，建議重審" : "未觸發"}）`,
                                      )
                                      .join("；")}
                                    。
                                  </span>
                                </span>
                              )}
                          </span>
                          <span className="shrink-0 text-right">
                            <span className="num block text-lg font-bold text-[var(--down)]">
                              {s.max_drawdown_3m_pct.toFixed(1)}%
                            </span>
                            <span className="block text-[11px] text-[var(--dim)]">
                              三個月最大回撤
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {visible.length > showCount && (
                <button
                  type="button"
                  onClick={() => setShowCount((n) => n + PAGE_SIZE)}
                  className="mt-3 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] py-2.5 text-sm font-medium"
                >
                  顯示更多（還有 {visible.length - showCount} 檔）
                </button>
              )}
            </section>

          </>
        )}
      </main>
      <SyncConsentGate />
    </div>
  );
}
