import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { UniverseJoinStatus, useUniverseJoinGate } from "./universeJoin";
import { usePersistedState } from "./uiState";
import {
ExportPdfButton,
pdfDateStamp,
pdfTodayLabel,
type PdfBlock,
type PdfDocumentSpec,
} from "./pdf";

const FIELDS = actionFields<typeof Actions>();

// ---------------------------------------------------------------------------
// 追蹤個股展示 + 新增個股分析（skill 點評並追蹤）
// ---------------------------------------------------------------------------

type Tracked = ApiResponse<typeof api, "getTracking">["stocks"][number];

export type AnalysisConditions = NonNullable<
  ApiResponse<typeof api, "getSettings">["settings"]
>["step2"]["analysis"];

export const DEFAULT_ANALYSIS_CONDITIONS: AnalysisConditions = {
  searchMonths: 6,
  createTracking: true,
  trackingFrequency: "skill",
};

// Skill: every frequency value resolves to the unified
// market-type set by listing market; legacy weekly/monthly values no
// longer create a low-frequency exception schedule.
export const TRACKING_FREQUENCY_LABELS: Record<
  AnalysisConditions["trackingFrequency"],
  string
> = {
  skill: "依上市市場統一（台股型／美股型）",
  daily: "依市場查核時間",
  weekly: "依上市市場（舊設定）",
  monthly: "依上市市場（舊設定）",
  event: "依上市市場，事件日加查",
};

/** Skill schedule-mode labels for the verified multi-job set.
 *  weekly/monthly are legacy-only and never shown as verified. */
export const SCHEDULE_MODE_LABELS: Record<string, string> = {
  tw: "台股型",
  us: "美股型",
  weekly: "台股／美股查核時間",
  monthly: "台股／美股查核時間",
};

export function scheduleJobIds(t: Tracked): string[] {
  const sch = t.detail.schedule;
  const ids = [...sch.cronIds];
  if (sch.cronId && !ids.includes(sch.cronId)) ids.unshift(sch.cronId);
  return ids;
}

/** Analysis conditions from the 管理 page, for mode hints. */
function useAnalysisConditions(): AnalysisConditions {
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
  });
  return settings.data?.settings?.step2.analysis ?? DEFAULT_ANALYSIS_CONDITIONS;
}

// Structured schedule-verification state (2026-12-19 FTNT fix): list and
// scheduled tasks never desync silently — verified shows the cron id,
// pending/failed/unknown are surfaced with retry.
type ScheduleOp = ApiResponse<typeof api, "getTracking">["scheduleOps"][number];

function scheduleLabel(t: Tracked): { text: string; tone: "teal" | "amber" | "down" | "plain" } {
  const sch = t.detail.schedule;
  switch (sch.status) {
    case "verified": {
      return { text: "", tone: "teal" };
    }
    case "pending":
      return { text: "查核排程建立中", tone: "amber" };
    case "failed":
      return { text: "查核中斷", tone: "down" };
    default:
      return { text: "查核狀態未記錄", tone: "amber" };
  }
}

function scheduleDetailText(t: Tracked): string {
  const sch = t.detail.schedule;
  const mode = SCHEDULE_MODE_LABELS[sch.mode];
  if (sch.status === "verified")
    return `查核排程正常${mode ? `（${mode}）` : ""}${sch.checkedAt ? `，核對於 ${sch.checkedAt}` : ""}。`;
  if (sch.status === "pending") return "查核排程建立中，完成前不宣稱追蹤完整建立。";
  if (sch.status === "failed")
    return `查核中斷${sch.error ? `：${sch.error}` : ""}。新證據可能漏接，請點「重試建立排程」。`;
  return "查核狀態未記錄，新證據可能漏接，請點「重試建立排程」。";
}

function lastCheckLabel(t: Tracked): string {
  const latest = t.detail.checks[0]?.date;
  if (latest) return `最後查核 ${latest}`;
  if (t.detail.schedule.checkedAt) return `最後查核 ${t.detail.schedule.checkedAt}`;
  return "尚未查核";
}

// Two-stage schedule alerting (2026-12-22 管理頁改版): anomalies are
// always resident on the 管理 page; the tracking page only surfaces
// them once unresolved for over 4 hours. Anomaly start is taken from
// the latest related schedule op when present, else the schedule
// check date / row update time.
export const SCHEDULE_ALERT_AFTER_MS = 4 * 3600 * 1000;
export function scheduleAnomalySince(
  t: Tracked,
  ops: ScheduleOp[] = [],
): number | null {
  if (t.detail.schedule.status === "verified") return null;
  const related = ops
    .filter(
      (o) =>
        (o.stockId === t.id ||
          o.stockId === `market:${t.market.toLowerCase()}`) &&
        o.status !== "verified" &&
        o.status !== "superseded",
    )
    .map((o) => Date.parse(o.createdAt))
    .filter((n) => !Number.isNaN(n));
  if (related.length > 0) return Math.min(...related);
  const checked = t.detail.schedule.checkedAt
    ? Date.parse(
        t.detail.schedule.checkedAt.includes("T")
          ? t.detail.schedule.checkedAt
          : `${t.detail.schedule.checkedAt}T00:00:00+08:00`,
      )
    : NaN;
  if (!Number.isNaN(checked)) return checked;
  const updated = Date.parse(t.updatedAt);
  return Number.isNaN(updated) ? null : updated;
}
export function scheduleAlertOverdue(
  t: Tracked,
  ops: ScheduleOp[] = [],
  now: number = Date.now(),
): boolean {
  const since = scheduleAnomalySince(t, ops);
  return since !== null && now - since > SCHEDULE_ALERT_AFTER_MS;
}
function opAlertOverdue(o: ScheduleOp, now: number = Date.now()): boolean {
  if (o.status === "verified" || o.status === "superseded") return false;
  const since = Date.parse(o.createdAt);
  return !Number.isNaN(since) && now - since > SCHEDULE_ALERT_AFTER_MS;
}

/** Outbox first-stage warning (2026-12-22): schedule still pending
 *  after 30 minutes shows on the tracking card; over 4 hours it
 *  escalates via scheduleAlertOverdue. The main-chat patrol converges
 *  unfinished ops every 10 minutes. */
export const SCHEDULE_PENDING_WARN_AFTER_MS = 30 * 60 * 1000;
export function schedulePendingOver30(
  t: Tracked,
  ops: ScheduleOp[] = [],
  now: number = Date.now(),
): boolean {
  if (t.detail.schedule.status !== "pending") return false;
  const since = scheduleAnomalySince(t, ops);
  return since !== null && now - since > SCHEDULE_PENDING_WARN_AFTER_MS;
}

function fmtOpAge(createdAt: string, now: number = Date.now()): string {
  const since = Date.parse(createdAt);
  if (Number.isNaN(since)) return "時長未知";
  const minutes = Math.max(0, Math.floor((now - since) / 60000));
  if (minutes < 60) return `${minutes} 分鐘`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小時 ${minutes % 60} 分鐘`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小時`;
}

// Mirrors the server-side detection: audio/video URLs go through the video
// viewpoint reconstruction skill before the critique skill.
const VIDEO_URL_RE =
  /(?:youtube\.com|youtu\.be|vimeo\.com|bilibili\.com|b23\.tv|twitch\.tv|dailymotion\.com|soundcloud\.com|spotify\.com\/episode|podcasts\.apple\.com|player\.fm|\.(?:mp4|mov|webm|mkv|mp3|m4a|wav|aac|ogg)(?:[?#]|$))/i;

function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return n.toLocaleString("zh-TW", {
    minimumFractionDigits: n < 100 ? 2 : 0,
    maximumFractionDigits: 2,
  });
}

function pct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
}

/** Daily latest close label, or null before the first refresh.
 *  Latest close is the most recent trading day's close (holidays keep
 *  that date), never a live quote and never the 風報比 basis. */
function latestClose(t: Tracked): { price: number; date: string; source: string } | null {
  if (
    t.latestPrice === null ||
    t.latestPrice === undefined ||
    !Number.isFinite(t.latestPrice) ||
    t.latestPrice <= 0 ||
    !t.latestPriceDate
  ) {
    return null;
  }
  return {
    price: t.latestPrice,
    date: t.latestPriceDate,
    source: t.latestPriceSource ?? "",
  };
}

interface Metrics {
  expectedReturn: number | null;
  downside: number | null;
  upside: number | null;
  rewardRisk: number | null;
  safetyMargin: number | null;
}

/** 2:1 reward/risk threshold line (2026-12-24：只顯示追蹤頁）.
 *  Derived locally on open from the structured valuation fields
 *  (expectedValue / bearValue / baseDate, written by the analysis) and
 *  the self-fetched latest close; nothing is stored, synced or notified.
 *  Null when the fields or the latest close are missing — line hidden. */
function rewardRiskThresholdLine(t: Tracked): string | null {
  const exp = t.detail.expectedValue;
  const bear = t.detail.bearValue;
  const latest = latestClose(t);
  if (
    exp === null ||
    bear === null ||
    bear === undefined ||
    !Number.isFinite(exp) ||
    !Number.isFinite(bear) ||
    bear <= 0 ||
    bear >= exp ||
    !t.detail.baseDate ||
    !latest
  ) {
    return null;
  }
  const threshold = (exp + 2 * bear) / 3;
  if (!(threshold > 0)) return null;
  const distance = ((latest.price - threshold) / threshold) * 100;
  const relation =
    Math.abs(distance) < 0.05
      ? "現價持平"
      : distance > 0
        ? `現價高 ${distance.toFixed(1)}%`
        : `現價低 ${Math.abs(distance).toFixed(1)}%`;
  return `2:1 門檻 ${t.currency}${fmt(threshold)}，${relation}`;
}

function metrics(t: Tracked): Metrics {
  const base = t.detail.basePrice;
  const exp = t.detail.expectedValue;
  const values = t.detail.scenarios.map((s) => s.value);
  const bear =
    t.detail.bearValue ?? (values.length ? Math.min(...values) : null);
  const bull = values.length ? Math.max(...values) : null;
  if (!base || base <= 0) {
    return { expectedReturn: null, downside: null, upside: null, rewardRisk: null, safetyMargin: null };
  }
  const expectedReturn = exp !== null ? ((exp - base) / base) * 100 : null;
  const downside = bear !== null ? ((bear - base) / base) * 100 : null;
  const upside = bull !== null ? ((bull - base) / base) * 100 : null;
  const rewardRisk =
    exp !== null && bear !== null && base > bear
      ? (exp - base) / (base - bear)
      : null;
  const safetyMargin = exp !== null && exp > 0 ? ((exp - base) / exp) * 100 : null;
  return { expectedReturn, downside, upside, rewardRisk, safetyMargin };
}

function Chip(props: { tone?: "down" | "teal" | "amber" | "plain"; children: string }) {
  const cls =
    props.tone === "down"
      ? "bg-[var(--down-bg)] text-[var(--down)]"
      : props.tone === "teal"
        ? "bg-[var(--teal-bg)] text-[var(--teal)]"
        : props.tone === "amber"
          ? "bg-[var(--amber-bg)] text-[var(--amber)]"
          : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return (
    <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${cls}`}>
      {props.children}
    </span>
  );
}

const STATUS_LABEL: Record<Tracked["status"], string> = {
  queued: "排隊中",
  analyzing: "分析中",
  done: "追蹤中",
  failed: "分析失敗",
};

function ScenarioBar({ t }: { t: Tracked }) {
  const scenarios = [...t.detail.scenarios].sort((a, b) => b.value - a.value);
  if (scenarios.length === 0) return null;
  const totalProb = scenarios.reduce((s, x) => s + x.probability, 0) || 100;
  const tones = ["var(--teal)", "var(--dim)", "var(--down)", "var(--amber)"];
  return (
    <div>
      <div
        className="flex h-3 overflow-hidden rounded"
        role="img"
        aria-label={scenarios
          .map((s) => `${s.label} ${s.probability}% 價值 ${fmt(s.value)}`)
          .join("；")}
      >
        {scenarios.map((s, i) => (
          <div
            key={s.label}
            style={{
              width: `${(s.probability / totalProb) * 100}%`,
              background: tones[Math.min(i, tones.length - 1)],
              opacity: i === 1 ? 0.45 : 0.85,
            }}
          />
        ))}
      </div>
      <div className="mt-2 space-y-1.5">
        {scenarios.map((s, i) => (
          <div key={s.label} className="text-sm">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span
                className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
                style={{ background: tones[Math.min(i, tones.length - 1)] }}
                aria-hidden
              />
              <span className="font-semibold">{s.label}</span>
              <span className="num">{s.probability}%</span>
              <span className="num font-bold">
                {t.currency}
                {fmt(s.value)}
              </span>
              {t.detail.basePrice !== null && t.detail.basePrice > 0 && (
                <span
                  className={`num text-xs ${
                    s.value >= t.detail.basePrice
                      ? "text-[var(--teal)]"
                      : "text-[var(--down)]"
                  }`}
                >
                  {pct(((s.value - t.detail.basePrice) / t.detail.basePrice) * 100)}
                </span>
              )}
            </div>
            {s.note && (
              <p className="mt-0.5 pl-5 text-xs leading-5 text-[var(--dim)]">{s.note}</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Section(props: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5">
      <h4 className="border-b border-[var(--border)] pb-1 text-[15px] font-bold">
        {props.title}
      </h4>
      <div className="mt-2">{props.children}</div>
    </section>
  );
}

function TrackedDetail({ t }: { t: Tracked }) {
  const d = t.detail;
  const m = metrics(t);
  const [showArticle, setShowArticle] = useState(false);
  return (
    <div className="border-t border-[var(--border)] px-3 py-3">
      <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-5">
        {[
          ["基準價", d.basePrice !== null ? `${t.currency}${fmt(d.basePrice)}` : "—", d.baseDate],
          (() => {
            const latest = latestClose(t);
            return [
              "最新收盤",
              latest ? `${t.currency}${fmt(latest.price)}` : "—",
              latest
                ? `${latest.date}${latest.source ? `・${latest.source}` : ""}`
                : "尚無最新收盤（開啟介面更新）",
            ] as [string, string, string];
          })(),
          ["預期價值", d.expectedValue !== null ? `${t.currency}${fmt(d.expectedValue)}` : "—", `期望報酬 ${pct(m.expectedReturn)}`],
          ["安全邊際", m.safetyMargin !== null ? `${m.safetyMargin.toFixed(1)}%` : "—", "基準價低於預期價值幅度"],
          [
            "風報比",
            m.rewardRisk !== null ? `${m.rewardRisk.toFixed(2)} : 1` : "—",
            `樂觀 ${pct(m.upside)}／悲觀 ${pct(m.downside)}`,
          ],
        ].map(([label, value, sub]) => (
          <div key={label} className="rounded-lg bg-[var(--surface-alt)] px-2 py-2">
            <div className="text-xs text-[var(--dim)]">{label}</div>
            <div className="num text-base font-bold">{value}</div>
            <div className="text-[11px] leading-4 text-[var(--dim)]">{sub}</div>
          </div>
        ))}
      </div>
      <p className="mt-1.5 text-[11px] leading-4 text-[var(--dim)]">
        風報比＝（預期價值−基準價）÷（基準價−悲觀情境價值），機率已含在預期價值中，安全邊際與風報比仍以基準價計算；基準價為紀錄日期收盤，最新收盤為最近交易日收盤（假日保留最近交易日），兩者皆非即時報價。
      </p>

      {d.scenarios.length > 0 && (
        <Section title="三情境機率與價值">
          <ScenarioBar t={t} />
        </Section>
      )}

      {d.critique && (
        <Section title="點評結論">
          <p className="whitespace-pre-wrap text-sm leading-6">{d.critique}</p>
        </Section>
      )}

      {d.baseline && (
        <Section title="基準與現況">
          <p className="whitespace-pre-wrap text-sm leading-6">{d.baseline}</p>
        </Section>
      )}

      {(d.thresholds.positive.length > 0 ||
        d.thresholds.warning.length > 0 ||
        d.thresholds.exit.length > 0) && (
        <Section title="可證偽門檻">
          <div className="grid gap-3 sm:grid-cols-3">
            {(
              [
                ["正面", d.thresholds.positive, "text-[var(--teal)]"],
                ["警訊", d.thresholds.warning, "text-[var(--amber)]"],
                ["論點退場", d.thresholds.exit, "text-[var(--down)]"],
              ] as const
            ).map(([label, items, cls]) => (
              <div key={label}>
                <h5 className={`text-sm font-bold ${cls}`}>{label}</h5>
                {items.length === 0 ? (
                  <p className="mt-1 text-sm text-[var(--dim)]">—</p>
                ) : (
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6">
                    {items.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </Section>
      )}

      {d.narrative.content && (
        <Section title={`產業主流敘事${d.narrative.strength ? `（${d.narrative.strength}）` : ""}`}>
          <p className="text-sm leading-6">{d.narrative.content}</p>
          {d.narrative.support.length > 0 && (
            <div className="mt-2">
              <h5 className="text-sm font-semibold text-[var(--teal)]">支持證據</h5>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6">
                {d.narrative.support.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          {d.narrative.oppose.length > 0 && (
            <div className="mt-2">
              <h5 className="text-sm font-semibold text-[var(--down)]">反對證據</h5>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6">
                {d.narrative.oppose.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          {d.narrative.updated && (
            <p className="mt-1 text-xs text-[var(--dim)]">敘事最後更新：{d.narrative.updated}</p>
          )}
        </Section>
      )}

      {d.events.length > 0 && (
        <Section title="事件日曆">
          <ul className="space-y-2">
            {d.events.map((e, i) => (
              <li key={`${e.date}-${i}`} className="flex gap-3 text-sm leading-6">
                <span className="num w-28 shrink-0 font-medium">{e.date}</span>
                <span>
                  <span className="font-medium">{e.title}</span>
                  {e.note && <span className="text-[var(--dim)]"> — {e.note}</span>}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {d.nextVerification && (
        <Section title="下一個驗證點">
          <p className="text-sm leading-6">{d.nextVerification}</p>
        </Section>
      )}

      {d.checks.length > 0 && (
        <Section title="近期檢查紀錄與通知">
          <ul className="space-y-2">
            {d.checks.map((c, i) => (
              <li key={`${c.date}-${i}`} className="text-sm leading-6">
                <span className="num font-medium">{c.date}</span>
                <span className="text-[var(--dim)]"> — {c.summary}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {(d.articleText || d.articleUrl) && (
        <Section
          title={
            d.articleKind === "synthesized"
              ? "綜合生成文章（多空觀點彙整，非單一作者原文）"
              : d.articleKind === "video"
                ? "影音重構觀點文章（視覺與口述交叉對照，非字幕稿）"
                : "提供的投資文章"
          }
        >
          {d.articleTitle && <p className="text-sm font-semibold">{d.articleTitle}</p>}
          {d.articleUrl && (
            <a
              href={d.articleUrl}
              target="_blank"
              rel="noreferrer"
              className="break-all text-sm text-[var(--teal)] underline"
            >
              {d.articleUrl}
            </a>
          )}
          {d.articleText && (
            <>
              <button
                type="button"
                aria-expanded={showArticle}
                onClick={() => setShowArticle((v) => !v)}
                className="mt-2 block rounded-md border border-[var(--border)] px-3 py-1 text-sm font-medium"
              >
                {showArticle
                  ? "收起文章"
                  : `展開${d.articleKind === "video" ? "重構" : ""}文章全文（${d.articleText.length} 字）`}
              </button>
              {showArticle && (
                <p className="mt-2 max-h-96 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[var(--surface-alt)] p-3 text-sm leading-6">
                  {d.articleText}
                </p>
              )}
            </>
          )}
        </Section>
      )}

      {d.sources.length > 0 && (
        <Section title="來源">
          <ul className="space-y-1.5 text-sm">
            {d.sources.map((s) => (
              <li key={s.url}>
                <a
                  href={s.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[var(--teal)] underline"
                >
                  {s.title || s.url}
                </a>
                {s.date && <span className="num ml-2 text-xs text-[var(--dim)]">{s.date}</span>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {scheduleAlertOverdue(t) && (
        <p className="mt-4 text-sm leading-6 text-[var(--down)]" role="alert">
          {scheduleDetailText(t)}
        </p>
      )}
      <details className="mt-4">
        <summary className="min-h-11 cursor-pointer text-sm font-semibold">維護資訊</summary>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">{scheduleDetailText(t)}</p>
        {d.trackingSetup && (
          <p className="mt-1 text-xs leading-5 text-[var(--dim)]">追蹤方式：{d.trackingSetup}</p>
        )}
        {d.skillVersion && (
          <p className="text-xs text-[var(--dim)]">分析版本：{d.skillVersion}</p>
        )}
      </details>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 追蹤個股 PDF 導出：逐檔個別導出該檔追蹤報告（情境、門檻、敘事、
// 事件、檢查紀錄、文章全文與來源），不做全部合併導出。
// ---------------------------------------------------------------------------

function trackedPdfBlocks(t: Tracked): PdfBlock[] {
  const d = t.detail;
  const m = metrics(t);
  const blocks: PdfBlock[] = [];

  if (t.status !== "done") {
    blocks.push({
      kind: "callout",
      tone: t.status === "failed" ? "down" : "amber",
      text:
        t.status === "failed"
          ? `分析失敗：${d.error || "可於追蹤清單重試。"}`
          : `目前狀態：${STATUS_LABEL[t.status]}。分析完成後情境、門檻、敘事與事件會更新；本 PDF 為目前已有的紀錄。`,
    });
  }

  blocks.push({
    kind: "kv",
    cols: 2,
    rows: [
      ["市場／狀態", `${t.market === "TW" ? "台股" : "美股"}・${STATUS_LABEL[t.status]}`],
      ["點評分數", d.score !== null ? `${d.score}/10` : "—"],
      [
        "基準價",
        d.basePrice !== null
          ? `${t.currency}${fmt(d.basePrice)}${d.baseDate ? `（${d.baseDate}）` : ""}`
          : "—",
      ],
      [
        "預期價值",
        d.expectedValue !== null
          ? `${t.currency}${fmt(d.expectedValue)}（期望報酬 ${pct(m.expectedReturn)}）`
          : "—",
      ],
      [
        "最新收盤",
        (() => {
          const latest = latestClose(t);
          return latest
            ? `${t.currency}${fmt(latest.price)}（${latest.date}${latest.source ? `・${latest.source}` : ""}）`
            : "尚無最新收盤（開啟介面更新）";
        })(),
      ],
      [
        "安全邊際",
        m.safetyMargin !== null
          ? `${m.safetyMargin.toFixed(1)}%（基準價低於預期價值幅度）`
          : "—",
      ],
      [
        "風報比",
        m.rewardRisk !== null
          ? `${m.rewardRisk.toFixed(2)} : 1（樂觀 ${pct(m.upside)}／悲觀 ${pct(m.downside)}）`
          : "—",
      ],
    ],
  });
  blocks.push({
    kind: "note",
    text: "風報比＝（預期價值−基準價）÷（基準價−悲觀情境價值），機率已含在預期價值中，安全邊際與風報比仍以基準價計算；基準價為紀錄日期收盤，最新收盤為最近交易日收盤（假日保留最近交易日），兩者皆非即時報價。",
  });

  if (d.scenarios.length > 0) {
    blocks.push({ kind: "h2", text: "三情境機率與價值" });
    const scenarios = [...d.scenarios].sort((a, b) => b.value - a.value);
    blocks.push({
      kind: "table",
      head: ["情境", "機率", "價值", "相對基準價", "說明"],
      widths: [0.14, 0.1, 0.16, 0.14, 0.46],
      rows: scenarios.map((s) => [
        s.label,
        `${s.probability}%`,
        `${t.currency}${fmt(s.value)}`,
        d.basePrice !== null && d.basePrice > 0
          ? pct(((s.value - d.basePrice) / d.basePrice) * 100)
          : "—",
        s.note,
      ]),
    });
  }

  if (d.critique) {
    blocks.push({ kind: "h2", text: "點評結論" });
    blocks.push({ kind: "p", text: d.critique });
  }
  if (d.baseline) {
    blocks.push({ kind: "h2", text: "基準與現況" });
    blocks.push({ kind: "p", text: d.baseline });
  }

  if (
    d.thresholds.positive.length > 0 ||
    d.thresholds.warning.length > 0 ||
    d.thresholds.exit.length > 0
  ) {
    blocks.push({ kind: "h2", text: "可證偽門檻" });
    const groups = [
      ["正面", d.thresholds.positive],
      ["警訊", d.thresholds.warning],
      ["論點退場", d.thresholds.exit],
    ] as const;
    for (const [label, items] of groups) {
      blocks.push({ kind: "h3", text: label });
      blocks.push(
        items.length
          ? { kind: "bullets", items: [...items] }
          : { kind: "p", text: "—" },
      );
    }
  }

  if (d.narrative.content) {
    blocks.push({
      kind: "h2",
      text: `產業主流敘事${d.narrative.strength ? `（${d.narrative.strength}）` : ""}`,
    });
    blocks.push({ kind: "p", text: d.narrative.content });
    if (d.narrative.support.length > 0) {
      blocks.push({ kind: "h3", text: "支持證據" });
      blocks.push({ kind: "bullets", items: d.narrative.support });
    }
    if (d.narrative.oppose.length > 0) {
      blocks.push({ kind: "h3", text: "反對證據" });
      blocks.push({ kind: "bullets", items: d.narrative.oppose });
    }
    if (d.narrative.updated)
      blocks.push({
        kind: "note",
        text: `敘事最後更新：${d.narrative.updated}`,
      });
  }

  if (d.events.length > 0) {
    blocks.push({ kind: "h2", text: "事件日曆" });
    blocks.push({
      kind: "table",
      head: ["日期", "事件", "備註"],
      widths: [0.2, 0.38, 0.42],
      rows: d.events.map((e) => [e.date, e.title, e.note]),
    });
  }

  if (d.nextVerification) {
    blocks.push({ kind: "h2", text: "下一個驗證點" });
    blocks.push({ kind: "p", text: d.nextVerification });
  }

  if (d.checks.length > 0) {
    blocks.push({ kind: "h2", text: "近期檢查紀錄與通知" });
    blocks.push({
      kind: "table",
      head: ["日期", "紀錄"],
      widths: [0.2, 0.8],
      rows: d.checks.map((c) => [c.date, c.summary]),
    });
  }

  if (d.articleText || d.articleUrl) {
    blocks.push({
      kind: "h2",
      text:
        d.articleKind === "synthesized"
          ? "綜合生成文章（多空觀點彙整，非單一作者原文）"
          : d.articleKind === "video"
            ? "影音重構觀點文章（視覺與口述交叉對照，非字幕稿）"
            : "提供的投資文章",
    });
    if (d.articleTitle) blocks.push({ kind: "p", text: d.articleTitle, bold: true });
    if (d.articleUrl)
      blocks.push({
        kind: "link",
        title: d.articleKind === "video" ? "影音網址" : "文章網址",
        url: d.articleUrl,
      });
    if (d.articleText) blocks.push({ kind: "p", text: d.articleText });
  }

  if (d.sources.length > 0) {
    blocks.push({ kind: "h2", text: "來源" });
    for (const src of d.sources)
      blocks.push({
        kind: "link",
        title: src.title || src.url,
        url: src.url,
        date: src.date || undefined,
      });
  }

  blocks.push({ kind: "note", text: scheduleDetailText(t) });
  if (d.trackingSetup)
    blocks.push({ kind: "note", text: `追蹤方式：${d.trackingSetup}` });
  if (d.skillVersion)
    blocks.push({ kind: "note", text: `分析版本：${d.skillVersion}` });
  return blocks;
}

function buildTrackedPdfSpec(t: Tracked): PdfDocumentSpec {
  return {
    title: `${t.code} ${t.name} 追蹤報告`,
    subtitle: `${t.market === "TW" ? "台股" : "美股"}・${STATUS_LABEL[t.status]}${t.detail.score !== null ? `・點評 ${t.detail.score}/10` : ""}`,
    meta: `導出日期 ${pdfTodayLabel()}・基準價為紀錄日期收盤，非即時報價`,
    headerTitle: `${t.code} ${t.name} 追蹤報告`,
    headerRight: `導出 ${pdfTodayLabel()}`,
    footer: `${t.code} ${t.name} 追蹤報告・研究分析，不是買賣建議`,
    filename: `${t.code}-${t.name}-追蹤報告-${pdfDateStamp()}.pdf`,
    blocks: [
      ...trackedPdfBlocks(t),
      { kind: "divider" },
      {
        kind: "note",
        text: "研究分析與情境判讀，不是個人化買賣建議，也不推定持有這些股票。",
      },
    ],
  };
}

type SortKey = "rewardRisk" | "expectedReturn" | "downside" | "score";

// Removal guard dialog: shows what will be removed and the consequences.
// Per the standing rule, removing a stock from the tracking list always
// removes its scheduled tracking task too (no keep-the-schedule option);
// requires typing the stock code before the confirm button enables.
function RemoveTrackingDialog(props: {
  stock: Tracked;
  pending: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { stock: t } = props;
  const [confirmCode, setConfirmCode] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const codeMatches =
    confirmCode.trim().toUpperCase() === t.code.toUpperCase() &&
    confirmCode.trim().length > 0;
  const inProgress = t.status === "queued" || t.status === "analyzing";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 pb-safe-offset-4 sm:items-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="remove-tracking-title"
        className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-xl bg-[var(--surface)] p-4 text-[var(--text)] shadow-xl"
      >
        <h3 id="remove-tracking-title" className="text-lg font-bold">
          移除追蹤？
        </h3>
        <p className="mt-2 text-sm leading-6">
          將自追蹤清單移除{" "}
          <strong>
            <span className="num">{t.code}</span> {t.name}
          </strong>
          （{t.market === "TW" ? "台股" : "美股"}・{STATUS_LABEL[t.status]}
          ）的情境、門檻、敘事、事件與檢查紀錄展示。移除後可立即復原。
        </p>
        {inProgress && (
          <p className="mt-2 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
            此檔分析進行中：移除後分析結果將不會顯示於追蹤區。
          </p>
        )}

        <div className="mt-3 rounded-lg border border-[var(--border)] p-3 text-sm leading-6">
          <strong>同時移除全部排程追蹤任務</strong>
          <span className="block text-[var(--dim)]">
            移除追蹤時同步移除該股全部查核排程，不再定期檢查與通知；紀錄保留，可立即復原（復原時重新建立排程）。</span>
        </div>

        <label className="mt-3 block text-sm">
          請輸入代號 <span className="num font-bold">{t.code}</span> 以確認移除
          <input
            ref={inputRef}
            aria-label={`輸入代號 ${t.code} 確認移除`}
            value={confirmCode}
            onChange={(e) => setConfirmCode(e.target.value)}
            placeholder={t.code}
            autoComplete="off"
            className="num mt-1 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
          />
        </label>
        {props.error && (
          <p role="alert" className="mt-2 text-sm text-[var(--down)]">
            {props.error}
          </p>
        )}

        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={props.onCancel}
            disabled={props.pending}
            className="flex-1 rounded-lg border border-[var(--border)] px-4 py-2.5 text-sm font-medium disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => props.onConfirm()}
            disabled={!codeMatches || props.pending}
            className="flex-1 rounded-lg bg-[var(--down)] px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-40"
          >
            {props.pending ? "移除中…" : `確認移除 ${t.code}`}
          </button>
        </div>
        {!codeMatches && (
          <p className="mt-2 text-xs text-[var(--dim)]">
            輸入正確代號後，「確認移除」才可點選；取消不會做任何變更。
          </p>
        )}
      </div>
    </div>
  );
}

// Optional article/video field inside each tracked stock's own page:
// clicking directly triggers the skill to re-critique and update this
// stock's tracking in place (no duplicate row).
function ReanalyzeField({ t }: { t: Tracked }) {
  const queryClient = useQueryClient();
  const cond = useAnalysisConditions();
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const parsed = parseSourceInput(source);
  const inProgress = t.status === "queued" || t.status === "analyzing";

  const mutation = useMutation({
    mutationFn: () =>
      api.reanalyzeTrackedStock({
        id: t.id,
        articleText: parsed.articleText,
        articleUrl: parsed.articleUrl,
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
      if (r.ok) {
        setError("");
        setNotice(r.message);
        setSource("");
      } else {
        setNotice("");
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "啟動重新點評失敗，請再試一次。"),
  });

  const submit = () => {
    const trimmed = source.trim();
    if (
      trimmed &&
      !/\s/.test(trimmed) &&
      !/^https?:\/\//i.test(trimmed) &&
      (/^www\./i.test(trimmed) || trimmed.includes("://"))
    ) {
      setError("網址請以 http:// 或 https:// 開頭，或改貼文章全文。");
      return;
    }
    setError("");
    setNotice("");
    mutation.mutate();
  };

  return (
    <section
      aria-label={`重新點評 ${t.code} ${t.name}`}
      className="mx-3 mt-3 rounded-xl border border-[var(--border)] bg-[var(--bg)] p-3"
    >
      <h4 className="text-sm font-bold">重新點評／更新追蹤</h4>
      <label className="mt-2 block text-xs text-[var(--dim)]">
        提供個股分析文章／影音（選填）
        <textarea
          aria-label={`提供 ${t.code} ${t.name} 分析文章或影音（選填）`}
          value={source}
          {...FIELDS.reanalyzeTrackedStock.articleText}
          rows={4}
          disabled={inProgress}
          placeholder={`可貼上完整文章文字，或文章／影音網址（YouTube 等影片、Podcast、音訊）。留空也可以：將搜尋過去 ${cond.searchMonths} 個月多空觀點綜合生成文章後再點評。`}
          onChange={(e) => setSource(e.target.value)}
          className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm leading-6 text-[var(--text)] disabled:opacity-50"
        />
      </label>
      <p className="mt-2 rounded-lg bg-[var(--teal-bg)] px-3 py-2 text-sm leading-6 text-[var(--teal)]">
        {inProgress
          ? "分析進行中：完成後更新為新結果，完成前保留舊結果。"
          : parsed.kind === "video"
            ? "模式：影音（先重構觀點，再點評）"
            : parsed.kind === "article"
              ? "模式：文章點評"
              : `模式：搜尋過去 ${cond.searchMonths} 個月多空觀點綜合點評`}
      </p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--down)]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-2 text-sm text-[var(--teal)]">
          {notice}
        </p>
      )}
      <button
        type="button"
        onClick={submit}
        disabled={mutation.isPending || inProgress}
        className="mt-3 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
      >
        {inProgress
          ? `${t.code} ${t.name} 分析進行中…`
          : mutation.isPending
            ? "啟動中…"
            : `重新點評 ${t.code} ${t.name}`}
      </button>
      <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
        完成後更新本檔追蹤，不新增重複紀錄；分析會查核最新公開資料，影音另含轉錄，通常需數分鐘以上。研究分析，不是買賣建議。
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// 手動新增個股（追蹤清單頁）：欄位精簡為「股票代號或公司名稱（擇一）」＋
// 選填參考資料連結或文字貼上。送出先定位個股（本地清單／
// 追蹤清單＋server resolveStockQuery 的 Yahoo／證交所／櫃買中心比對），
// 跳出確認框顯示定位到的個股或可能選項，使用者確認後第一步先加入
// 母體取得分析報告，ready 才接續加入追蹤並觸發
// skill（影音先影片觀點重構、文章直接點評、無連結搜尋多空觀點綜合
// 生成）；未定位到時確認框提供手動填寫代號／名稱／市場。已在追蹤清單
// 者不重複建立，確認框改提供重新點評。
// ---------------------------------------------------------------------------

export type StockCandidate = ApiResponse<
  typeof api,
  "resolveStockQuery"
>["candidates"][number];

export interface UniverseSlimStock {
  code: string;
  name: string;
  market: "US" | "TW";
  industry: string;
  // TW universe rows historically ship sub_industry=null; keep the
  // slim shape null-tolerant like the server schema.
  subIndustry?: string | null;
}

// Common names users actually type when the brand / former name / Chinese
// name differs from the listed company name — "Google" for Alphabet
// (GOOG/GOOGL), "Facebook" for Meta, 輝達 for Nvidia, TSMC for 台積電.
// Mirrors STOCK_ALIASES in server actions.ts; keep the two in sync.
// Shared with the 調研 page's manual start form (same spec).
export const STOCK_ALIASES: Record<string, string[]> = {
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

/** Local universe matching, mirroring the server scoring. */
export function localMatchScore(
  query: string,
  code: string,
  name: string,
): number {
  const q = query.trim();
  const qUpper = q.toUpperCase();
  const norm = (s: string) => {
    const tokens = s
      .toLowerCase()
      .replace(/[.,'’\-_/()（）]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .filter(Boolean);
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
  };
  const qNorm = norm(q);
  const codeUpper = code.toUpperCase();
  let score = 0;
  if (codeUpper === qUpper) score = Math.max(score, 100);
  else if (qUpper.length >= 2 && codeUpper.startsWith(qUpper))
    score = Math.max(score, 70);
  else if (qUpper.length >= 3 && codeUpper.includes(qUpper))
    score = Math.max(score, 50);
  for (const n of [name, ...(STOCK_ALIASES[codeUpper] ?? [])]) {
    const nNorm = norm(n);
    if (!nNorm || !qNorm) continue;
    if (nNorm === qNorm) score = Math.max(score, 95);
    else if (nNorm.startsWith(qNorm)) score = Math.max(score, 82);
    else if (qNorm.length >= 2 && nNorm.includes(qNorm))
      score = Math.max(score, 62);
  }
  return score;
}

export function candidateKey(c: {
  code: string;
  market: "US" | "TW";
}): string {
  return `${c.market}:${c.code.toUpperCase()}`;
}

function ManualAddForm(props: {
  stocks: Tracked[];
  universe: UniverseSlimStock[];
}) {
  const queryClient = useQueryClient();
  const cond = useAnalysisConditions();
  const [query, setQuery] = useState("");
  // 參考資料：連結或文字貼上（選填）。單一 http(s) URL 視為
  // articleUrl，否則整段視為 articleText，本地傳給
  // startStockAnalysis，原文不回傳後端（joinUniverse 只傳標的）。
  const [reference, setReference] = useState("");
  const [queryError, setQueryError] = useState("");
  const [referenceError, setReferenceError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Confirmation dialog state: null = closed.
  const [dialog, setDialog] = useState<{
    candidates: StockCandidate[];
    message: string;
  } | null>(null);
  const [selectedKey, setSelectedKey] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [manualCode, setManualCode] = useState("");
  const [manualName, setManualName] = useState("");
  const [manualMarket, setManualMarket] = useState<"US" | "TW">("US");
  const [manualError, setManualError] = useState("");
  const [dialogError, setDialogError] = useState("");

  const parsed = parseReferenceInput(reference);
  const trimmedQuery = query.trim();

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["tracking"] });
    queryClient.invalidateQueries({ queryKey: ["screening"] });
    queryClient.invalidateQueries({ queryKey: ["analysisProgress"] });
  };

  const localCandidates = (q: string): StockCandidate[] => {
    const trackedKeys = new Set(props.stocks.map((s) => candidateKey(s)));
    const out: StockCandidate[] = [];
    for (const s of props.universe) {
      const score = localMatchScore(q, s.code, s.name);
      if (score > 0)
        out.push({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry: s.industry,
          source: "篩選清單",
          alreadyTracked: trackedKeys.has(candidateKey(s)),
          score,
        });
    }
    for (const s of props.stocks) {
      const score = localMatchScore(q, s.code, s.name);
      if (score > 0)
        out.push({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry: "",
          source: "追蹤清單",
          alreadyTracked: true,
          score,
        });
    }
    return out;
  };

  const openDialog = (candidates: StockCandidate[], message: string) => {
    const byKey = new Map<string, StockCandidate>();
    for (const c of candidates) {
      const key = candidateKey(c);
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, c);
        continue;
      }
      const name =
        /[\u3400-\u9fff]/.test(c.name) && !/[\u3400-\u9fff]/.test(prev.name)
          ? c.name
          : prev.name;
      byKey.set(key, {
        ...prev,
        name,
        industry: prev.industry || c.industry,
        score: Math.max(prev.score, c.score),
        alreadyTracked: prev.alreadyTracked || c.alreadyTracked,
      });
    }
    const merged = [...byKey.values()]
      .sort((a, b) => b.score - a.score || a.code.localeCompare(b.code))
      .slice(0, 8);
    setDialog({ candidates: merged, message });
    setSelectedKey(merged[0] ? candidateKey(merged[0]) : "");
    setManualOpen(merged.length === 0);
    setManualError("");
    setDialogError("");
    // Prefill the manual fallback from the query shape: digits look like a
    // TW code, Latin letters like a US code/name, CJK like a TW name.
    const q = trimmedQuery;
    if (/^\d/.test(q)) {
      setManualCode(q.toUpperCase());
      setManualName("");
      setManualMarket("TW");
    } else if (/[\u3400-\u9fff]/.test(q)) {
      setManualCode("");
      setManualName(q);
      setManualMarket("TW");
    } else {
      setManualCode(/^[A-Za-z][A-Za-z0-9.]{0,9}$/.test(q) ? q.toUpperCase() : "");
      setManualName(/^[A-Za-z][A-Za-z0-9.]{0,9}$/.test(q) ? "" : q);
      setManualMarket("US");
    }
  };

  const resolveMutation = useMutation({
    mutationFn: () => api.resolveStockQuery({ query: trimmedQuery }),
    onSuccess: (r) => {
      openDialog(
        [...r.candidates, ...localCandidates(trimmedQuery)],
        r.message,
      );
    },
    onError: (e) => {
      openDialog(
        localCandidates(trimmedQuery),
        `定位服務未能連線（${e instanceof Error ? e.message : "未知錯誤"}），以下為本地清單比對結果；若未定位到，可手動填寫代號與名稱加入。`,
      );
    },
  });

  const startMutation = useMutation({
    mutationFn: (vars: {
      candidate: { code: string; name: string; market: "US" | "TW" };
      articleText: string;
      articleUrl: string;
    }) =>
      api.startStockAnalysis({
        code: vars.candidate.code,
        name: vars.candidate.name,
        market: vars.candidate.market,
        sourceType: "auto",
        articleText: vars.articleText,
        articleUrl: vars.articleUrl,
        context: "",
        dedupe: true,
      }),
    onSuccess: (r, vars) => {
      const c = vars.candidate;
      invalidate();
      if (r.ok) {
        setDialog(null);
        setError("");
        setNotice(
          `${c.code} ${c.name} 已加入追蹤清單並點評分析（排隊中，進度見下方清單）；分析完成後篩選個股頁掛上深度分析與投資屬性標籤。${r.message}`,
        );
        setQuery("");
        setReference("");
      } else {
        setDialogError(r.message);
      }
    },
    onError: (e) =>
      setDialogError(
        e instanceof Error ? e.message : "啟動分析失敗，請再試一次。",
      ),
  });

  const reanalyzeMutation = useMutation({
    mutationFn: (vars: {
      id: string;
      articleText: string;
      articleUrl: string;
    }) =>
      api.reanalyzeTrackedStock({
        id: vars.id,
        articleText: vars.articleText,
        articleUrl: vars.articleUrl,
      }),
    onSuccess: (r) => {
      invalidate();
      if (r.ok) {
        setDialog(null);
        setError("");
        setNotice(r.message);
        setQuery("");
        setReference("");
      } else {
        setDialogError(r.message);
      }
    },
    onError: (e) =>
      setDialogError(
        e instanceof Error ? e.message : "重新點評啟動失敗，請再試一次。",
      ),
  });

  // 第一步加入母體取得分析報告，ready 才接續 startStockAnalysis。
  const joinGate = useUniverseJoinGate<{
    candidate: { code: string; name: string; market: "US" | "TW" };
    articleText: string;
    articleUrl: string;
  }>("tracking", (payload) => startMutation.mutate(payload));

  const closeDialog = () => {
    joinGate.reset();
    setDialog(null);
  };

  const validate = (): boolean => {
    let ok = true;
    if (!trimmedQuery) {
      setQueryError("請填股票代號或公司名稱（擇一即可）。");
      ok = false;
    } else setQueryError("");
    const ref = reference.trim();
    if (
      ref &&
      !/\s/.test(ref) &&
      !/^https?:\/\//i.test(ref) &&
      (/^www\./i.test(ref) || ref.includes("://"))
    ) {
      setReferenceError(
        "參考資料網址請以 http:// 或 https:// 開頭，或改貼文章全文，或留空。",
      );
      ok = false;
    } else setReferenceError("");
    return ok;
  };

  const submit = () => {
    setNotice("");
    setError("");
    if (!validate()) return;
    resolveMutation.mutate();
  };

  // Close the confirmation dialog with Escape.
  useEffect(() => {
    if (!dialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDialog();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // closeDialog 只讀 joinGate.reset（穩定語意）與 setDialog。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialog]);

  const candidates = dialog?.candidates ?? [];
  const top = candidates[0];
  const second = candidates[1];
  const located =
    top !== undefined && top.score >= 95 && (!second || second.score < 95);
  const selected = candidates.find((c) => candidateKey(c) === selectedKey);
  const manualCandidate = {
    code: manualCode.trim().toUpperCase(),
    name: manualName.trim(),
    market: manualMarket,
  };
  const effective = manualOpen ? manualCandidate : selected;
  const effectiveTracked = effective
    ? props.stocks.find(
        (s) =>
          s.code.toUpperCase() === effective.code &&
          s.market === effective.market,
      )
    : undefined;
  const effectiveInProgress =
    effectiveTracked?.status === "queued" ||
    effectiveTracked?.status === "analyzing";
  const confirmPending =
    startMutation.isPending || reanalyzeMutation.isPending || joinGate.busy;

  const confirm = () => {
    setDialogError("");
    if (manualOpen) {
      if (!manualCandidate.code || !manualCandidate.name) {
        setManualError("手動加入需填個股代號與名稱（市場請一併確認）。");
        return;
      }
      setManualError("");
    }
    if (!effective) return;
    if (effectiveTracked) {
      // 既有追蹤重新點評不走加入母體流程。
      if (!effectiveInProgress)
        reanalyzeMutation.mutate({
          id: effectiveTracked.id,
          articleText: parsed.articleText,
          articleUrl: parsed.articleUrl,
        });
      return;
    }
    // 第一步先加入母體取得分析報告，ready 後自動接續點評追蹤。
    joinGate.begin(effective, {
      candidate: effective,
      articleText: parsed.articleText,
      articleUrl: parsed.articleUrl,
    });
  };

  return (
    <section
      aria-label="手動新增個股"
      className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <h2 className="text-base font-bold">手動新增個股</h2>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        填股票代號或公司名稱擇一。確認後先取得分析報告，再加入追蹤並點評。
      </p>
      <div className="mt-3 space-y-2">
        <label className="text-xs text-[var(--dim)]">
          股票代號或公司名稱（必填，擇一）
          <input
            aria-label="股票代號或公司名稱（必填，擇一即可）"
            value={query}
            {...FIELDS.resolveStockQuery.query}
            placeholder="例如 NVDA、輝達、2330、台積電"
            onChange={(e) => {
              setQuery(e.target.value);
              setQueryError("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
            className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
          />
        </label>
        <label className="block text-xs text-[var(--dim)]">
          參考資料連結或文字（選填，本地處理、不回傳原文）
          <textarea
            aria-label="參考資料連結或文字（選填，文章或影音 URL，或貼上文章全文）"
            value={reference}
            {...FIELDS.startStockAnalysis.articleText}
            rows={4}
            placeholder="可貼上文章／影音連結（單一 http(s) URL），或直接貼上文章全文；可留空"
            onChange={(e) => {
              setReference(e.target.value);
              setReferenceError("");
            }}
            className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm leading-6 text-[var(--text)]"
          />
        </label>
      </div>
      {(queryError || referenceError) && (
        <div role="alert" className="mt-2 space-y-0.5 text-sm text-[var(--down)]">
          {queryError && <p>{queryError}</p>}
          {referenceError && <p>{referenceError}</p>}
        </div>
      )}
      <p className="mt-2 rounded-lg bg-[var(--teal-bg)] px-3 py-2 text-sm leading-6 text-[var(--teal)]">
        {parsed.kind === "video"
          ? "模式：影音（先重構觀點，再點評）"
          : parsed.kind === "article"
            ? parsed.articleText
              ? "模式：文章點評（貼上文字，本地處理）"
              : "模式：文章點評"
            : `模式：搜尋過去 ${cond.searchMonths} 個月多空觀點綜合點評`}
      </p>
      {notice && (
        <p role="status" className="mt-2 text-sm leading-6 text-[var(--teal)]">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm leading-6 text-[var(--down)]">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={submit}
        disabled={resolveMutation.isPending}
        className="mt-3 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
      >
        {resolveMutation.isPending ? "定位個股中…" : "定位個股並確認加入"}
      </button>
      <p className="mt-2 text-xs text-[var(--dim)]">分析通常需要數分鐘。</p>

      {dialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={closeDialog}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="確認定位到的個股"
            className="max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 text-[var(--text)] shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-bold">
              {candidates.length === 0
                ? "未定位到個股"
                : located
                  ? "已定位到個股，請確認"
                  : "可能是以下個股，請選擇確認"}
            </h3>
            <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
              查詢：「{trimmedQuery}」；參考資料：
              {parsed.articleUrl
                ? parsed.articleUrl
                : parsed.articleText
                  ? "已貼上文字（本地處理，不回傳原文）"
                  : `未提供（將搜尋過去 ${cond.searchMonths} 個月多空觀點綜合點評）`}
              。確認後先取得分析報告，再加入追蹤並點評；既有追蹤重新點評不需此步。
            </p>
            {dialog.message && (
              <p className="mt-2 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
                {dialog.message}
              </p>
            )}
            {candidates.length > 0 && (
              <div className="mt-3 space-y-2">
                {candidates.map((c) => {
                  const key = candidateKey(c);
                  const isSelected = !manualOpen && selectedKey === key;
                  return (
                    <label
                      key={key}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 ${
                        isSelected
                          ? "border-[var(--teal)] bg-[var(--teal-bg)]"
                          : "border-[var(--border)] bg-[var(--surface)]"
                      }`}
                    >
                      <input
                        type="radio"
                        name="stock-candidate"
                        aria-label={`選擇 ${c.code} ${c.name}`}
                        checked={isSelected}
                        onChange={() => {
                          setSelectedKey(key);
                          setManualOpen(false);
                          setDialogError("");
                          joinGate.reset();
                        }}
                        className="mt-1 shrink-0"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="num text-base font-bold">
                            {c.code}
                          </span>
                          <span className="text-base font-semibold">
                            {c.name}
                          </span>
                          <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-xs text-[var(--dim)]">
                            {c.market === "TW" ? "台股" : "美股"}
                          </span>
                          {c.alreadyTracked && (
                            <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
                              已在追蹤清單
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 block text-xs leading-5 text-[var(--dim)]">
                          {[
                            // Explain a brand-name hit whose listed name
                            // differs （查詢 Google → Alphabet).
                            (STOCK_ALIASES[c.code] ?? []).some(
                              (a) =>
                                a.toLowerCase() ===
                                trimmedQuery.toLowerCase(),
                            )
                              ? `常用名稱：${trimmedQuery}`
                              : "",
                            c.industry,
                          ]
                            .filter(Boolean)
                            .join("・")}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            {candidates.length === 0 && (
              <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
                本地清單與外部來源（Yahoo／證交所／櫃買中心）都沒有比對到「
                {trimmedQuery}
                」。請檢查拼字後返回修改，或直接在下方手動填寫代號、名稱與市場加入。
              </p>
            )}
            {!manualOpen && candidates.length > 0 && (
              <button
                type="button"
                onClick={() => { setManualOpen(true); joinGate.reset(); }}
                className="mt-3 text-sm font-medium text-[var(--teal)] underline"
              >
                都不是？手動填寫代號／名稱加入
              </button>
            )}
            {manualOpen && (
              <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] p-3">
                <p className="text-sm font-semibold">手動填寫個股資料</p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <label className="text-xs text-[var(--dim)]">
                    個股代號（必填）
                    <input
                      aria-label="手動填寫個股代號（必填）"
                      value={manualCode}
                      {...FIELDS.startStockAnalysis.code}
                      placeholder="例如 NVDA、2330"
                      onChange={(e) => {
                        setManualCode(e.target.value);
                        setManualError("");
                      }}
                      className="num mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
                    />
                  </label>
                  <label className="text-xs text-[var(--dim)]">
                    個股名稱（必填）
                    <input
                      aria-label="手動填寫個股名稱（必填）"
                      value={manualName}
                      {...FIELDS.startStockAnalysis.name}
                      placeholder="例如 輝達、台積電"
                      onChange={(e) => {
                        setManualName(e.target.value);
                        setManualError("");
                      }}
                      className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
                    />
                  </label>
                  <label className="col-span-2 text-xs text-[var(--dim)]">
                    市場
                    <select
                      aria-label="手動填寫市場"
                      value={manualMarket}
                      onChange={(e) =>
                        setManualMarket(e.target.value as "US" | "TW")
                      }
                      className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm text-[var(--text)]"
                    >
                      <option value="US">美股</option>
                      <option value="TW">台股</option>
                    </select>
                  </label>
                </div>
                {manualError && (
                  <p role="alert" className="mt-2 text-sm text-[var(--down)]">
                    {manualError}
                  </p>
                )}
                {candidates.length > 0 && (
                  <button
                    type="button"
                    onClick={() => { setManualOpen(false); joinGate.reset(); }}
                    className="mt-2 text-sm font-medium text-[var(--teal)] underline"
                  >
                    改選上方定位到的個股
                  </button>
                )}
              </div>
            )}
            {effectiveTracked && (
              <p className="mt-3 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
                {effectiveTracked.code} {effectiveTracked.name}{" "}
                已在追蹤清單（{STATUS_LABEL[effectiveTracked.status]}
                ），不會重複建立。
                {effectiveInProgress
                  ? "分析完成後會更新該檔追蹤。"
                  : "可選擇以目前參考資料（或留空搜尋多空觀點）重新點評，更新同一筆追蹤。"}
              </p>
            )}
            {dialogError && (
              <p role="alert" className="mt-3 text-sm leading-6 text-[var(--down)]">
                {dialogError}
              </p>
            )}
            <UniverseJoinStatus gate={joinGate} />
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={closeDialog}
                className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm font-semibold text-[var(--text)]"
              >
                返回修改
              </button>
              <button
                type="button"
                onClick={confirm}
                disabled={
                  confirmPending ||
                  effectiveInProgress ||
                  (!manualOpen && !selected)
                }
                className="flex-[2] rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
              >
                {joinGate.phase === "pending"
                  ? "分析報告產出中…"
                  : joinGate.phase === "joining"
                    ? "取得報告中…"
                    : confirmPending
                      ? "啟動中…"
                      : effectiveInProgress && effective
                    ? `${effective.code} ${effective.name} 分析進行中…`
                    : effectiveTracked && effective
                      ? `重新點評 ${effective.code} ${effective.name}`
                      : manualOpen
                        ? "以此資料加入追蹤"
                        : effective
                          ? `確認加入追蹤 ${effective.code} ${effective.name}`
                          : "確認加入追蹤"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export function TrackingView(props: {
  /** Keys (`US:CODE` / `TW:CODE`) present in the screening universe. */
  universeKeys: ReadonlySet<string>;
  /** Slim screening universe for manual-add stock resolution. */
  universe: UniverseSlimStock[];
  /** Open the screening list's stock-analysis page for this tracked stock. */
  onOpenAnalysis: (code: string, market: "US" | "TW") => void;
  /** Open (or start) this stock's deep-research workspace. */
  onOpenResearch: (code: string, name: string, market: "US" | "TW") => void;
}) {
  const queryClient = useQueryClient();
  const tracking = useQuery({
    queryKey: ["tracking"],
    queryFn: () => api.getTracking({}),
    refetchInterval: (query) =>
      query.state.data?.stocks.some(
        (s) =>
          s.status === "queued" ||
          s.status === "analyzing" ||
          s.detail.schedule.status === "pending",
      ) ||
      query.state.data?.scheduleOps.some(
        (o) => o.status === "pending" || o.status === "claimed",
      )
        ? 5000
        : false,
  });
  const [sort, setSort] = usePersistedState<SortKey>(
    "trackingSort",
    "rewardRisk",
  );
  const [openId, setOpenId] = usePersistedState<string | null>(
    "trackingOpenId",
    null,
  );
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [removeTarget, setRemoveTarget] = useState<Tracked | null>(null);
  const [lastRemoved, setLastRemoved] = useState<Tracked | null>(null);

  const refreshMutation = useMutation({
    mutationFn: () => api.refreshTracking({}),
    onSuccess: (r) => {
      setError("");
      setNotice(r.message);
    },
    onError: (e) => setError(e instanceof Error ? e.message : "重新整理失敗"),
  });
  const retryMutation = useMutation({
    mutationFn: (id: string) => api.retryStockAnalysis({ id }),
    onSuccess: (r) => {
      setNotice(r.message);
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "重試失敗"),
  });
  const deleteMutation = useMutation({
    mutationFn: (vars: { id: string }) => api.deleteTrackedStock(vars),
    onSuccess: (r, vars) => {
      if (r.ok) {
        setError("");
        setNotice(r.message);
        setLastRemoved(r.removed);
        setRemoveTarget(null);
        if (openId === vars.id) setOpenId(null);
      } else {
        setError(r.message);
      }
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "移除失敗，請再試一次。"),
  });
  const restoreMutation = useMutation({
    mutationFn: (stock: Tracked) => api.restoreTrackedStock({ stock }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        setNotice(r.message);
        setLastRemoved(null);
      } else {
        setError(r.message);
      }
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "復原失敗，請再試一次。"),
  });

  const repairScheduleMutation = useMutation({
    mutationFn: (id: string) => api.repairTrackingSchedule({ id }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        setNotice(r.message);
      } else {
        setError(r.message);
      }
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "排程重試失敗"),
  });
  const retryOpMutation = useMutation({
    mutationFn: (opId: string) => api.retryTrackingScheduleOp({ opId }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        setNotice(r.message);
      } else {
        setError(r.message);
      }
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "排程操作重試失敗"),
  });

  const stocks = useMemo(() => {
    const list = [...(tracking.data?.stocks ?? [])];
    const key = (t: Tracked): number => {
      const m = metrics(t);
      switch (sort) {
        case "rewardRisk":
          return m.rewardRisk ?? -Infinity;
        case "expectedReturn":
          return m.expectedReturn ?? -Infinity;
        case "downside":
          return m.downside ?? -Infinity;
        case "score":
          return t.detail.score ?? -Infinity;
      }
    };
    // In-progress / failed first, then done sorted by the chosen metric.
    return list.sort((a, b) => {
      const rank = (t: Tracked) => (t.status === "done" ? 1 : 0);
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      return key(b) - key(a);
    });
  }, [tracking.data, sort]);

  const scheduleOps: ScheduleOp[] = tracking.data?.scheduleOps ?? [];
  // Two-stage: only anomalies unresolved >4h surface here; fresher
  // anomalies stay resident on the 管理 page (ScheduleMaintenanceSection).
  const activeOps = scheduleOps.filter((o) => opAlertOverdue(o));
  const scheduleProblems = stocks.filter(
    (s) =>
      (s.detail.schedule.status === "failed" ||
        s.detail.schedule.status === "unknown") &&
      scheduleAlertOverdue(s, scheduleOps),
  );
  const doneCount = stocks.filter((s) => s.status === "done").length;
  const activeCount = stocks.filter(
    (s) => s.status === "queued" || s.status === "analyzing",
  ).length;

  return (
    <section aria-label="追蹤清單">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="text-3xl font-bold">
          <span className="num">{doneCount}</span>
          <span className="ml-1 text-base font-medium">檔追蹤中</span>
        </span>
        {activeCount > 0 && (
          <span className="text-sm text-[var(--amber)]">{activeCount} 檔分析進行中…</span>
        )}
      </div>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">研究分析，不是買賣建議。</p>

      <details className="mt-2">
        <summary className="min-h-11 cursor-pointer text-sm font-semibold">使用說明</summary>
        <p className="text-sm leading-6 text-[var(--dim)]">
          新增：下方填代號或公司名稱擇一，確認後加入；或在篩選清單個股頁加入。重新點評：展開個股後提供文章／影音（選填）。PDF 逐檔導出。
        </p>
      </details>
      {(scheduleProblems.length > 0 || activeOps.length > 0) && (
        <div
          role="alert"
          className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--amber-bg)] p-3 text-sm leading-6"
        >
          <p className="font-bold">查核中斷</p>
          {scheduleProblems.length > 0 && (
            <p>
              {scheduleProblems
                .map((s) => `${s.code} ${s.name}（${scheduleLabel(s).text}）`)
                .join("、")}
              ：異常已逾 4 小時未解，新證據可能漏接，請在該檔點「重試建立排程」（管理頁亦可處理）。
            </p>
          )}
          {activeOps.map((o) => (
            <div key={o.id} className="mt-1 flex flex-wrap items-center gap-2">
              <p className="min-w-0 flex-1">
                {o.code} {o.name}・
                {o.operation === "remove"
                  ? "自查核清單移除"
                  : o.operation === "restore"
                    ? "復原至查核清單"
                    : o.operation === "repair"
                      ? "查核排程修復"
                      : "加入查核清單"}
                ：
                {o.status === "pending" || o.status === "claimed"
                  ? o.operation === "remove"
                    ? "移除請求已送出，待確認"
                    : "請求已送出，待確認排程建立"
                  : `失敗${o.error ? `（${o.error}）` : ""}`}
              </p>
              {o.status === "failed" && (
                <button
                  type="button"
                  disabled={retryOpMutation.isPending}
                  onClick={() => retryOpMutation.mutate(o.id)}
                  aria-label={`重試 ${o.code} ${o.operation === "remove" ? "移除排程" : "建立排程"}`}
                  className="min-h-11 rounded-md bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                >
                  {o.operation === "remove" ? "重試移除排程" : "重試建立排程"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <ManualAddForm
        stocks={tracking.data?.stocks ?? []}
        universe={props.universe}
      />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => refreshMutation.mutate()}
          disabled={refreshMutation.isPending}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-medium disabled:opacity-50"
        >
          {refreshMutation.isPending ? "啟動中…" : "重新整理追蹤紀錄"}
        </button>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-[var(--dim)]">
          排序
          <select
            aria-label="追蹤個股排序"
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
            className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
          >
            <option value="rewardRisk">風報比高至低</option>
            <option value="expectedReturn">期望報酬高至低</option>
            <option value="downside">悲觀跌幅小至大</option>
            <option value="score">點評分數高至低</option>
          </select>
        </label>
      </div>
      {notice && !lastRemoved && (
        <p role="status" className="mt-2 text-sm text-[var(--teal)]">
          {notice}
        </p>
      )}
      {lastRemoved && (
        <div
          role="status"
          className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
        >
          <p className="min-w-0 flex-1 text-sm leading-6">{notice}</p>
          <button
            type="button"
            onClick={() => restoreMutation.mutate(lastRemoved)}
            disabled={restoreMutation.isPending}
            className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
          >
            {restoreMutation.isPending
              ? "復原中…"
              : `復原 ${lastRemoved.code} ${lastRemoved.name}`}
          </button>
          <button
            type="button"
            aria-label="關閉移除訊息"
            onClick={() => {
              setLastRemoved(null);
              setNotice("");
            }}
            className="rounded-md border border-[var(--border)] px-3 py-1.5 text-sm font-medium"
          >
            關閉
          </button>
        </div>
      )}
      {error && !removeTarget && (
        <p role="alert" className="mt-2 text-sm text-[var(--down)]">
          {error}
        </p>
      )}

      {tracking.isPending ? (
        <p className="mt-6 text-sm text-[var(--dim)]">載入追蹤個股中…</p>
      ) : tracking.isError ? (
        <div className="mt-6 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <p className="text-sm text-[var(--down)]">
            載入追蹤個股失敗：{tracking.error instanceof Error ? tracking.error.message : "請再試一次"}
          </p>
          <button
            type="button"
            onClick={() => tracking.refetch()}
            className="mt-2 rounded-md border border-[var(--border)] px-3 py-1 text-sm font-medium"
          >
            重新載入
          </button>
        </div>
      ) : stocks.length === 0 ? (
        <div className="mt-6 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <p className="text-sm text-[var(--dim)]">
            尚無追蹤個股。可至「篩選清單」點選個股後在分析頁加入追蹤，或用上方「手動新增個股」加入。
          </p>
        </div>
      ) : (
        <ul className="mt-3 space-y-3">
          {stocks.map((t) => {
            const m = metrics(t);
            const open = openId === t.id;
            return (
              <li
                key={t.id}
                className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]"
              >
                <button
                  type="button"
                  aria-expanded={open}
                  aria-label={`${open ? "收起" : "展開"} ${t.code} ${t.name} 追蹤詳情`}
                  onClick={() => setOpenId(open ? null : t.id)}
                  className="w-full px-3 py-3 text-left"
                >
                  <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="num text-lg font-bold">{t.code}</span>
                    <span className="text-lg font-bold">{t.name}</span>
                    <Chip>{t.market === "TW" ? "台股" : "美股"}</Chip>
                    <Chip
                      tone={
                        t.status === "done"
                          ? "teal"
                          : t.status === "failed"
                            ? "down"
                            : "amber"
                      }
                    >
                      {STATUS_LABEL[t.status]}
                    </Chip>
                    {scheduleAlertOverdue(t, scheduleOps) ? (
                      <Chip tone={scheduleLabel(t).tone}>{scheduleLabel(t).text}</Chip>
                    ) : schedulePendingOver30(t, scheduleOps) ? (
                      <Chip tone="amber">排程待核對逾 30 分鐘</Chip>
                    ) : null}
                    {t.detail.articleKind === "video" ? (
                      <Chip>影音重構點評</Chip>
                    ) : (
                      t.source === "article" && <Chip>提供文章點評</Chip>
                    )}
                    {t.source === "synthesized" && <Chip>多空綜合生成</Chip>}
                    {t.detail.score !== null && (
                      <span className="num ml-auto text-sm font-semibold">
                        {t.detail.score}/10
                      </span>
                    )}
                  </span>

                  {t.status === "done" ? (
                    <>
                      <span className="num mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-sm">
                        <span>
                          基準 {t.currency}
                          {fmt(t.detail.basePrice)}
                          {t.detail.baseDate && <span className="text-xs text-[var(--dim)]">（{t.detail.baseDate}）</span>}
                        </span>
                        {latestClose(t) && (
                          <span>
                            最新收盤 {t.currency}
                            {fmt(latestClose(t)?.price)}
                            <span className="text-xs text-[var(--dim)]">（{latestClose(t)?.date}）</span>
                          </span>
                        )}
                        <span>
                          預期 {t.currency}
                          {fmt(t.detail.expectedValue)}{" "}
                          <span
                            className={
                              (m.expectedReturn ?? 0) >= 0
                                ? "text-[var(--teal)]"
                                : "text-[var(--down)]"
                            }
                          >
                            {pct(m.expectedReturn)}
                          </span>
                        </span>
                        <span>
                          風報比{" "}
                          {m.rewardRisk !== null ? `${m.rewardRisk.toFixed(2)}:1` : "—"}
                        </span>
                        <span className="text-[var(--down)]">悲觀 {pct(m.downside)}</span>
                      </span>
                      {rewardRiskThresholdLine(t) && (
                        <span className="num mt-1 block text-sm">
                          {rewardRiskThresholdLine(t)}
                        </span>
                      )}
                      <span className="mt-1 block text-xs text-[var(--dim)]">
                        {lastCheckLabel(t)}
                        {t.detail.narrative.strength ? `・敘事：${t.detail.narrative.strength}` : ""}
                      </span>
                      {t.detail.nextVerification && (
                        <span className="mt-1 block text-xs leading-5 text-[var(--dim)]">
                          下一驗證點：{t.detail.nextVerification}
                        </span>
                      )}
                    </>
                  ) : t.status === "failed" ? (
                    <span className="mt-1 block text-sm leading-6 text-[var(--down)]">
                      {t.detail.error || "分析失敗，可重試。"}
                    </span>
                  ) : (
                    <span className="mt-1 block text-sm leading-6 text-[var(--dim)]">
                      分析進行中，完成後自動顯示於此。
                    </span>
                  )}
                  {t.status !== "done" && latestClose(t) && (
                    <span className="num mt-1 block text-sm">
                      最新收盤 {t.currency}
                      {fmt(latestClose(t)?.price)}
                      <span className="text-xs text-[var(--dim)]">
                        （{latestClose(t)?.date}，最近交易日收盤，非即時報價）
                      </span>
                    </span>
                  )}
                  <span className="mt-1 block text-xs font-medium text-[var(--teal)]">
                    {open ? "收起詳情 ↑" : "查看詳情 ↓"}
                  </span>
                </button>

                {open && <ReanalyzeField t={t} />}
                {open &&
                  (t.status === "done" ||
                    t.detail.scenarios.length > 0 ||
                    t.detail.critique) && <TrackedDetail t={t} />}
                {open &&
                  t.status !== "done" &&
                  t.detail.scenarios.length === 0 &&
                  !t.detail.critique &&
                  (t.detail.articleText || t.detail.articleUrl) && (
                  <div className="border-t border-[var(--border)] px-3 py-3">
                    <p className="text-sm leading-6 text-[var(--dim)]">
                      {t.detail.articleUrl && (
                        <>
                          {t.detail.articleKind === "video" ? "影音網址：" : "文章網址："}
                          <a
                            href={t.detail.articleUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="break-all text-[var(--teal)] underline"
                          >
                            {t.detail.articleUrl}
                          </a>
                          <br />
                        </>
                      )}
                      {t.detail.articleText &&
                        (t.detail.articleKind === "video"
                          ? `已附帶文字 ${t.detail.articleText.length} 字（輔助）；重構觀點文章完成後在此顯示。`
                          : `已提供文章全文 ${t.detail.articleText.length} 字，分析完成後在此顯示。`)}
                    </p>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
                  {(() => {
                    const inUniverse = props.universeKeys.has(
                      `${t.market}:${t.code}`,
                    );
                    return (
                      <button
                        type="button"
                        disabled={!inUniverse}
                        aria-label={
                          inUniverse
                            ? `開啟 ${t.code} ${t.name} 個股分析頁`
                            : `${t.code} ${t.name} 個股分析頁尚未同步至篩選清單`
                        }
                        title={
                          inUniverse
                            ? undefined
                            : "報告尚未取得，取得後可開啟"
                        }
                        onClick={() => props.onOpenAnalysis(t.code, t.market)}
                        className="rounded-md border border-[var(--teal)] px-3 py-1.5 text-sm font-semibold text-[var(--teal)] disabled:cursor-not-allowed disabled:border-[var(--border)] disabled:text-[var(--dim)] disabled:opacity-60"
                      >
                        個股分析頁 →
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    aria-label={`深入調研 ${t.code} ${t.name}`}
                    onClick={() =>
                      props.onOpenResearch(t.code, t.name, t.market)
                    }
                    className="rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold"
                  >
                    深入調研 →
                  </button>
                  <ExportPdfButton
                    label="導出個股 PDF"
                    ariaLabel={`導出 ${t.code} ${t.name} 個股追蹤報告 PDF`}
                    build={() => buildTrackedPdfSpec(t)}
                  />
                  {t.status === "failed" && (
                    <button
                      type="button"
                      onClick={() => retryMutation.mutate(t.id)}
                      disabled={retryMutation.isPending}
                      className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                    >
                      重試分析
                    </button>
                  )}
                  {scheduleAlertOverdue(t, scheduleOps) && (
                    <button
                      type="button"
                      disabled={repairScheduleMutation.isPending}
                      onClick={() => repairScheduleMutation.mutate(t.id)}
                      aria-label={`重試建立 ${t.code} ${t.name} 排程任務`}
                      className="min-h-11 rounded-md bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                    >
                      重試建立排程
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`移除追蹤 ${t.code} ${t.name}`}
                    onClick={() => {
                      setError("");
                      setRemoveTarget(t);
                    }}
                    className="ml-auto rounded-md border border-[var(--border)] px-3 py-1.5 text-sm font-medium text-[var(--down)]"
                  >
                    移除追蹤
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {removeTarget && (
        <RemoveTrackingDialog
          stock={removeTarget}
          pending={deleteMutation.isPending}
          error={error}
          onCancel={() => {
            setRemoveTarget(null);
            setError("");
          }}
          onConfirm={() => deleteMutation.mutate({ id: removeTarget.id })}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Inline add from the screening list's stock detail page: code/name/market
// and the screening snapshot are auto-carried; the only user field is the
// optional article/video source (article text, or an article/video URL).
// ---------------------------------------------------------------------------

export interface InlineAnalysisStock {
  code: string;
  name: string;
  market: "US" | "TW";
  /** Screening snapshot sent to the analysis task as background context. */
  context: string;
  /** Auto-carried facts shown read-only above the optional field. */
  facts: { label: string; value: string }[];
  /** Existing deep-analysis summary snippet, "" when not analyzed yet. */
  analysisSummary: string;
}

interface ParsedSource {
  articleText: string;
  articleUrl: string;
  kind: "article" | "video" | "synthesized";
}

/** 手動新增參考資料：單一 http(s) URL 視為 articleUrl，否則整段
 * 視為 articleText（本地傳給 startStockAnalysis，不回傳原文）。 */
export function parseReferenceInput(raw: string): ParsedSource {
  const trimmed = raw.trim();
  if (!trimmed) return { articleText: "", articleUrl: "", kind: "synthesized" };
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return {
      articleText: "",
      articleUrl: trimmed,
      kind: VIDEO_URL_RE.test(trimmed) ? "video" : "article",
    };
  }
  return { articleText: raw, articleUrl: "", kind: "article" };
}

export function parseSourceInput(raw: string): ParsedSource {
  const trimmed = raw.trim();
  if (!trimmed) return { articleText: "", articleUrl: "", kind: "synthesized" };
  // A lone URL: article or video, decided by the URL shape.
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return {
      articleText: "",
      articleUrl: trimmed,
      kind: VIDEO_URL_RE.test(trimmed) ? "video" : "article",
    };
  }
  // Text that contains a video URL (e.g. link + transcript/notes): treat as
  // a video source with the text as auxiliary material.
  const urls = trimmed.match(/https?:\/\/[^\s，。、）)]+/gi) ?? [];
  const videoUrl = urls.find((u) => VIDEO_URL_RE.test(u));
  if (videoUrl) {
    return { articleText: raw, articleUrl: videoUrl, kind: "video" };
  }
  return { articleText: raw, articleUrl: "", kind: "article" };
}

export function InlineAddAnalysis(props: {
  stock: InlineAnalysisStock;
  onStarted: () => void;
}) {
  const queryClient = useQueryClient();
  const cond = useAnalysisConditions();
  const { stock } = props;
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const parsed = parseSourceInput(source);

  const tracking = useQuery({
    queryKey: ["tracking"],
    queryFn: () => api.getTracking({}),
  });
  const already = tracking.data?.stocks.find(
    (s) => s.code.toUpperCase() === stock.code.toUpperCase() && s.market === stock.market,
  );

  const startMutation = useMutation({
    mutationFn: (vars: { articleText: string; articleUrl: string }) =>
      api.startStockAnalysis({
        code: stock.code,
        name: stock.name,
        market: stock.market,
        sourceType: "auto",
        articleText: vars.articleText,
        articleUrl: vars.articleUrl,
        context: stock.context,
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
      if (r.ok) {
        setError("");
        props.onStarted();
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "啟動分析失敗，請再試一次。"),
  });

  // 第一步加入母體取得分析報告，ready 才接續加入追蹤點評；已在
  // 追蹤清單者屬既有追蹤，不走此流程、直接送出。
  const joinGate = useUniverseJoinGate<{
    articleText: string;
    articleUrl: string;
  }>("tracking", (payload) => startMutation.mutate(payload));

  const submit = () => {
    const trimmed = source.trim();
    if (
      trimmed &&
      !/\s/.test(trimmed) &&
      !/^https?:\/\//i.test(trimmed) &&
      (/^www\./i.test(trimmed) || trimmed.includes("://"))
    ) {
      setError("網址請以 http:// 或 https:// 開頭，或改貼文章全文。");
      return;
    }
    setError("");
    const payload = {
      articleText: parsed.articleText,
      articleUrl: parsed.articleUrl,
    };
    if (already) startMutation.mutate(payload);
    else joinGate.begin(stock, payload);
  };

  return (
    <section
      aria-label="新增個股分析並加入追蹤"
      className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <h3 className="text-base font-bold">新增個股分析（加入追蹤）</h3>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        以下資訊已自動帶入。送出後先取得分析報告，再加入追蹤點評，並以最新公開資料重新查核。
      </p>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm sm:grid-cols-3">
        {stock.facts.map((f) => (
          <div key={f.label}>
            <dt className="text-xs text-[var(--dim)]">{f.label}</dt>
            <dd className="num font-medium">{f.value}</dd>
          </div>
        ))}
      </dl>
      {stock.analysisSummary && (
        <p className="mt-2 rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-xs leading-5 text-[var(--dim)]">
          既有深度分析摘要：{stock.analysisSummary}
        </p>
      )}
      {already && (
        <p className="mt-2 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
          {stock.code} {stock.name} 已在追蹤清單（{STATUS_LABEL[already.status]}
          ）。再次送出會新增一筆分析紀錄；若只是要查看，至「追蹤清單」分頁即可。
        </p>
      )}

      <label className="mt-3 block text-xs text-[var(--dim)]">
        提供個股分析文章／影音（選填）
        <textarea
          aria-label="提供個股分析文章或影音（選填）"
          value={source}
          {...FIELDS.startStockAnalysis.articleText}
          rows={5}
          placeholder={`可貼上完整文章文字，或文章／影音網址（YouTube 等影片、Podcast、音訊）。留空也可以：將搜尋過去 ${cond.searchMonths} 個月多空觀點綜合生成文章後再點評。`}
          onChange={(e) => setSource(e.target.value)}
          className="mt-0.5 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm leading-6 text-[var(--text)]"
        />
      </label>
      <p className="mt-2 rounded-lg bg-[var(--teal-bg)] px-3 py-2 text-sm leading-6 text-[var(--teal)]">
        {parsed.kind === "video"
          ? "模式：影音（先重構觀點，再點評）"
          : parsed.kind === "article"
            ? "模式：文章點評"
            : `模式：搜尋過去 ${cond.searchMonths} 個月多空觀點綜合點評`}
      </p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--down)]">
          {error}
        </p>
      )}
      <UniverseJoinStatus gate={joinGate} />
      <button
        type="button"
        onClick={submit}
        disabled={startMutation.isPending || joinGate.busy}
        className="mt-3 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
      >
        {joinGate.phase === "pending"
          ? "分析報告產出中…"
          : joinGate.phase === "joining"
            ? "取得報告中…"
            : startMutation.isPending
              ? "啟動中…"
              : `加入追蹤並點評分析 ${stock.code} ${stock.name}`}
      </button>
      <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
        分析會查核最新公開資料（美股 SEC EDGAR／台股公開資訊觀測站），並依市場查核時間持續追蹤；影音另含轉錄，通常需數分鐘以上。進度在追蹤區查看。研究分析，不是買賣建議。
      </p>
    </section>
  );
}


/**
 * 管理頁常駐的排程核對狀態（兩段式第一段）：全部追蹤股排程狀態與
 * 未完成操作隨時可見、可重試；追蹤頁只在異常逾 4 小時未解時通知。
 */
export function ScheduleMaintenanceSection() {
  const queryClient = useQueryClient();
  const tracking = useQuery({
    queryKey: ["tracking"],
    queryFn: () => api.getTracking({}),
  });
  const [message, setMessage] = useState("");
  const repair = useMutation({
    mutationFn: (id: string) => api.repairTrackingSchedule({ id }),
    onSuccess: (r) => {
      setMessage(r.message);
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) => setMessage(e instanceof Error ? e.message : "排程重試失敗"),
  });
  const retryOp = useMutation({
    mutationFn: (opId: string) => api.retryTrackingScheduleOp({ opId }),
    onSuccess: (r) => {
      setMessage(r.message);
      queryClient.invalidateQueries({ queryKey: ["tracking"] });
    },
    onError: (e) =>
      setMessage(e instanceof Error ? e.message : "排程操作重試失敗"),
  });
  const stocks = tracking.data?.stocks ?? [];
  const ops = (tracking.data?.scheduleOps ?? []).filter(
    (o) =>
      o.status === "pending" || o.status === "claimed" || o.status === "failed",
  );
  const oldestOp = ops.reduce<ScheduleOp | null>(
    (oldest, o) =>
      oldest === null ||
      Date.parse(o.createdAt) < Date.parse(oldest.createdAt)
        ? o
        : oldest,
    null,
  );
  const problems = stocks.filter(
    (t) => t.detail.schedule.status !== "verified",
  );
  return (
    <div>
      <h4 className="text-sm font-bold">追蹤排程核對狀態</h4>
      {!tracking.isPending && (
        <p className="mt-1 text-sm leading-6" role="status">
          未完成排程操作 <strong className="num">{ops.length}</strong> 筆
          {oldestOp
            ? `・最舊待核對 ${oldestOp.code} ${oldestOp.name} 已等待 ${fmtOpAge(oldestOp.createdAt)}`
            : "・無待核對操作"}
          。未完成操作每 10 分鐘自動重試；逾 30 分鐘在追蹤卡警示、逾 4 小時通知。
        </p>
      )}
      {tracking.isPending ? (
        <p className="mt-1 text-sm text-[var(--dim)]" role="status">載入排程狀態…</p>
      ) : stocks.length === 0 && ops.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">尚無追蹤個股，無排程需核對。</p>
      ) : problems.length === 0 && ops.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]" role="status">
          全部 {stocks.length} 檔查核排程正常。
        </p>
      ) : (
        <ul className="mt-2 space-y-2">
          {problems.map((t) => (
            <li
              key={t.id}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-sm leading-6"
            >
              <span className="min-w-0 flex-1">
                <strong>{t.code} {t.name}</strong>・{scheduleDetailText(t)}
                {scheduleAlertOverdue(t, tracking.data?.scheduleOps ?? [])
                  ? "（已逾 4 小時，追蹤頁同步警示）"
                  : "（未逾 4 小時，先在此處理）"}
              </span>
              <button
                type="button"
                disabled={repair.isPending}
                onClick={() => repair.mutate(t.id)}
                aria-label={`重試建立 ${t.code} ${t.name} 排程任務（管理頁）`}
                className="min-h-11 rounded-md bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
              >
                重試建立排程
              </button>
            </li>
          ))}
          {ops.map((o) => (
            <li
              key={o.id}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-sm leading-6"
            >
              <span className="min-w-0 flex-1">
                {o.code} {o.name}・
                {o.operation === "remove"
                  ? "自查核清單移除"
                  : o.operation === "restore"
                    ? "復原至查核清單"
                    : o.operation === "repair"
                      ? "查核排程修復"
                      : "加入查核清單"}
                ：
                {o.status === "pending" || o.status === "claimed"
                  ? `請求已送出，待確認（已等待 ${fmtOpAge(o.createdAt)}${o.attempts ? `，已嘗試 ${o.attempts} 次` : ""}）`
                  : `失敗${o.error ? `（${o.error}）` : ""}${o.attempts ? `（已嘗試 ${o.attempts} 次，將自動再試）` : ""}`}
                {opAlertOverdue(o) ? "（已逾 4 小時）" : ""}
              </span>
              {o.status === "failed" && (
                <button
                  type="button"
                  disabled={retryOp.isPending}
                  onClick={() => retryOp.mutate(o.id)}
                  aria-label={`重試 ${o.code} 排程操作（管理頁）`}
                  className="min-h-11 rounded-md bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                >
                  重試
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {message && (
        <p className="mt-2 text-sm leading-6" role="status">{message}</p>
      )}
    </div>
  );
}
