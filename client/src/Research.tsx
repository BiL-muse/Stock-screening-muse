import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
STOCK_ALIASES,
candidateKey,
localMatchScore,
type StockCandidate,
type UniverseSlimStock,
} from "./Tracking";

const FIELDS = actionFields<typeof Actions>();

// 深度調研 stage A (2026-12-18 architecture doc): 調研 tab is an overview
// (status groups + industry packs + search; rows can permanently delete a
// research record behind a typed-code confirmation); each stock opens a
// single-stock workspace (five-stage progress, conclusion card, ledger,
// proposal batch confirmation, decision exit, delete). Learning dialogue
// stays in the general conversation in stage A — the workspace records
// state, and every write appends to the automatic log server-side.
// Research learning tool, not investment advice; no holding is assumed.

export type ResearchState = ApiResponse<
  typeof api,
  "getResearchState"
>["states"][number];
type Overview = ApiResponse<typeof api, "getResearchOverview">;
type Session = Overview["sessions"][number];
type Workspace = ApiResponse<typeof api, "getResearchWorkspace">;
type Stage = Workspace["stages"][number];
type Followup = Workspace["followups"][number];
type DecisionSummary = Workspace["decisionSummaries"][number];
type DivergenceItem = Workspace["divergence"][number];

// 調研觀點融合一期：對稱主因詞彙（晉升／觀察／淘汰共用同一表、不依方向
// 過濾，vocab v1）、信心對象＝對此決策本身、驗證點類型。全部選填。
const REASON_PRIMARY_VOCAB = [
  "護城河強", "護城河弱",
  "估值偏低", "估值過高", "估值合理",
  "敘事萌芽", "敘事過熱", "敘事退潮",
  "基本面改善", "基本面轉差",
  "成長加速", "成長放緩",
  "競爭緩和", "競爭加劇",
  "現金流改善", "現金流轉差",
  "資訊充分", "資訊不足待驗證",
  "其他",
] as const;
const CONFIDENCE_OPTIONS = [
  ["low", "低（證據不足、主要靠直覺）"],
  ["medium", "中（有主要證據、關鍵變量未驗證）"],
  ["high", "高（關鍵變量已驗證、反證已檢視）"],
] as const;
const CONFIDENCE_LABEL: Record<string, string> = {
  low: "低",
  medium: "中",
  high: "高",
};
const VERIFICATION_POINT_TYPES = [
  "月營收", "季報", "法說", "產品發布", "政策節點", "客戶認證",
] as const;
const DECISION_LABEL: Record<string, string> = {
  promote: "晉升追蹤",
  eliminate: "淘汰",
  observe: "觀察",
};

export const REOPEN_TYPE_LABEL: Record<string, string> = {
  contract_event: "授權／合約事件",
  user_metric: "使用者指標",
  valuation: "估值門檻",
  earnings_checkpoint: "財報驗證點",
  custom: "自訂",
};

const SECTION_LABEL: Record<string, string> = {
  value_chain: "價值鏈",
  landscape: "產業態勢",
  players: "主要玩家",
  supply_demand: "供需",
  pricing: "定價",
  tech: "技術",
  regulation: "法規",
  narrative: "主流敘事",
  metrics: "關鍵指標",
  glossary: "術語表",
};

const SOURCE_LEVEL_LABEL: Record<string, string> = {
  primary: "一手來源",
  dual_secondary: "雙二級來源",
  single_secondary: "單一二級來源",
  company_claim: "公司宣稱",
};

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  return iso.slice(0, 10);
}

function daysUntil(dateStr: string | null): number | null {
  if (!dateStr) return null;
  const target = new Date(`${dateStr.slice(0, 10)}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - today.getTime()) / 86400000);
}

export function researchGroupOf(s: Session): string {
  if (s.status === "active") return "active";
  if (s.status === "archived") return "archived";
  return s.decision ?? "active";
}

export function ResearchBadge(props: { state: ResearchState }) {
  const s = props.state;
  const group = researchGroupOf(s);
  const label =
    group === "active"
      ? `調研中・第 ${s.currentStage}/5 階`
      : group === "eliminate"
        ? "已淘汰"
        : group === "observe"
          ? `觀察中${s.observeDate ? `・${s.observeDate}` : ""}`
          : group === "promote"
            ? "已晉升追蹤"
            : "已封存";
  const cls =
    group === "active"
      ? "bg-[var(--teal-bg)] text-[var(--teal)]"
      : group === "eliminate" || group === "archived"
        ? "bg-[var(--surface-alt)] text-[var(--dim)]"
        : group === "observe"
          ? "bg-[var(--amber-bg)] text-[var(--amber)]"
          : "bg-[var(--accent)] text-[var(--on-accent)]";
  return (
    <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-semibold ${cls}`}>
      {label}
    </span>
  );
}

function useInvalidateResearch() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["researchOverview"] });
    void queryClient.invalidateQueries({ queryKey: ["researchState"] });
    void queryClient.invalidateQueries({ queryKey: ["researchWorkspace"] });
  };
}

const inputCls =
  "min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm";
const textareaCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm leading-6";
// Generated questions read as plain paragraphs, never inside a
// block/card box or a single-line input (user decision 2026-12-18:
// blocks hurt readability). Answer inputs and buttons stay boxed.
const questionCls = "whitespace-pre-wrap break-words text-base leading-7";
const primaryBtn =
  "min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50";
const ghostBtn =
  "min-h-11 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm font-semibold disabled:opacity-50";
const dangerGhostBtn =
  "min-h-11 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm font-semibold text-[var(--down)] disabled:opacity-50";

// User-facing rearrangement (2026-12-23): explanations live behind ⓘ,
// progress is a bar, finished sections collapse to one line. Measurement /
// governance panels are not shown to users (removed 2026-12-24); the data
// is still recorded server-side.
function InfoDetails(props: { label: string; children: ReactNode }) {
  return (
    <details className="mt-1">
      <summary className="min-h-11 cursor-pointer text-sm font-semibold text-[var(--dim)]">
        ⓘ {props.label}
      </summary>
      <div className="text-sm leading-6 text-[var(--dim)]">{props.children}</div>
    </details>
  );
}

function CollapseToggle(props: {
  label: string;
  open: boolean;
  onToggle?: () => void;
}) {
  if (!props.onToggle) return null;
  return (
    <button
      type="button"
      aria-expanded={props.open}
      aria-label={`${props.open ? "收合" : "展開"}${props.label}`}
      onClick={props.onToggle}
      className="ml-auto min-h-11 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm font-semibold"
    >
      {props.open ? "收合" : "展開"}
    </button>
  );
}

function LearningProgress(props: { score: number; compact?: boolean }) {
  const score = Math.max(0, Math.min(100, props.score));
  return (
    <span className="flex items-center gap-2" aria-label={`學習進度 ${score}%`}>
      <span
        className={`h-2 overflow-hidden rounded bg-[var(--surface-alt)] ${props.compact ? "w-20" : "flex-1"}`}
        role="progressbar"
        aria-valuenow={score}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="學習進度"
      >
        <span className="block h-full bg-[var(--teal)]" style={{ width: `${score}%` }} />
      </span>
      <span className="num text-sm font-semibold">{score}%</span>
    </span>
  );
}

// Permanent-deletion confirmation, shared by the overview row and the
// workspace. Typed-code 防呆 (same pattern as tracking removal) plus an
// explicit statement of what is removed and what is not: the per-stock
// record and diagnosis answers go forever, shared industry-pack entries
// and the tracking/screening lists stay untouched.
function DeleteResearchDialog(props: {
  session: Session;
  onCancel: () => void;
  onDeleted: (message: string) => void;
}) {
  const invalidate = useInvalidateResearch();
  const s = props.session;
  const [confirmCode, setConfirmCode] = useState("");
  const [error, setError] = useState("");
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

  const deleteMutation = useMutation({
    mutationFn: () => api.deleteResearch({ sessionId: s.id }),
    onSuccess: (r) => {
      if (r.ok) {
        invalidate();
        props.onDeleted(r.message);
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "刪除調研失敗，請再試一次。"),
  });

  const codeMatches =
    confirmCode.trim().length > 0 &&
    confirmCode.trim().toUpperCase() === s.code.toUpperCase();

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
        aria-labelledby="delete-research-title"
        className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-xl bg-[var(--surface)] p-4 text-[var(--text)] shadow-xl"
      >
        <h3 id="delete-research-title" className="text-lg font-bold">
          刪除調研紀錄？
        </h3>
        <p className="mt-2 text-sm leading-6">
          將永久刪除{" "}
          <strong>
            <span className="num">{s.code}</span> {s.name}
          </strong>
          （{s.market === "TW" ? "台股" : "美股"}）的調研紀錄，包括診斷答案與評分、五階作答與補考、三問結論與追問紀錄。刪除後無法復原；若只是暫停，請改用封存。
        </p>
        <div className="mt-3 rounded-lg border border-[var(--border)] p-3 text-sm leading-6">
          <strong>共享背景不受影響</strong>
          <span className="block text-[var(--dim)]">
            已加入共享背景的內容保留；追蹤清單與篩選清單也不受影響，刪除的只有這一檔的調研紀錄。
          </span>
        </div>
        <label className="mt-3 block text-sm">
          請輸入代號 <span className="num font-bold">{s.code}</span> 以確認刪除
          <input
            ref={inputRef}
            aria-label={`輸入代號 ${s.code} 確認刪除調研`}
            value={confirmCode}
            onChange={(e) => setConfirmCode(e.target.value)}
            placeholder={s.code}
            autoComplete="off"
            className="num mt-1 min-h-11 w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
          />
        </label>
        {error && (
          <p role="alert" className="mt-2 text-sm leading-6 text-[var(--down)]">
            {error}
          </p>
        )}
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={props.onCancel}
            disabled={deleteMutation.isPending}
            className="min-h-11 flex-1 rounded-lg border border-[var(--border)] px-4 py-2.5 text-sm font-medium disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => deleteMutation.mutate()}
            disabled={!codeMatches || deleteMutation.isPending}
            className="min-h-11 flex-1 rounded-lg bg-[var(--down)] px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-40"
          >
            {deleteMutation.isPending ? "刪除中…" : `確認刪除 ${s.code} 調研`}
          </button>
        </div>
        {!codeMatches && (
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            輸入正確代號後，「確認刪除」才可點選；取消不會做任何變更。
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 調研 tab overview (read + delete; other writes live in the workspace)
// ---------------------------------------------------------------------------

const GROUPS: { key: string; title: string }[] = [
  { key: "active", title: "調研中" },
  { key: "observe", title: "觀察中" },
  { key: "eliminate", title: "已淘汰" },
  { key: "promote", title: "已晉升" },
];

function SessionRow(props: {
  session: Session;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const s = props.session;
  const group = researchGroupOf(s);
  const due = group === "observe" ? daysUntil(s.observeDate) : null;
  const statusLine =
    group === "active"
      ? s.pendingFollowupCount > 0
        ? `下一步：回答追問（${s.pendingFollowupCount} 題）`
        : s.diagnosisGradingStatus === "pending"
          ? "下一步：等待診斷評分"
          : s.diagnosisGradingStatus !== "graded" && s.diagnosisScore === null
            ? "下一步：完成熟悉度診斷"
            : `下一步：第 ${s.currentStage}/5 階`
      : group === "observe"
        ? `觀察中・驗證點 ${s.observeDate ?? "—"}${due !== null ? (due < 0 ? `（已到期 ${-due} 天）` : `（距到期 ${due} 天）`) : ""}`
        : group === "eliminate"
          ? `已淘汰${s.decisionReason ? `・${s.decisionReason}` : ""}`
          : group === "promote"
            ? `已晉升追蹤・${fmtDate(s.decidedAt)}`
            : "已封存";
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <button
        type="button"
        onClick={props.onOpen}
        aria-label={`開啟 ${s.code} ${s.name} 調研工作區`}
        className="w-full text-left"
      >
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="num text-base font-bold">{s.code}</span>
          <span className="text-base font-semibold">{s.name}</span>
          <ResearchBadge state={s} />
        </span>
        <span className="mt-2 block">
          <LearningProgress score={s.completenessScore} />
        </span>
        <span className="mt-1 block text-sm leading-6">{statusLine}</span>
      </button>
      <div className="mt-1 flex justify-end">
        <button
          type="button"
          onClick={props.onDelete}
          aria-label={`刪除 ${s.code} ${s.name} 調研紀錄`}
          className="min-h-11 px-2 text-sm font-semibold text-[var(--down)]"
        >
          刪除調研
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 手動開新調研（調研頁最上方）：比照追蹤清單「手動新增個股」spec——只需
// 填股票代號或公司名稱（擇一，含 Google／輝達等常用名稱），送出先定位
// 個股（本地篩選母體／調研清單＋server resolveStockQuery 的 Yahoo／
// 證交所／櫃買中心比對，與追蹤共用同一 action 與常用名稱對照），跳出
// 確認框顯示定位到的個股或可能選項，確認後才建立調研工作區；未定位到
// 時確認框提供手動填寫代號／名稱／市場。已有調研者不重複建立，確認框
// 改提供開啟既有工作區（已淘汰者顯示重開條件、不靜默重開；已封存者
// 確認後開新一輪）。產業由定位結果帶入，未定位手動填寫者留空，生成
// 題目時再分類，不要求使用者另外提供。
// ---------------------------------------------------------------------------

function ManualStartResearchForm(props: {
  universe: UniverseSlimStock[];
  activeCount: number | null;
  onOpen: (sessionId: string) => void;
}) {
  const invalidate = useInvalidateResearch();
  const researchState = useQuery({
    queryKey: ["researchState"],
    queryFn: () => api.getResearchState({}),
  });
  const states = researchState.data?.states ?? [];
  const [query, setQuery] = useState("");
  const [queryError, setQueryError] = useState("");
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
  const trimmedQuery = query.trim();
  const stateByKey = new Map(states.map((s) => [candidateKey(s), s]));

  const localCandidates = (q: string): StockCandidate[] => {
    const out: StockCandidate[] = [];
    for (const s of props.universe) {
      const score = localMatchScore(q, s.code, s.name);
      if (score > 0)
        out.push({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry: s.subIndustry || s.industry,
          source: "篩選清單",
          alreadyTracked: false,
          score,
        });
    }
    for (const s of states) {
      const score = localMatchScore(q, s.code, s.name);
      if (score > 0)
        out.push({
          code: s.code.toUpperCase(),
          name: s.name,
          market: s.market,
          industry:
            s.industryPrimary === "未分類" ? "" : s.industryPrimary,
          source: "調研清單",
          alreadyTracked: false,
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
    // Prefill the manual fallback from the query shape, same as tracking:
    // digits look like a TW code, CJK like a TW name, Latin like a US
    // code/name.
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
      setManualCode(
        /^[A-Za-z][A-Za-z0-9.]{0,9}$/.test(q) ? q.toUpperCase() : "",
      );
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
        `定位服務未能連線（${e instanceof Error ? e.message : "未知錯誤"}），以下為本地清單比對結果；若未定位到，可手動填寫代號與名稱開調研。`,
      );
    },
  });

  const startMutation = useMutation({
    mutationFn: (c: {
      code: string;
      name: string;
      market: "US" | "TW";
      industry: string;
    }) =>
      api.startResearch({
        code: c.code,
        name: c.name,
        market: c.market,
        industry: c.industry,
        entrySource: "research",
      }),
    onSuccess: (r) => {
      if (r.ok && r.sessionId) {
        setDialog(null);
        setQuery("");
        invalidate();
        props.onOpen(r.sessionId);
      } else {
        setDialogError(r.message);
      }
    },
    onError: (e) =>
      setDialogError(
        e instanceof Error ? e.message : "建立調研失敗，請再試一次。",
      ),
  });

  // 第一步加入母體取得分析報告，ready 才接續 startResearch。
  const joinGate = useUniverseJoinGate<{
    code: string;
    name: string;
    market: "US" | "TW";
    industry: string;
  }>("research", (payload) => startMutation.mutate(payload));

  const closeDialog = () => {
    joinGate.reset();
    setDialog(null);
  };

  const submit = () => {
    if (!trimmedQuery) {
      setQueryError("請填股票代號或公司名稱（擇一即可）。");
      return;
    }
    setQueryError("");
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
  }, [dialog]);

  const candidates = dialog?.candidates ?? [];
  const top = candidates[0];
  const second = candidates[1];
  const located =
    top !== undefined && top.score >= 95 && (!second || second.score < 95);
  const selected = candidates.find((c) => candidateKey(c) === selectedKey);
  const effective = manualOpen
    ? {
        code: manualCode.trim().toUpperCase(),
        name: manualName.trim(),
        market: manualMarket,
        industry: "",
      }
    : selected;
  const existing = effective
    ? stateByKey.get(candidateKey(effective))
    : undefined;
  const existingReusable =
    existing !== undefined && existing.status !== "archived";
  const limitReached =
    props.activeCount !== null &&
    props.activeCount >= 3 &&
    !existingReusable;

  const confirm = () => {
    setDialogError("");
    if (manualOpen) {
      if (!effective?.code || !effective.name) {
        setManualError("手動開調研需填個股代號與名稱（市場請一併確認）。");
        return;
      }
      setManualError("");
    }
    if (!effective || limitReached) return;
    if (existingReusable) {
      // 既有調研開啟不走加入母體流程。
      startMutation.mutate(effective);
      return;
    }
    // 第一步先加入母體取得分析報告，ready 後自動接續開調研。
    joinGate.begin(effective, effective);
  };

  return (
    <section
      aria-label="手動開新調研"
      className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <h3 className="text-base font-bold">手動開新調研</h3>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        填代號或公司名稱，確認個股後開始。
      </p>
      <label className="mt-3 block text-xs text-[var(--dim)]">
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
      {queryError && (
        <p role="alert" className="mt-2 text-sm text-[var(--down)]">
          {queryError}
        </p>
      )}
      <button
        type="button"
        onClick={submit}
        disabled={resolveMutation.isPending}
        className={`${primaryBtn} mt-3 w-full`}
      >
        {resolveMutation.isPending ? "定位個股中…" : "定位個股並確認開調研"}
      </button>
      <InfoDetails label="開始方式">
        <p>
          確認個股後先取得分析報告，就緒後接續開始調研。同時進行上限 3 檔
          {props.activeCount !== null &&
            `（目前 ${props.activeCount} 檔進行中）`}
          。
        </p>
      </InfoDetails>

      {dialog && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 pb-safe-offset-4 sm:items-center"
          onClick={closeDialog}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="確認定位到的個股並開新調研"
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
              查詢：「{trimmedQuery}」。確認後先取得分析報告，報告就緒後才建立調研；開啟既有調研不需此步。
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
                  const cExisting = stateByKey.get(key);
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
                        name="research-stock-candidate"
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
                          {cExisting && <ResearchBadge state={cExisting} />}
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
                」。請檢查拼字後返回修改，或直接在下方手動填寫代號、名稱與市場開調研。
              </p>
            )}
            {!manualOpen && candidates.length > 0 && (
              <button
                type="button"
                onClick={() => { setManualOpen(true); joinGate.reset(); }}
                className="mt-3 text-sm font-medium text-[var(--teal)] underline"
              >
                都不是？手動填寫代號／名稱開調研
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
                      {...FIELDS.startResearch.code}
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
                      {...FIELDS.startResearch.name}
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
            {existing && existingReusable && (
              <p className="mt-3 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
                {existing.code} {existing.name} 已有調研紀錄，不會重複建立。
                {existing.decision === "eliminate"
                  ? "已淘汰：開啟工作區顯示淘汰理由與重開條件，確認後才重開新一輪，不會靜默重開。"
                  : "確認後開啟既有工作區續走。"}
              </p>
            )}
            {existing && !existingReusable && (
              <p className="mt-3 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
                {existing.code} {existing.name}{" "}
                的調研紀錄已封存（資料保留）；確認後建立新一輪調研工作區。
              </p>
            )}
            {limitReached && (
              <p className="mt-3 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]">
                同時進行中的調研已達上限 3
                檔。請先完成或封存一檔（封存資料保留、可重開），再開新檔。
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
                className={`${ghostBtn} flex-1`}
              >
                返回修改
              </button>
              <button
                type="button"
                onClick={confirm}
                disabled={
                  startMutation.isPending ||
                  joinGate.busy ||
                  limitReached ||
                  (!manualOpen && !selected)
                }
                className={`${primaryBtn} flex-[2]`}
              >
                {joinGate.phase === "pending"
                  ? "分析報告產出中…"
                  : joinGate.phase === "joining"
                    ? "取得報告中…"
                    : startMutation.isPending
                      ? "建立中…"
                      : existingReusable && effective
                    ? `開啟既有調研 ${effective.code} ${effective.name}`
                    : manualOpen
                      ? "以此資料開新調研"
                      : effective
                        ? `確認開新調研 ${effective.code} ${effective.name}`
                        : "確認開新調研"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export function ResearchView(props: {
  onOpen: (sessionId: string) => void;
  universe: UniverseSlimStock[];
}) {
  const [query, setQuery] = usePersistedState("researchQuery", "");
  const [status, setStatus] = usePersistedState<
    "all" | "active" | "observe" | "eliminate" | "promote" | "archived"
  >("researchStatus", "all");
  const [industry, setIndustry] = usePersistedState("researchIndustry", "all");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Session | null>(null);
  const overview = useQuery({
    queryKey: ["researchOverview", query, status, industry],
    queryFn: () => api.getResearchOverview({ query, status, industry }),
  });
  const data = overview.data;

  const grouped = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of data?.sessions ?? []) {
      const g = researchGroupOf(s);
      map.set(g, [...(map.get(g) ?? []), s]);
    }
    // Observe: overdue first.
    const observe = map.get("observe");
    if (observe) {
      observe.sort(
        (a, b) =>
          (daysUntil(a.observeDate) ?? 9999) - (daysUntil(b.observeDate) ?? 9999),
      );
    }
    return map;
  }, [data]);

  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-2xl font-bold">調研</h2>
        <span className="text-sm text-[var(--dim)]">研究學習工具，不是買賣建議</span>
      </div>
      <ManualStartResearchForm
        universe={props.universe}
        activeCount={data ? data.activeCount : null}
        onOpen={props.onOpen}
      />
      {data && data.pendingRechecks.length > 0 && (
        <section
          aria-label="複檢待答"
          className="mt-3 rounded-xl border-2 border-[var(--amber)] bg-[var(--surface)] p-3"
        >
          <h3 className="text-base font-bold">
            複檢待答（{data.pendingRechecks.length} 題）
          </h3>
          <div className="mt-2 space-y-2">
            {data.pendingRechecks.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => props.onOpen(r.sessionId)}
                aria-label={`開啟 ${r.code} ${r.name} 複檢`}
                className="min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-left text-sm leading-6"
              >
                <span className="num font-bold">{r.code}</span> {r.name}
                {r.eventTitle && <>・{r.eventTitle}</>}
                <span className="block text-[var(--dim)]">
                  {r.status === "pending_grading"
                    ? "已送出，評分中"
                    : `待作答${r.expiresAt ? `・到期 ${fmtDate(r.expiresAt)}（逾期不扣分）` : ""}`}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
      {notice && (
        <p className="mt-2 rounded-lg bg-[var(--teal-bg)] p-2 text-sm leading-6 text-[var(--teal)]">
          {notice}
        </p>
      )}
      {error && (
        <p className="mt-2 rounded-lg bg-[var(--down-bg)] p-2 text-sm leading-6 text-[var(--down)]">
          {error}
        </p>
      )}

      <div className="mt-3 space-y-2">
        <input
          {...FIELDS.getResearchOverview.query}
          aria-label="搜尋調研代號或名稱"
          placeholder="搜尋代號或名稱（如 NVDA、台積電）"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className={inputCls}
        />
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="依狀態篩選">
          {(
            [
              ["all", "全部"],
              ["active", "調研中"],
              ["observe", "觀察中"],
              ["eliminate", "已淘汰"],
              ["promote", "已晉升"],
              ["archived", "已封存"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={status === value}
              onClick={() => setStatus(value)}
              className={`min-h-11 rounded-lg border px-3 text-sm font-semibold ${
                status === value
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
              }`}
            >
              {label}
            </button>
          ))}
          <select
            aria-label="依產業篩選"
            value={industry}
            onChange={(e) => setIndustry(e.target.value)}
            className="min-h-11 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
          >
            <option value="all">全部產業</option>
            {(data?.industries ?? []).map((ind) => (
              <option key={ind} value={ind}>
                {ind}
              </option>
            ))}
          </select>
        </div>
      </div>

      {overview.isPending && <p className="mt-4 text-sm text-[var(--dim)]">載入調研紀錄…</p>}
      {data && data.totalSessions === 0 && (
        <div className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="text-sm leading-6">
            尚無調研紀錄。用上方輸入代號或公司名稱開始第一檔。
          </p>
        </div>
      )}
      {data && data.totalSessions > 0 && data.sessions.length === 0 && (
        <p className="mt-4 text-sm leading-6 text-[var(--dim)]">
          目前搜尋／篩選下沒有調研紀錄；放寬條件可看全部 {data.totalSessions} 筆。
        </p>
      )}

      {GROUPS.map((g) => {
        const rows = grouped.get(g.key) ?? [];
        if (rows.length === 0) return null;
        return (
          <section key={g.key} aria-label={g.title} className="mt-5">
            <h3 className="text-base font-bold">
              {g.title}（{rows.length}）
            </h3>
            <div className="mt-2 space-y-2">
              {rows.map((s) => (
                <SessionRow
                  key={s.id}
                  session={s}
                  onOpen={() => props.onOpen(s.id)}
                  onDelete={() => setDeleting(s)}
                />
              ))}
            </div>
          </section>
        );
      })}
      {(grouped.get("archived") ?? []).length > 0 && (
        <details className="mt-5">
          <summary className="min-h-11 cursor-pointer text-base font-bold">
            已封存（{(grouped.get("archived") ?? []).length}）
          </summary>
          <div className="mt-2 space-y-2">
            {(grouped.get("archived") ?? []).map((s) => (
              <SessionRow
                key={s.id}
                session={s}
                onOpen={() => props.onOpen(s.id)}
                onDelete={() => setDeleting(s)}
              />
            ))}
          </div>
        </details>
      )}

      {deleting && (
        <DeleteResearchDialog
          session={deleting}
          onCancel={() => setDeleting(null)}
          onDeleted={(message) => {
            setDeleting(null);
            setNotice(message);
            setError("");
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Single-stock workspace
// ---------------------------------------------------------------------------

// Jump navigation (2026-12-18): the five stage progress cards, plus the
// diagnosis / conclusion entries under them, smooth-scroll to their
// section and briefly ring-highlight it so the landing spot is obvious
// on a phone. The ring is box-shadow only — no layout shift, no
// horizontal overflow — and the highlight state is transient (never
// persisted), so screen/scroll restoration is untouched.
const jumpHighlightCls =
  "ring-2 ring-[var(--teal)] ring-offset-2 ring-offset-[var(--bg)]";

const STAGE_STATE_META: Record<string, { label: string; cls: string }> = {
  confirmed: { label: "已確認", cls: "bg-[var(--teal-bg)] text-[var(--teal)]" },
  half: { label: "半懂", cls: "bg-[var(--amber-bg)] text-[var(--amber)]" },
  in_progress: { label: "進行中", cls: "bg-[var(--accent)] text-[var(--on-accent)]" },
  unlearned: { label: "未懂待回頭", cls: "bg-[var(--down-bg)] text-[var(--down)]" },
  skipped: { label: "跳過未驗證", cls: "bg-[var(--surface-alt)] text-[var(--dim)]" },
  not_started: { label: "未開始", cls: "bg-[var(--surface-alt)] text-[var(--dim)]" },
};

// Dynamic follow-ups （動態追問）: Muse grades an answer and judges whether
// the concept is clarified; unclarified answers get one targeted
// follow-up under the original question, max 2 rounds, then a reteach
// note + half-understood mark. The parent score shown is the
// post-follow-up final score.
// The reteach note is one piece of content with one label （補教）.
// Stored text sometimes carries its own「補教說明：」/「補教：」prefix
// (fallback template / grader wording); strip it so the label is not
// repeated, and compare stripped text when de-duplicating displays.
function stripReteachLabel(text: string): string {
  return text
    .trim()
    .replace(/^(?:補教說明|補教)\s*[:：]\s*/, "")
    .trim();
}

function followupSummary(followups: Followup[]) {
  return {
    pendingAnswer: followups.filter((f) => f.status === "pending_answer")
      .length,
    pendingGrading: followups.filter((f) => f.status === "pending_grading")
      .length,
    half: followups.some((f) => f.halfMarked),
    clarified:
      followups.length > 0 &&
      followups.every((f) => f.status === "graded") &&
      followups.some((f) => f.clarified === true) &&
      !followups.some((f) => f.halfMarked),
  };
}

function FollowupItem(props: {
  followup: Followup;
  label: string;
  readOnly: boolean;
  // Controlled draft: the owning card collects every pending follow-up
  // answer so 一次送出全部 sends them together. There is no per-question
  // 送出追問回答 button anywhere (user decision 2026-12-18): it blocked
  // blank answers, contradicting 未答＝不懂, so clicking it looked
  // broken; the one batch button covers a single pending follow-up too.
  draft: string;
  onDraftChange: (value: string) => void;
  draftDisabled?: boolean;
}) {
  const f = props.followup;
  const statusLabel =
    f.status === "pending_answer"
      ? "有追問待答"
      : f.status === "pending_grading"
        ? "評分中…"
        : f.halfMarked
          ? "半懂（已給補教）"
          : f.clarified
            ? "已釐清"
            : "仍未釐清";
  return (
    <div className="mt-3 text-sm leading-6">
      <p className="flex flex-wrap items-center gap-2">
        <strong>
          動態追問・第 {f.round} 輪（最多 2 輪）
        </strong>
        <span
          className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
            f.status === "graded" && f.clarified
              ? "bg-[var(--teal-bg)] text-[var(--teal)]"
              : "bg-[var(--amber-bg)] text-[var(--amber)]"
          }`}
        >
          {statusLabel}
        </span>
        {f.scoreBefore !== null && (
          <span className="text-[var(--dim)]">追問前 {f.scoreBefore} 分</span>
        )}
      </p>
      {f.confusion && (
        <p className="mt-1 whitespace-pre-wrap break-words text-[var(--dim)]">
          未釐清點：{f.confusion}
        </p>
      )}
      <p className={`mt-1 font-medium ${questionCls}`}>{f.question}</p>
      {f.status !== "pending_answer" && f.answer && (
        <p className="mt-1 whitespace-pre-wrap break-words leading-7">
          {f.answer === "（未答・不懂）" || f.answer === "（未答）" ? (
            <>
              <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
                未答（不懂）
              </span>{" "}
              留空直接送出，與答錯區分
              {f.score !== null && <>・{f.score} 分</>}
              {f.status === "pending_grading" && <>（評分中…）</>}
            </>
          ) : (
            <>
              <strong>追問回答：</strong>
              {f.answer}
              {f.score !== null && <>（最終 {f.score} 分）</>}
              {f.status === "pending_grading" && <>（評分中…）</>}
            </>
          )}
        </p>
      )}
      {f.comment && (
        <p className="mt-1 whitespace-pre-wrap break-words leading-7 text-[var(--dim)]">
          評語：{f.comment}
        </p>
      )}
      {stripReteachLabel(f.reteachNote) && (
        <p className="mt-2 whitespace-pre-wrap break-words leading-7">
          <strong>補教：</strong>
          {stripReteachLabel(f.reteachNote)}
        </p>
      )}
      {f.status === "pending_answer" && !props.readOnly && (
        <div className="mt-2 space-y-2">
          <textarea
            {...FIELDS.submitFollowupsBatch.answers.answer}
            aria-label={`${props.label}追問第 ${f.round} 輪回答`}
            placeholder="回答這題追問（關鍵詞短答可；不懂就留空）"
            value={props.draft}
            disabled={props.draftDisabled}
            onChange={(e) => props.onDraftChange(e.target.value)}
            rows={2}
            className={textareaCls}
          />
          <p className="text-sm leading-6 text-[var(--dim)]">
            填好後用下方按鈕送出答案；不懂留空，視為未答（不懂）。
          </p>
        </div>
      )}
    </div>
  );
}

function FollowupThread(props: {
  followups: Followup[];
  targetKey: string;
  label: string;
  readOnly: boolean;
  drafts: Record<string, string>;
  onDraftChange: (followupId: string, value: string) => void;
  draftDisabled?: boolean;
}) {
  const items = props.followups
    .filter((f) => f.targetKey === props.targetKey)
    .sort((a, b) => a.round - b.round);
  if (items.length === 0) return null;
  return (
    <div>
      {items.map((f) => (
        <FollowupItem
          key={f.id}
          followup={f}
          label={props.label}
          readOnly={props.readOnly}
          draft={props.drafts[f.id] ?? ""}
          onDraftChange={(value) => props.onDraftChange(f.id, value)}
          draftDisabled={props.draftDisabled}
        />
      ))}
    </div>
  );
}

// 一次送出全部 for one card's pending follow-ups: drafts live in the
// owning card, one click sends every pending answer (blank = 未答・
// 不懂, no confirmation) for a single Muse grading. Clicking gives
// immediate feedback synchronously (status + button label change
// before the request resolves) and the result message stays visible
// after the pending list empties, so a click never looks dead.
function useFollowupBatch(
  sessionId: string,
  pendingFollowups: Followup[],
  onNotice: (msg: string, isError?: boolean) => void,
) {
  const invalidate = useInvalidateResearch();
  const seedDraft = (f: Followup) =>
    f.answer === "（未答・不懂）" || f.answer === "（未答）" ? "" : f.answer;
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(pendingFollowups.map((f) => [f.id, seedDraft(f)])),
  );
  const pendingIdsKey = pendingFollowups.map((f) => f.id).join(",");
  useEffect(() => {
    // New round-2 follow-ups appear after grading; seed their drafts
    // without wiping anything already typed.
    setDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const f of pendingFollowups) {
        if (!(f.id in next)) {
          next[f.id] = seedDraft(f);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // pendingFollowups identity changes every render; key on its ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingIdsKey]);
  const [feedback, setFeedback] = useState<{
    msg: string;
    error: boolean;
  } | null>(null);
  const mutation = useMutation({
    mutationFn: () =>
      api.submitFollowupsBatch({
        sessionId,
        answers: pendingFollowups.map((f) => ({
          followupId: f.id,
          answer: (drafts[f.id] ?? "").trim(),
        })),
      }),
    onSuccess: (r) => {
      setFeedback({ msg: r.message, error: !r.ok });
      onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg =
        e instanceof Error
          ? e.message
          : pendingFollowups.length === 1
            ? "送出答案失敗，請再試一次。"
            : "一次送出全部失敗，請再試一次。";
      setFeedback({ msg, error: true });
      onNotice(msg, true);
    },
  });
  const filledCount = pendingFollowups.filter(
    (f) => (drafts[f.id] ?? "").trim() !== "",
  ).length;
  return {
    drafts,
    onDraftChange: (followupId: string, value: string) =>
      setDrafts((prev) => ({ ...prev, [followupId]: value })),
    pendingCount: pendingFollowups.length,
    filledCount,
    unfilledCount: pendingFollowups.length - filledCount,
    isPending: mutation.isPending,
    feedback,
    submit: () => {
      // Immediate feedback on the click itself, before any await.
      setFeedback({
        msg:
          pendingFollowups.length === 1
            ? "已收到點擊，正在送出答案…"
            : `已收到點擊，正在一次送出 ${pendingFollowups.length} 題追問…`,
        error: false,
      });
      mutation.mutate();
    },
  };
}

type FollowupBatch = ReturnType<typeof useFollowupBatch>;

function FollowupBatchPanel(props: { batch: FollowupBatch }) {
  const b = props.batch;
  if (b.pendingCount === 0) {
    return b.feedback ? (
      <p
        role={b.feedback.error ? "alert" : "status"}
        className={`mt-2 rounded-lg p-2 text-sm leading-6 ${
          b.feedback.error
            ? "bg-[var(--down-bg)] text-[var(--down)]"
            : "bg-[var(--teal-bg)] text-[var(--teal)]"
        }`}
      >
        {b.feedback.msg}
      </p>
    ) : null;
  }
  const single = b.pendingCount === 1;
  return (
    <div className="mt-2 rounded-lg border border-[var(--amber)] bg-[var(--amber-bg)] p-2 text-sm leading-6">
      <p className="font-semibold">
        {single
          ? "追問送出答案（1 題待答）"
          : `追問一次送出全部（${b.pendingCount} 題待答）`}
      </p>
      <p>懂的填、不懂留空，送出後由 Muse 評分。</p>
      <InfoDetails label="留空會怎樣">
        <p>
          未填視為不懂，不阻擋、不需確認，直接以「未答（不懂）」送出，該題 0
          分並生成追問或補教，與答錯區分標示。
        </p>
      </InfoDetails>
      <p role="status" className="mt-2 text-sm font-semibold">
        {b.isPending
          ? "送出中…"
          : `已填 ${b.filledCount}／未填 ${b.unfilledCount}（未答・不懂）`}
      </p>
      <button
        type="button"
        disabled={b.isPending}
        onClick={b.submit}
        className={`${primaryBtn} mt-2 w-full`}
      >
        {b.isPending
          ? single
            ? "送出中…"
            : "一次送出中…"
          : single
            ? "送出答案"
            : `一次送出全部（${b.pendingCount} 題）`}
      </button>
      {b.feedback && (
        <p
          role={b.feedback.error ? "alert" : "status"}
          className={`mt-2 rounded-lg bg-[var(--surface)] p-2 text-sm leading-6 ${
            b.feedback.error ? "text-[var(--down)]" : "text-[var(--teal)]"
          }`}
        >
          {b.feedback.msg}
        </p>
      )}
    </div>
  );
}

function DiagnosisCard(props: {
  session: Session;
  followups: Followup[];
  readOnly: boolean;
  highlighted?: boolean;
  open?: boolean;
  onToggleOpen?: () => void;
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const open = props.open ?? true;
  const invalidate = useInvalidateResearch();
  const s = props.session;
  // The user only answers; Muse grades (2026-12-18 correction). Answers
  // already filled in (e.g. Unity's three) are kept and can be submitted
  // as-is. Legacy rows recorded before grading status existed show their
  // score only when decided/read-only; an active row with no status is
  // treated as not yet graded, never as a self-scored 0/6.
  const gradingStatus = s.diagnosisGradingStatus;
  const graded =
    gradingStatus === "graded" ||
    (props.readOnly && s.diagnosisScore !== null);
  const pending = gradingStatus === "pending";
  // Submitted answers lock (user decision 2026-12-21): once sent for
  // grading (pending or graded) the answer renders as plain text, not
  // an editable input, and the submit button goes away. The only
  // remaining submit path is retrying a grading dispatch that failed
  // (status reset to "" server-side, answers retained) or a pending
  // grading that never came back.
  const locked = pending || graded;
  const initial: { question: string; answer: string }[] =
    s.diagnosisAnswers.length > 0
      ? s.diagnosisAnswers.map((a) => ({
          question: a.question,
          answer: a.answer,
        }))
      : [
          { question: "定位：這家公司靠什麼賺錢、賣給誰？", answer: "" },
          { question: "態勢：產業現在往哪走、誰在搶什麼？", answer: "" },
          { question: "對手：主要競爭者是誰、護城河在哪？", answer: "" },
        ];
  const [answers, setAnswers] = useState(initial);
  const [feedback, setFeedback] = useState<{ msg: string; error: boolean } | null>(
    null,
  );
  const mutation = useMutation({
    mutationFn: () => api.submitDiagnosis({ sessionId: s.id, answers }),
    onSuccess: (r) => {
      setFeedback({ msg: r.message, error: !r.ok });
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : "送出診斷失敗，請再試一次。";
      setFeedback({ msg, error: true });
      props.onNotice(msg, true);
    },
  });
  const pathLabel =
    s.pathMode === "fast"
      ? "快速版"
      : s.pathMode === "skip_to_3"
        ? "跳至第 3 階＋補考"
        : "全程五階";
  const fu = followupSummary(props.followups.filter((f) => f.scope === "diagnosis"));
  const batch = useFollowupBatch(
    s.id,
    props.followups
      .filter((f) => f.scope === "diagnosis" && f.status === "pending_answer")
      .sort((a, b) => a.targetKey.localeCompare(b.targetKey) || a.round - b.round),
    props.onNotice,
  );
  const statusText = mutation.isPending
    ? "送出中…"
    : pending || fu.pendingGrading > 0
      ? "評分中…"
      : fu.pendingAnswer > 0
        ? `有追問待答（${fu.pendingAnswer} 題）`
        : graded && s.diagnosisScore !== null
          ? fu.half
            ? `評分完成：${s.diagnosisScore}/6・${pathLabel}・部分半懂`
            : `已釐清：${s.diagnosisScore}/6・${pathLabel}`
          : "尚未送出評分";
  return (
    <section
      id="research-diagnosis"
      aria-label="熟悉度診斷"
      className={`mt-3 scroll-mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 transition-shadow duration-500 ${
        props.highlighted ? jumpHighlightCls : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">熟悉度診斷</h3>
        {graded && s.diagnosisScore !== null && (
          <span className="rounded bg-[var(--teal-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--teal)]">
            {s.diagnosisScore}/6・{pathLabel}
          </span>
        )}
        {pending && (
          <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            評分中…
          </span>
        )}
        {fu.pendingAnswer > 0 && (
          <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            有追問待答（{fu.pendingAnswer} 題）
          </span>
        )}
        {locked && !props.readOnly && (
          <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-xs font-semibold text-[var(--dim)]">
            已送出
          </span>
        )}
        <CollapseToggle label="熟悉度診斷" open={open} onToggle={props.onToggleOpen} />
      </div>
      <div hidden={!open}>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        {locked ? "已送出，答案鎖定。" : "三題短答，送出後由 Muse 評分；不懂可留空。"}
      </p>
      <InfoDetails label="評分方式">
        <p>
          每題 0/1/2 分，2 分須說出機制；未釐清會追問（每題最多 2
          輪，仍未釐清給補教並標記半懂），最終分數以追問後為準。評分後自動生成五階題目；完全不了解就留空送出，走全程五階。送出後答案即鎖定。
        </p>
      </InfoDetails>
      <div className="mt-2 space-y-3">
        {answers.map((a, i) => {
          const stored = s.diagnosisAnswers[i];
          return (
            <div
              key={i}
              className={i > 0 ? "border-t border-[var(--border)] pt-3" : "pt-1"}
            >
              <p className={`font-semibold ${questionCls}`}>{a.question}</p>
              {props.readOnly || locked ? (
                <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-7">
                  <strong>回答：</strong>
                  {(stored?.answer ?? a.answer) || "（未答）"}
                  {stored && stored.score !== null && <>（{stored.score} 分）</>}
                  {pending && <>（待 Muse 評分）</>}
                  {stored?.comment && (
                    <span className="block text-[var(--dim)]">
                      評語：{stored.comment}
                    </span>
                  )}
                </p>
              ) : (
                <input
                  aria-label={`診斷第 ${i + 1} 題回答`}
                  placeholder="短答（關鍵詞可，完全不了解可留空）"
                  value={a.answer}
                  disabled={mutation.isPending}
                  onChange={(e) =>
                    setAnswers(
                      answers.map((x, j) =>
                        j === i ? { ...x, answer: e.target.value } : x,
                      ),
                    )
                  }
                  className={`${inputCls} mt-1`}
                />
              )}
              <FollowupThread
                followups={props.followups}
                targetKey={`diagnosis:${i}`}
                label={`診斷第 ${i + 1} 題`}
                readOnly={props.readOnly}
                drafts={batch.drafts}
                onDraftChange={batch.onDraftChange}
                draftDisabled={batch.isPending}
              />
            </div>
          );
        })}
      </div>
      {!props.readOnly && <FollowupBatchPanel batch={batch} />}
      {!props.readOnly && (
        <>
          {!locked && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={mutation.isPending}
                onClick={() => {
                  setFeedback(null);
                  mutation.mutate();
                }}
                className={`${primaryBtn} flex-1`}
              >
                {mutation.isPending ? "送出中…" : "送出診斷"}
              </button>
              <span role="status" className="text-sm font-semibold">
                {statusText}
              </span>
            </div>
          )}
          {pending && (
            <button
              type="button"
              disabled={mutation.isPending}
              onClick={() => {
                setFeedback(null);
                mutation.mutate();
              }}
              className="mt-1 min-h-11 text-sm font-semibold text-[var(--teal)]"
            >
              評分遲遲未回？重新送出評分
            </button>
          )}
          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={`mt-2 rounded-lg p-2 text-sm leading-6 ${
                feedback.error
                  ? "bg-[var(--down-bg)] text-[var(--down)]"
                  : "bg-[var(--teal-bg)] text-[var(--teal)]"
              }`}
            >
              {feedback.msg}
            </p>
          )}
        </>
      )}
      </div>
    </section>
  );
}

// Generation status row (v2.1 限縮版，complexity budget: one row).
// Diagnosis grading auto-triggers generation; this row shows progress
// (generating -> adversarial checking -> ready/partial/failed), the
// refusal / misjudgment flags, and the generate/retry button for
// existing sessions. Template questions stay usable throughout.
function GenerationPanel(props: {
  session: Session;
  readOnly: boolean;
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const invalidate = useInvalidateResearch();
  const s = props.session;
  const g = s.generation;
  const [feedback, setFeedback] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: () =>
      api.generateStageQuestions({
        sessionId: s.id,
        reason: "manual",
        stage: null,
      }),
    onSuccess: (r) => {
      setFeedback(r.message);
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : "生成觸發失敗，請再試一次。";
      setFeedback(msg);
      props.onNotice(msg, true);
    },
  });
  const regenerateMutation = useMutation({
    mutationFn: () => api.regenerateFailedStages({ sessionId: s.id }),
    onSuccess: (r) => {
      setFeedback(r.message);
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : "重生成觸發失敗，請再試一次。";
      setFeedback(msg);
      props.onNotice(msg, true);
    },
  });
  // Decided sessions with no generation record hide this row.
  if (
    props.readOnly &&
    g.stageOutcomes.length === 0 &&
    g.status === "none" &&
    s.diagnosisScore === null
  )
    return null;
  const diagnosed = s.diagnosisScore !== null;
  const inFlight = g.status === "generating" || g.status === "checking";
  const stale =
    inFlight &&
    g.at !== null &&
    Date.now() - new Date(g.at).getTime() > 5 * 60 * 1000;
  const statusLabel = mutation.isPending
    ? "已收到點擊，正在觸發生成…"
    : stale
      ? "題目生成逾時，部分題目為模板題，可重試"
      : g.status === "generating"
        ? "題目生成中…"
        : g.status === "checking"
          ? "題目檢查中…"
          : g.status === "ready"
            ? "題目已生成"
            : g.status === "partial"
              ? "資料未齊：部分題目為模板題"
              : g.status === "failed"
                ? "題目生成失敗，保留模板題"
                : diagnosed
                  ? "可生成五階題目"
                  : "診斷評分後自動生成五階題目";
  const buttonLabel = mutation.isPending
    ? "觸發中…"
    : inFlight && !stale
      ? g.status === "checking"
        ? "檢查中…"
        : "生成中…"
      : stale || g.status === "failed"
        ? "重新生成題目（重試）"
        : g.status === "ready" || g.status === "partial"
          ? "重新生成五階題目"
          : "依診斷生成五階題目";
  return (
    <section
      aria-label="五階題目生成"
      className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">題目狀態</h3>
        <span
          role="status"
          className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
            g.status === "ready"
              ? "bg-[var(--teal-bg)] text-[var(--teal)]"
              : g.status === "failed" || stale
                ? "bg-[var(--down-bg)] text-[var(--down)]"
                : inFlight || g.status === "partial"
                  ? "bg-[var(--amber-bg)] text-[var(--amber)]"
                  : "bg-[var(--surface-alt)] text-[var(--dim)]"
          }`}
        >
          {statusLabel}
        </span>
      </div>
      <details className="mt-1">
        <summary className="min-h-11 cursor-pointer text-sm font-semibold">ⓘ 生成方式</summary>
        <p className="text-sm leading-6 text-[var(--dim)]">依診斷弱項生成五階題目並經檢查才寫回；失敗保留模板題、不卡流程，已作答不覆蓋。</p>
      </details>
      {g.refused && (
        <p className="mt-1 rounded-lg bg-[var(--amber-bg)] p-2 text-sm leading-6 text-[var(--amber)]">
          診斷拒答：題目為通用深度，未針對弱項；補答診斷後未作答階可重新生成。
        </p>
      )}
      {g.misjudgmentHint && (
        <p className="mt-1 rounded-lg bg-[var(--amber-bg)] p-2 text-sm leading-6 text-[var(--amber)]">
          {g.misjudgmentHint}
        </p>
      )}
      {g.message && !inFlight && (
        <p className="mt-1 text-sm leading-6 text-[var(--dim)]">{g.message}</p>
      )}
      {!props.readOnly && (
        <button
          type="button"
          disabled={mutation.isPending || (inFlight && !stale) || !diagnosed}
          onClick={() => {
            setFeedback("已收到點擊，正在一次觸發五階題目生成…");
            mutation.mutate();
          }}
          className={`${primaryBtn} mt-2 w-full`}
        >
          {buttonLabel}
        </button>
      )}
      {!props.readOnly &&
        (g.status === "failed" || g.status === "partial") && (
          <button
            type="button"
            disabled={regenerateMutation.isPending || (inFlight && !stale)}
            onClick={() => regenerateMutation.mutate()}
            className={`${ghostBtn} mt-2 w-full`}
          >
            {regenerateMutation.isPending
              ? "觸發中…"
              : "重生成未通過階（未決策檔；已答題不變）"}
          </button>
        )}
      {feedback && (
        <p role="status" className="mt-2 text-sm leading-6">
          {feedback}
        </p>
      )}
    </section>
  );
}

function StageCard(props: {
  sessionId: string;
  stage: Stage;
  followups: Followup[];
  readOnly: boolean;
  generationStatus: string;
  highlighted?: boolean;
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const invalidate = useInvalidateResearch();
  const st = props.stage;
  // Checkpoint flow (2026-12-18 correction): the user only fills the
  // answer; Muse grades it (0/1/2, 2 must contain the mechanism) and
  // writes back score + comment. Unclarified answers get dynamic
  // follow-ups first (max 2 rounds); reteach appears only when the
  // follow-ups end half-understood, and only then is a targeted retest
  // generated from the answers + reteach (never pre-ordered at
  // diagnosis time) — a clarified stage never gets a retest.
  const [q, setQ] = useState(st.checkpointQ);
  const [qEdited, setQEdited] = useState(false);
  // Generated questions arrive by polling and update in place as plain
  // paragraphs: sync the collapsed edit field only when the user has
  // not edited the previous question, so typing is never overwritten
  // and the screen never jumps.
  const prevCheckpointQ = useRef(st.checkpointQ);
  useEffect(() => {
    if (st.checkpointQ !== prevCheckpointQ.current) {
      setQ((current) =>
        current === prevCheckpointQ.current ? st.checkpointQ : current,
      );
      prevCheckpointQ.current = st.checkpointQ;
    }
  }, [st.checkpointQ]);
  const [answer, setAnswer] = useState(st.checkpointAnswer);
  const [retestA, setRetestA] = useState(st.retestAnswer);
  const [feedback, setFeedback] = useState<{
    msg: string;
    error: boolean;
    kind: "checkpoint" | "retest" | "regen" | "retestgen";
  } | null>(null);
  const checkpointPending = st.checkpointGradingStatus === "pending";
  const retestPending = st.retestGradingStatus === "pending";
  // Submitted checkpoint/retest answers lock (user decision
  // 2026-12-21): pending or graded answers render only as the static
  // 回答／補考回答 paragraphs above, with no editable textarea and no
  // submit button. A failed grading dispatch resets the status to ""
  // server-side with the answer retained, so that state keeps the
  // form as the retry path.
  const checkpointLocked =
    checkpointPending ||
    st.checkpointGradingStatus === "graded" ||
    st.checkpointScore !== null;
  const retestLocked =
    retestPending ||
    st.retestGradingStatus === "graded" ||
    st.retestScore !== null;
  const submitMutation = useMutation({
    mutationFn: (kind: "checkpoint" | "retest") =>
      api.submitCheckpoint({
        sessionId: props.sessionId,
        stage: st.stage,
        kind,
        // Presented question is authoritative unless the user
        // deliberately edited it in the collapsed field.
        question:
          kind === "checkpoint" ? (qEdited ? q : st.checkpointQ) : st.retestQ,
        answer: kind === "checkpoint" ? answer : retestA,
      }),
    onSuccess: (r, kind) => {
      setFeedback({ msg: r.message, error: !r.ok, kind });
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e, kind) => {
      const msg = e instanceof Error ? e.message : "送出失敗，請再試一次。";
      setFeedback({ msg, error: true, kind });
      props.onNotice(msg, true);
    },
  });
  const stateMutation = useMutation({
    mutationFn: (state: string) =>
      api.setResearchStageState({
        sessionId: props.sessionId,
        stage: st.stage,
        state: state as
          | "not_started"
          | "in_progress"
          | "confirmed"
          | "half"
          | "unlearned"
          | "skipped",
      }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) =>
      props.onNotice(e instanceof Error ? e.message : "記錄失敗", true),
  });
  const regenMutation = useMutation({
    mutationFn: () =>
      api.generateStageQuestions({
        sessionId: props.sessionId,
        reason: "single_stage",
        stage: st.stage,
      }),
    onSuccess: (r) => {
      setFeedback({ msg: r.message, error: !r.ok, kind: "regen" });
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : "重新生成觸發失敗";
      setFeedback({ msg, error: true, kind: "regen" });
      props.onNotice(msg, true);
    },
  });
  const retestGenMutation = useMutation({
    mutationFn: () =>
      api.generateTargetedRetestQuestion({
        sessionId: props.sessionId,
        stage: st.stage,
      }),
    onSuccess: (r) => {
      setFeedback({ msg: r.message, error: !r.ok, kind: "retestgen" });
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg =
        e instanceof Error ? e.message : "針對性補考生成觸發失敗";
      setFeedback({ msg, error: true, kind: "retestgen" });
      props.onNotice(msg, true);
    },
  });
  const generationInFlight =
    props.generationStatus === "generating" ||
    props.generationStatus === "checking";
  const meta = STAGE_STATE_META[st.state] ?? STAGE_STATE_META.not_started;
  const submitting = submitMutation.isPending;
  const checkpointFu = followupSummary(
    props.followups.filter((f) => f.targetKey === `checkpoint:${st.stage}`),
  );
  const retestFu = followupSummary(
    props.followups.filter((f) => f.targetKey === `retest:${st.stage}`),
  );
  // 補考只在檢查點追問 2 輪仍未釐清（半懂＋補教）後才出現，題目在補教
  // 產生後依實際問題點即時生成（診斷後不預訂）。生成／挑錯中只顯示
  // 狀態、不露出舊備用題；生成失敗才顯示標示的備援題（原預訂題／
  // 模板題）。已釐清或追問未走完的階不顯示補考；已開始作答／評分／
  // 追問的補考是既有紀錄，照常顯示且不被重新生成覆寫。
  const retestStarted =
    st.retestAnswer.trim() !== "" ||
    st.retestScore !== null ||
    retestPending ||
    props.followups.some((f) => f.targetKey === `retest:${st.stage}`);
  const retestDue =
    checkpointFu.half || st.reteachNote !== "" || retestStarted;
  const retestGenerating =
    st.retestGenerationStatus === "generating" ||
    st.retestGenerationStatus === "checking";
  const retestGenerationStale =
    retestGenerating &&
    (!st.retestGenerationAt ||
      Date.now() - new Date(st.retestGenerationAt).getTime() > 5 * 60 * 1000);
  const showRetest = retestDue && st.retestQ !== "" && !retestGenerating;
  const showRetestGeneration =
    retestDue && (retestGenerating || (st.retestQ === "" && !retestStarted));
  const retestSourceLabel =
    st.retestQSource === "targeted"
      ? "針對問題點生成"
      : st.retestQSource === "reserve_fallback"
        ? "備援題（原預訂題）"
        : st.retestQSource === "template_fallback"
          ? "備援題（模板題）"
          : st.retestQSource === "previous_targeted_fallback"
            ? "備援題（前次針對性題）"
            : !retestStarted && st.retestQ !== ""
              ? "備援題（原預訂題）"
              : "";
  const batch = useFollowupBatch(
    props.sessionId,
    props.followups
      .filter(
        (f) =>
          (f.targetKey === `checkpoint:${st.stage}` ||
            f.targetKey === `retest:${st.stage}`) &&
          f.status === "pending_answer",
      )
      .sort((a, b) => a.targetKey.localeCompare(b.targetKey) || a.round - b.round),
    props.onNotice,
  );
  // One reteach, shown once (2026-12-21): the same note is stored on
  // both the exhausted follow-up row and this stage row (the stage copy
  // feeds targeted-retest generation), and both used to render —
  // 「補教說明」in the thread, then identical「補教」below it. The thread
  // copy is the one shown (chronological, still above the retest); the
  // stage copy renders only when no follow-up in this stage already
  // shows the same text (e.g. legacy records with no thread).
  const stageReteach = stripReteachLabel(st.reteachNote);
  const stageReteachAlreadyShown =
    stageReteach !== "" &&
    props.followups.some(
      (f) =>
        (f.targetKey === `checkpoint:${st.stage}` ||
          f.targetKey === `retest:${st.stage}`) &&
        stripReteachLabel(f.reteachNote) === stageReteach,
    );
  return (
    <section
      id={`research-stage-${st.stage}`}
      aria-label={`第 ${st.stage} 階 ${st.name}`}
      className={`mt-3 scroll-mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 transition-shadow duration-500 ${
        props.highlighted ? jumpHighlightCls : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">
          第 {st.stage} 階・{st.name}
        </h3>
        <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${meta?.cls ?? ""}`}>
          {meta?.label}
          {st.checkpointScore !== null && `・${st.checkpointScore} 分`}
          {checkpointPending && "・待評分"}
          {st.retestScore !== null && `・補考 ${st.retestScore} 分`}
          {retestPending && "・補考待評分"}
        </span>
        {st.completedAt && (
          <span className="text-sm text-[var(--dim)]">{fmtDate(st.completedAt)}</span>
        )}
      </div>
      <details className="mt-2 rounded-lg bg-[var(--surface-alt)] p-2">
        <summary className="min-h-11 cursor-pointer text-sm font-semibold">
          先讀背景（{st.references.length} 條）
        </summary>
        <div className="mt-1 space-y-2 text-sm leading-6">
          {st.references.length === 0 && (
            <p className="text-[var(--dim)]">
              本階尚無背景資料。先答本階問題，未釐清會追問補教。
            </p>
          )}
          {st.references.map((r) => {
            const expired =
              r.expiresAt !== null &&
              r.expiresAt < new Date().toISOString().slice(0, 10);
            return (
              <div key={r.entryId} className="break-words">
                <span
                  className={`mr-1 rounded px-1.5 py-0.5 text-xs font-semibold ${
                    r.entryClass === "fact"
                      ? "bg-[var(--teal-bg)] text-[var(--teal)]"
                      : "bg-[var(--amber-bg)] text-[var(--amber)]"
                  }`}
                >
                  {r.entryClass === "fact" ? "事實" : "判讀"}
                </span>
                <span className="font-semibold">
                  {SECTION_LABEL[r.section] ?? r.section}
                </span>
                ：{r.summary}
                <span className="block text-[var(--dim)]">
                  {SOURCE_LEVEL_LABEL[r.sourceLevel] ?? r.sourceLevel}
                  {r.sourceDate && <>・{r.sourceDate}</>}
                  {expired ? (
                    <span className="font-semibold text-[var(--down)]">
                      ・已過期（{r.expiresAt}），留意日期
                    </span>
                  ) : r.expiresAt ? (
                    <>・有效至 {r.expiresAt}</>
                  ) : null}
                  {r.correctedAt && <>・已更正（{fmtDate(r.correctedAt)}）</>}
                  {r.sourceUrls.map((u) => (
                    <a
                      key={u}
                      href={u}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-2 font-semibold text-[var(--teal)] underline"
                    >
                      來源
                    </a>
                  ))}
                </span>
              </div>
            );
          })}
        </div>
      </details>
      {(st.checkpointQ || st.checkpointAnswer || checkpointLocked) && (
        <div className="mt-2 space-y-2 text-sm leading-6">
          {st.checkpointQ && (
            <div>
              <p className="font-semibold">本階問題</p>
              <p className={questionCls}>{st.checkpointQ}</p>
            </div>
          )}
          {(st.checkpointAnswer || checkpointLocked) && (
            <p className="whitespace-pre-wrap break-words leading-7">
              <strong>回答：</strong>
              {st.checkpointAnswer || "（未答）"}
              {st.checkpointScore !== null && <>（{st.checkpointScore} 分）</>}
              {checkpointPending && <>（待 Muse 評分）</>}
            </p>
          )}
          {st.checkpointReason && (
            <p className="whitespace-pre-wrap break-words leading-7 text-[var(--dim)]">
              評語：{st.checkpointReason}
            </p>
          )}
          <FollowupThread
            followups={props.followups}
            targetKey={`checkpoint:${st.stage}`}
            label={`第 ${st.stage} 階問題`}
            readOnly={props.readOnly}
            drafts={batch.drafts}
            onDraftChange={batch.onDraftChange}
            draftDisabled={batch.isPending}
          />
          {stageReteach && !stageReteachAlreadyShown && (
            <p className="whitespace-pre-wrap break-words leading-7">
              <strong>補教：</strong>
              {stageReteach}
            </p>
          )}
          {showRetestGeneration && (
            <div className="space-y-2">
              <p className="font-semibold">補考（針對問題點生成）</p>
              <p role="status" className="leading-7 text-[var(--dim)]">
                {retestGenerating
                  ? st.retestGenerationMessage ||
                    "補教已產生，正在依你的回答、追問歷程與補教內容生成針對性補考題…"
                  : "補教已產生，補考題將依你的回答、追問歷程與補教內容針對問題點生成。"}
                {retestGenerationStale &&
                  " 生成逾時，可重新生成；失敗會改用標示的備援題。"}
              </p>
              {!props.readOnly &&
                (retestGenerationStale || !retestGenerating) && (
                  <button
                    type="button"
                    disabled={retestGenMutation.isPending}
                    onClick={() => {
                      setFeedback({
                        msg: "已收到點擊，正在生成針對性補考題…",
                        error: false,
                        kind: "retestgen",
                      });
                      retestGenMutation.mutate();
                    }}
                    aria-label={`生成第 ${st.stage} 階針對性補考題`}
                    className={`${ghostBtn} w-full`}
                  >
                    {retestGenMutation.isPending
                      ? "觸發中…"
                      : "生成針對性補考題"}
                  </button>
                )}
              {feedback?.kind === "retestgen" && (
                <p
                  role={feedback.error ? "alert" : "status"}
                  className={`rounded-lg p-2 text-sm leading-6 ${
                    feedback.error
                      ? "bg-[var(--down-bg)] text-[var(--down)]"
                      : "bg-[var(--teal-bg)] text-[var(--teal)]"
                  }`}
                >
                  {feedback.msg}
                </p>
              )}
            </div>
          )}
          {showRetest && (
            <>
              <div>
                <p className="flex flex-wrap items-center gap-2 font-semibold">
                  補考（換情境、考同一機制）
                  {retestSourceLabel && (
                    <span
                      className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
                        st.retestQSource === "targeted"
                          ? "bg-[var(--teal-bg)] text-[var(--teal)]"
                          : "bg-[var(--amber-bg)] text-[var(--amber)]"
                      }`}
                    >
                      {retestSourceLabel}
                    </span>
                  )}
                </p>
                <p className={questionCls}>{st.retestQ}</p>
                {st.retestGenerationMessage &&
                  (st.retestQSource === "targeted" ||
                    st.retestGenerationStatus === "fallback") && (
                    <p className="mt-1 leading-7 text-[var(--dim)]">
                      {st.retestGenerationMessage}
                    </p>
                  )}
              </div>
              {!props.readOnly &&
                !retestStarted &&
                st.retestGenerationStatus === "fallback" && (
                  <button
                    type="button"
                    disabled={retestGenMutation.isPending}
                    onClick={() => {
                      setFeedback({
                        msg: "已收到點擊，正在重新生成針對性補考題…",
                        error: false,
                        kind: "retestgen",
                      });
                      retestGenMutation.mutate();
                    }}
                    aria-label={`重新生成第 ${st.stage} 階針對性補考題`}
                    className={`${ghostBtn} w-full`}
                  >
                    {retestGenMutation.isPending
                      ? "觸發中…"
                      : "重新生成針對性補考題"}
                  </button>
                )}
              {feedback?.kind === "retestgen" && (
                <p
                  role={feedback.error ? "alert" : "status"}
                  className={`rounded-lg p-2 text-sm leading-6 ${
                    feedback.error
                      ? "bg-[var(--down-bg)] text-[var(--down)]"
                      : "bg-[var(--teal-bg)] text-[var(--teal)]"
                  }`}
                >
                  {feedback.msg}
                </p>
              )}
              {!props.readOnly && !retestLocked && (
                <>
                  <textarea
                    {...FIELDS.submitCheckpoint.answer}
                    aria-label={`第 ${st.stage} 階補考回答`}
                    placeholder="補考回答（讀完補教後短答；送出後鎖定）"
                    value={retestA}
                    disabled={submitting}
                    onChange={(e) => setRetestA(e.target.value)}
                    rows={2}
                    className={textareaCls}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => {
                        setFeedback(null);
                        submitMutation.mutate("retest");
                      }}
                      className={`${primaryBtn} flex-1`}
                    >
                      {submitting ? "送出中…" : "送出補考評分"}
                    </button>
                    <span role="status" className="text-sm font-semibold">
                      {retestFu.pendingGrading > 0
                        ? "評分中…"
                        : retestFu.pendingAnswer > 0
                          ? "有追問待答"
                          : "補考尚未送出"}
                    </span>
                  </div>
                </>
              )}
              {!props.readOnly && feedback?.kind === "retest" && (
                <p
                  role={feedback.error ? "alert" : "status"}
                  className={`rounded-lg p-2 text-sm leading-6 ${
                    feedback.error
                      ? "bg-[var(--down-bg)] text-[var(--down)]"
                      : "bg-[var(--teal-bg)] text-[var(--teal)]"
                  }`}
                >
                  {feedback.msg}
                </p>
              )}
              {(st.retestAnswer || retestLocked) && (
                <p className="whitespace-pre-wrap break-words leading-7">
                  <strong>補考回答：</strong>
                  {st.retestAnswer || "（未答）"}
                  {st.retestScore !== null && <>（{st.retestScore} 分）</>}
                  {retestPending && <>（待 Muse 評分）</>}
                </p>
              )}
              {st.retestReason && (
                <p className="whitespace-pre-wrap break-words leading-7 text-[var(--dim)]">
                  補考評語：{st.retestReason}
                </p>
              )}
              <FollowupThread
                followups={props.followups}
                targetKey={`retest:${st.stage}`}
                label={`第 ${st.stage} 階補考`}
                readOnly={props.readOnly}
                drafts={batch.drafts}
                onDraftChange={batch.onDraftChange}
                draftDisabled={batch.isPending}
              />
            </>
          )}
        </div>
      )}
      {!props.readOnly && <FollowupBatchPanel batch={batch} />}
      {!props.readOnly && (
        <div className="mt-2 space-y-2">
          {!checkpointLocked && (
            <>
              <p className="text-sm leading-6 text-[var(--dim)]">
                短答即可，送出後由 Muse 評分，答案鎖定。
              </p>
              <InfoDetails label="評分方式">
                <p>
                  0/1/2 分；2 分須全部子問都給出機制，缺任一子問最高 1
                  分（第 4 階另須護城河機制、黏著證據、翻轉條件與特異名詞四段齊全）。未釐清會追問（最多
                  2 輪，仍未釐清才給補教、標記半懂，並針對問題點生成補考題）；已釐清的階不補考。
                </p>
              </InfoDetails>
              <details>
                <summary className="min-h-11 cursor-pointer text-sm font-semibold text-[var(--dim)]">
                  {st.checkpointQ
                    ? "修改題目（一般不需改）"
                    : "填寫題目"}
                </summary>
                <textarea
                  {...FIELDS.submitCheckpoint.question}
                  aria-label={`第 ${st.stage} 階題目`}
                  placeholder="題目（已預置，可改）"
                  value={q}
                  disabled={submitting}
                  onChange={(e) => {
                    setQ(e.target.value);
                    setQEdited(true);
                  }}
                  rows={3}
                  className={textareaCls}
                />
              </details>
              <textarea
                {...FIELDS.submitCheckpoint.answer}
                aria-label={`第 ${st.stage} 階回答`}
                placeholder="你的短答（關鍵詞可）"
                value={answer}
                disabled={submitting}
                onChange={(e) => setAnswer(e.target.value)}
                rows={2}
                className={textareaCls}
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setFeedback(null);
                    submitMutation.mutate("checkpoint");
                  }}
                  className={`${primaryBtn} flex-1`}
                >
                  {submitting ? "送出中…" : "送出評分"}
                </button>
                <span role="status" className="text-sm font-semibold">
                  {submitting
                    ? "送出中…"
                    : checkpointFu.pendingGrading > 0
                      ? "評分中…"
                      : checkpointFu.pendingAnswer > 0
                        ? "有追問待答"
                        : "尚未送出評分"}
                </span>
              </div>
            </>
          )}
          {feedback &&
            feedback.kind !== "retest" &&
            feedback.kind !== "retestgen" && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={`rounded-lg p-2 text-sm leading-6 ${
                feedback.error
                  ? "bg-[var(--down-bg)] text-[var(--down)]"
                  : "bg-[var(--teal-bg)] text-[var(--teal)]"
              }`}
            >
              {feedback.msg}
            </p>
          )}
          <details>
            <summary className="min-h-11 cursor-pointer text-sm font-semibold text-[var(--dim)]">
              更多
            </summary>
            <div className="mt-1 space-y-2">
          <button
            type="button"
            disabled={regenMutation.isPending || generationInFlight}
            onClick={() => {
              setFeedback({
                msg: `已收到點擊，正在重新生成第 ${st.stage} 階題目…`,
                error: false,
                kind: "regen",
              });
              regenMutation.mutate();
            }}
            aria-label={`重新生成第 ${st.stage} 階題目`}
            className={`${ghostBtn} w-full`}
          >
            {regenMutation.isPending
              ? "觸發中…"
              : generationInFlight
                ? "題目生成／檢查中…"
                : `重新生成第 ${st.stage} 階題目`}
          </button>
          <label className="block text-sm">
            本階狀態（評分會自動更新）
            <select
              aria-label={`第 ${st.stage} 階狀態`}
              value={st.state}
              disabled={stateMutation.isPending}
              onChange={(e) => stateMutation.mutate(e.target.value)}
              className="mt-1 min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
            >
              <option value="not_started">未開始</option>
              <option value="in_progress">進行中</option>
              <option value="confirmed">已確認</option>
              <option value="half">半懂</option>
              <option value="unlearned">未懂待回頭</option>
              <option value="skipped">跳過未驗證</option>
            </select>
          </label>
            </div>
          </details>
        </div>
      )}
    </section>
  );
}

// 複檢一期 (2026-12-23）: independent of the conclusion
// card. No delivered question = no section at all (clean screen).
// Delivered (tier-1 event / delayed due) = question + answer box +
// submit button; 14-day expiry, no deduction. After grading, the
// impact note appears （先答後顯示判讀） and guides decision update.
type Recheck = Workspace["rechecks"][number];

function RecheckItem(props: {
  item: Recheck;
  code: string;
  onNotice: (msg: string, isError?: boolean) => void;
  onGuideDecision: () => void;
}) {
  const invalidate = useInvalidateResearch();
  const item = props.item;
  const [answer, setAnswer] = useState("");
  const [feedback, setFeedback] = useState<{ msg: string; error: boolean } | null>(
    null,
  );
  const mutation = useMutation({
    mutationFn: () =>
      api.submitRecheckAnswer({ recheckId: item.id, answer }),
    onSuccess: (r) => {
      setFeedback({ msg: r.message, error: !r.ok });
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg =
        e instanceof Error ? e.message : "送出答案失敗，請再試一次。";
      setFeedback({ msg, error: true });
      props.onNotice(msg, true);
    },
  });
  const expiryDays = daysUntil(item.expiresAt);
  return (
    <div className="mt-2 text-sm leading-6">
      <p className="flex flex-wrap items-center gap-2">
        <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
          {item.kind === "event" ? "一級事件複檢" : "到期複檢"}
        </span>
        {item.eventTitle && <strong>{item.eventTitle}</strong>}
        {item.eventDate && (
          <span className="text-[var(--dim)]">{item.eventDate}</span>
        )}
        {item.status === "pending_answer" && item.expiresAt && (
          <span className="text-[var(--dim)]">
            到期 {fmtDate(item.expiresAt)}
            {expiryDays !== null && expiryDays >= 0
              ? `（剩 ${expiryDays} 天，逾期不扣分）`
              : "（逾期不扣分）"}
          </span>
        )}
        {item.status === "graded" && item.score !== null && (
          <span className="rounded bg-[var(--teal-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--teal)]">
            {item.score}/2 分
          </span>
        )}
      </p>
      {item.eventSummary && item.status !== "graded" && (
        <p className="mt-1 whitespace-pre-wrap break-words leading-7 text-[var(--dim)]">
          {item.eventSummary}
          {item.sourceUrl && (
            <>
              {" "}
              <a
                href={item.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-[var(--teal)] underline"
              >
                事件來源
              </a>
            </>
          )}
        </p>
      )}
      <p className={`mt-1 font-semibold ${questionCls}`}>{item.question}</p>
      {item.status === "pending_answer" && (
        <div className="mt-2 space-y-2">
          <textarea
            {...FIELDS.submitRecheckAnswer.answer}
            aria-label={`${props.code} 複檢答案`}
            placeholder="用自己的話短答（不懂可留空，視為未答 0 分）"
            value={answer}
            disabled={mutation.isPending}
            onChange={(e) => setAnswer(e.target.value)}
            rows={3}
            className={textareaCls}
          />
          <button
            type="button"
            disabled={mutation.isPending}
            aria-label={`送出 ${props.code} 複檢答案`}
            onClick={() => {
              setFeedback(null);
              mutation.mutate();
            }}
            className={`${primaryBtn} w-full`}
          >
            {mutation.isPending ? "送出中…" : "送出答案"}
          </button>
        </div>
      )}
      {item.status === "pending_grading" && (
        <div className="mt-2 space-y-2">
          <p className="whitespace-pre-wrap break-words leading-7">
            {item.answer || "（未答）"}
          </p>
          <p
            role="status"
            className="rounded-lg bg-[var(--amber-bg)] p-2 text-sm leading-6 text-[var(--amber)]"
          >
            答案已送出，待 Muse 評分；完成後顯示影響判讀。
          </p>
        </div>
      )}
      {item.status === "graded" && (
        <div className="mt-2 space-y-2">
          <p className="whitespace-pre-wrap break-words leading-7">
            {item.answer || "（未答）"}
          </p>
          {item.comment && (
            <p className="whitespace-pre-wrap break-words leading-7 text-[var(--dim)]">
              評語：{item.comment}
            </p>
          )}
          {item.impactNote && (
            <div className="rounded-lg border border-[var(--teal)] bg-[var(--teal-bg)] p-2">
              <p className="font-semibold">事件影響判讀</p>
              <p className="mt-1 whitespace-pre-wrap break-words leading-7">
                {item.impactNote}
              </p>
            </div>
          )}
          <p className="leading-7">
            依判讀確認原決策是否仍成立；要改決策或更新總結卡，請到決策區調整（新版總結卡產生、舊版留時間軸）。
          </p>
          <button
            type="button"
            aria-label={`前往 ${props.code} 決策區更新決策`}
            onClick={props.onGuideDecision}
            className={`${primaryBtn} w-full`}
          >
            前往決策區更新決策
          </button>
        </div>
      )}
      {feedback && (
        <p
          role={feedback.error ? "alert" : "status"}
          className={`mt-2 rounded-lg p-2 text-sm leading-6 ${
            feedback.error
              ? "bg-[var(--down-bg)] text-[var(--down)]"
              : "bg-[var(--teal-bg)] text-[var(--teal)]"
          }`}
        >
          {feedback.msg}
        </p>
      )}
    </div>
  );
}

function RecheckSection(props: {
  rechecks: Recheck[];
  code: string;
  highlighted?: boolean;
  onNotice: (msg: string, isError?: boolean) => void;
  onGuideDecision: () => void;
}) {
  if (props.rechecks.length === 0) return null;
  const pending = props.rechecks.filter(
    (r) => r.status === "pending_answer",
  ).length;
  return (
    <section
      id="research-recheck"
      aria-label="複檢"
      className={`mt-3 scroll-mt-44 rounded-xl border-2 border-[var(--amber)] bg-[var(--surface)] p-3 transition-shadow duration-500 ${
        props.highlighted ? jumpHighlightCls : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">複檢</h3>
        {pending > 0 && (
          <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            {pending} 題待答
          </span>
        )}
      </div>
      {props.rechecks.map((item, i) => (
        <div
          key={item.id}
          className={i > 0 ? "border-t border-[var(--border)]" : ""}
        >
          <RecheckItem
            item={item}
            code={props.code}
            onNotice={props.onNotice}
            onGuideDecision={props.onGuideDecision}
          />
        </div>
      ))}
    </section>
  );
}

function ConclusionCard(props: {
  session: Session;
  conclusion: Workspace["conclusion"];
  followups: Followup[];
  correctedBasisCount: number;
  readOnly: boolean;
  highlighted?: boolean;
  open?: boolean;
  onToggleOpen?: () => void;
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const open = props.open ?? true;
  const invalidate = useInvalidateResearch();
  const c = props.conclusion;
  const [q1, setQ1] = useState(c?.q1Text ?? "");
  const [q2, setQ2] = useState(c?.q2Text ?? "");
  const [q3, setQ3] = useState(c?.q3Text ?? "");
  const [feedback, setFeedback] = useState<{ msg: string; error: boolean } | null>(
    null,
  );
  const conclusionPending = c?.gradingStatus === "pending";
  const fu = followupSummary(
    props.followups.filter((f) => f.scope === "conclusion"),
  );
  // 一次送出全部 is the only follow-up submit path (2026-12-18 user
  // decision): no per-question 送出追問回答 button. Blank = 未答（不懂）:
  // no confirmation, sent directly, scored 0 server-side.
  const pendingFollowups = props.followups
    .filter((f) => f.scope === "conclusion" && f.status === "pending_answer")
    .sort(
      (a, b) => a.targetKey.localeCompare(b.targetKey) || a.round - b.round,
    );
  const batch = useFollowupBatch(props.session.id, pendingFollowups, props.onNotice);
  const [counter, setCounter] = useState(c?.strongestCounter ?? "");
  const [nextV, setNextV] = useState(c?.nextVerification ?? "");
  const [retestDue, setRetestDue] = useState(c?.delayedRetestDue ?? "");
  const mutation = useMutation({
    mutationFn: () =>
      api.submitResearchConclusion({
        sessionId: props.session.id,
        q1Text: q1,
        q2Text: q2,
        q3Text: q3,
        strongestCounter: counter,
        nextVerification: nextV,
        delayedRetestDue: retestDue || null,
      }),
    onSuccess: (r) => {
      setFeedback({ msg: r.message, error: !r.ok });
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => {
      const msg = e instanceof Error ? e.message : "送出三問失敗，請再試一次。";
      setFeedback({ msg, error: true });
      props.onNotice(msg, true);
    },
  });
  const total =
    c && c.q1Score !== null && c.q2Score !== null && c.q3Score !== null
      ? c.q1Score + c.q2Score + c.q3Score
      : null;
  // Submitted three-question answers lock (user decision 2026-12-21):
  // pending or graded, the static Q1–Q3 paragraphs above are the whole
  // presentation — no editable form, no submit button (the strongest
  // counter / next verification / retest date submitted with them lock
  // too, so they are filled in before sending). A failed grading
  // dispatch resets gradingStatus to "" with scores still null; that
  // state keeps the form as the retry path.
  const conclusionLocked =
    conclusionPending || c?.gradingStatus === "graded" || total !== null;
  const validDays = daysUntil(props.session.conclusionValidUntil);
  const questions: {
    label: string;
    text: string;
    score: number | null;
    comment: string;
  }[] = c
    ? [
        {
          label: "產品競爭力是什麼？",
          text: c.q1Text,
          score: c.q1Score,
          comment: c.q1Comment,
        },
        {
          label: "護城河在哪、什麼能攻破？",
          text: c.q2Text,
          score: c.q2Score,
          comment: c.q2Comment,
        },
        {
          label: "產業態勢順風還是逆風？",
          text: c.q3Text,
          score: c.q3Score,
          comment: c.q3Comment,
        },
      ]
    : [];
  // 評斷區弱項補充說明： shown once the follow-up rounds have ended
  // (clarified or 2-round half). The stored weaknessSummary comes from
  // the grading write-back; weakLines is the fallback for records that
  // ended before it existed, composed from the thread records.
  const conclusionFollowups = props.followups.filter(
    (f) => f.scope === "conclusion",
  );
  const threadsEnded =
    !!c &&
    !conclusionPending &&
    fu.pendingAnswer === 0 &&
    fu.pendingGrading === 0 &&
    (conclusionFollowups.length > 0 || total !== null);
  const weakLines: string[] = [];
  if (threadsEnded && c && !c.weaknessSummary) {
    questions.forEach((item, i) => {
      const thread = conclusionFollowups
        .filter((f) => f.targetKey === `conclusion:${i}`)
        .sort((a, b) => a.round - b.round);
      const last = thread[thread.length - 1];
      const unanswered = thread.some(
        (f) => f.answer === "（未答・不懂）" || f.answer === "（未答）",
      );
      const half = thread.some((f) => f.halfMarked);
      const weak =
        half || unanswered || (item.score !== null && item.score < 2);
      if (!weak) return;
      const tags = [
        item.score !== null ? `${item.score} 分` : "",
        half ? "半懂" : "",
        unanswered ? "未答（不懂）" : "",
      ]
        .filter(Boolean)
        .join("・");
      const concept = last?.confusion || thread[0]?.confusion || "";
      const mechanism = stripReteachLabel(last?.reteachNote || "");
      const missing = last?.comment || item.comment || "";
      weakLines.push(
        `Q${i + 1} ${item.label}（${tags}）：` +
          (concept ? `弱項概念——${concept}` : "") +
          (mechanism ? `正確機制——${mechanism}` : "") +
          (missing ? `還缺——${missing}` : ""),
      );
    });
  }
  return (
    <section
      id="research-conclusion"
      aria-label="結論卡"
      className={`mt-3 scroll-mt-4 rounded-xl border-2 border-[var(--teal)] bg-[var(--surface)] p-3 transition-shadow duration-500 ${
        props.highlighted ? jumpHighlightCls : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">結論三問</h3>
        {total !== null && (
          <span className="rounded bg-[var(--teal-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--teal)]">
            三問 {total}/6
          </span>
        )}
        {conclusionPending && (
          <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            評分中…
          </span>
        )}
        {fu.pendingAnswer > 0 && (
          <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            有追問待答（{fu.pendingAnswer} 問）
          </span>
        )}
        {conclusionLocked && !props.readOnly && (
          <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-xs font-semibold text-[var(--dim)]">
            已送出
          </span>
        )}
        {props.session.conclusionValidUntil && (
          <span
            className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
              validDays !== null && validDays < 0
                ? "bg-[var(--down-bg)] text-[var(--down)]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
          >
            結論有效至 {props.session.conclusionValidUntil}
            {validDays !== null && validDays < 0 && "・已過期，態勢可能已變"}
          </span>
        )}
        <CollapseToggle label="結論三問" open={open} onToggle={props.onToggleOpen} />
      </div>
      <div hidden={!open}>
      {props.correctedBasisCount > 0 && (
        <p className="mt-2 rounded-lg bg-[var(--down-bg)] p-2 text-sm leading-6 text-[var(--down)]">
          有 {props.correctedBasisCount} 條背景資料已更正，建議重審結論。
        </p>
      )}
      {c ? (
        <div className="mt-2 space-y-3">
          {questions.map((item, i) => (
            <div
              key={i}
              className={`text-sm leading-6 ${
                i > 0 ? "border-t border-[var(--border)] pt-3" : "pt-1"
              }`}
            >
              <p className={`font-semibold ${questionCls}`}>
                Q{i + 1} {item.label}
                {item.score !== null && <>・{item.score} 分</>}
              </p>
              <p className="mt-1 whitespace-pre-wrap break-words leading-7">
                {item.text || "（未答）"}
              </p>
              {item.comment && (
                <p className="mt-1 whitespace-pre-wrap break-words leading-7 text-[var(--dim)]">
                  評語：{item.comment}
                </p>
              )}
              <FollowupThread
                followups={props.followups}
                targetKey={`conclusion:${i}`}
                label={`三問 Q${i + 1}`}
                readOnly={props.readOnly}
                drafts={batch.drafts}
                onDraftChange={batch.onDraftChange}
                draftDisabled={batch.isPending}
              />
            </div>
          ))}
          {!props.readOnly && <FollowupBatchPanel batch={batch} />}
          {threadsEnded && (
            <div className="rounded-lg border border-[var(--teal)] bg-[var(--teal-bg)] p-2 text-sm leading-6">
              <p className="font-semibold">評斷：弱項補充說明</p>
              {c.weaknessSummary ? (
                c.weaknessSummary
                  .split("\n")
                  .filter(Boolean)
                  .map((line, i) => (
                    <p key={i} className="mt-1">
                      {line}
                    </p>
                  ))
              ) : weakLines.length > 0 ? (
                <>
                  {weakLines.map((line, i) => (
                    <p key={i} className="mt-1">
                      {line}
                    </p>
                  ))}
                  <p className="mt-1">
                    關聯：三問共用同一條因果鏈——產品競爭力（Q1）決定護城河能守多久（Q2），產業態勢（Q3）決定這條鏈是被放大還是被侵蝕；弱項題的機制補上後，要能把三問串成一句完整的因果敘述，才算真的釐清。
                  </p>
                </>
              ) : (
                <p className="mt-1">
                  三問追問已結束：無低分、半懂或未答弱項，概念已釐清。
                </p>
              )}
            </div>
          )}
          {c.strongestCounter && (
            <p className="text-sm leading-6">
              <strong>最強反方：</strong>
              {c.strongestCounter}
            </p>
          )}
          {c.nextVerification && (
            <p className="text-sm leading-6">
              <strong>下一驗證點：</strong>
              {c.nextVerification}
            </p>
          )}
        </div>
      ) : (
        <>
          <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
            第 5 階完成後，用自己的話回答三問。
          </p>
          <InfoDetails label="作答方式">
            <p>送出後由 Muse 評分；未釐清會追問，只釐清概念、不引導結論方向。</p>
          </InfoDetails>
        </>
      )}
      {!props.readOnly && !conclusionLocked && (
        <details className="mt-2">
          <summary className="min-h-11 cursor-pointer text-sm font-semibold text-[var(--teal)]">
            {c ? "重新送出三問評分（評分未完成）" : "填寫三問結論"}
          </summary>
          <div className="mt-2 space-y-2">
            {(
              [
                ["Q1 產品競爭力", q1, setQ1],
                ["Q2 護城河與攻破方式", q2, setQ2],
                ["Q3 產業態勢順逆風", q3, setQ3],
              ] as const
            ).map(([label, value, setValue]) => (
              <textarea
                key={label}
                aria-label={label}
                placeholder={`${label}（自己的話，短答可）`}
                value={value}
                disabled={mutation.isPending}
                onChange={(e) => setValue(e.target.value)}
                rows={2}
                className={textareaCls}
              />
            ))}
            <textarea
              {...FIELDS.submitResearchConclusion.strongestCounter}
              aria-label="最強反方"
              placeholder="最強反方（與結論相反的最有力證據）"
              value={counter}
              onChange={(e) => setCounter(e.target.value)}
              rows={2}
              className={textareaCls}
            />
            <input
              {...FIELDS.submitResearchConclusion.nextVerification}
              aria-label="下一驗證點"
              placeholder="下一驗證點"
              value={nextV}
              onChange={(e) => setNextV(e.target.value)}
              className={inputCls}
            />
            <label className="block text-sm">
              延遲複測日期（完成後 3–7 天）
              <input
                type="date"
                aria-label="延遲複測日期"
                value={retestDue}
                onChange={(e) => setRetestDue(e.target.value)}
                className={`${inputCls} mt-1`}
              />
            </label>
            <p className="text-sm leading-6 text-[var(--dim)]">
              不懂可留空；送出後即鎖定，請一併填好再送。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={mutation.isPending}
                onClick={() => {
                  setFeedback(null);
                  mutation.mutate();
                }}
                className={`${primaryBtn} flex-1`}
              >
                {mutation.isPending ? "送出中…" : "送出三問評分"}
              </button>
              <span role="status" className="text-sm font-semibold">
                {mutation.isPending
                  ? "送出中…"
                  : fu.pendingGrading > 0
                    ? "評分中…"
                    : fu.pendingAnswer > 0
                      ? `有追問待答（${fu.pendingAnswer} 問）`
                      : "尚未送出評分"}
              </span>
            </div>
          </div>
        </details>
      )}
      {!props.readOnly && feedback && (
        <p
          role={feedback.error ? "alert" : "status"}
          className={`mt-2 rounded-lg p-2 text-sm leading-6 ${
            feedback.error
              ? "bg-[var(--down-bg)] text-[var(--down)]"
              : "bg-[var(--teal-bg)] text-[var(--teal)]"
          }`}
        >
          {feedback.msg}
        </p>
      )}
      </div>
    </section>
  );
}

// 調研總結卡：決策送出後生成，改決策產生新版、舊版留時間軸可回看。
// 不顯示任何群體分布。驗證日期到期標「待回訪」（只介面內提示、不新增
// 排程，未回訪不扣完整度）。
function SummaryCard(props: {
  sessionId: string;
  summaries: DecisionSummary[];
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const invalidate = useInvalidateResearch();
  const latest = props.summaries[props.summaries.length - 1];
  const [note, setNote] = useState(latest?.note ?? "");
  const [revisitResult, setRevisitResult] = useState("");
  const [revisitChanged, setRevisitChanged] = useState("");
  const noteMutation = useMutation({
    mutationFn: () =>
      api.updateDecisionSummaryNote({
        summaryId: latest?.id ?? "",
        note: note.trim(),
      }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) =>
      props.onNotice(e instanceof Error ? e.message : "筆記保存失敗", true),
  });
  const revisitMutation = useMutation({
    mutationFn: () =>
      api.submitDecisionRevisit({
        summaryId: latest?.id ?? "",
        result: revisitResult as "符合預期" | "不符合" | "尚無法判定",
        decisionChanged: revisitChanged === "yes",
      }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) =>
      props.onNotice(e instanceof Error ? e.message : "回訪記錄失敗", true),
  });
  if (!latest) return null;
  const line = (x: DecisionSummary) =>
    `v${x.version}・${DECISION_LABEL[x.decision] ?? x.decision}` +
    `${x.reasonPrimary ? `・主因 ${x.reasonPrimary}` : ""}` +
    `${x.confidence ? `・對此決策的信心 ${CONFIDENCE_LABEL[x.confidence] ?? x.confidence}` : ""}` +
    `${x.verificationPointType ? `・驗證點 ${x.verificationPointType}` : ""}` +
    `${x.verificationDate ? `（${x.verificationDate}）` : ""}` +
    `・學習進度 ${x.completenessScore}%` +
    `${x.halfStages.length > 0 ? `・半懂第 ${x.halfStages.join("、")} 階` : ""}` +
    `・${fmtDate(x.createdAt)}`;
  return (
    <div
      aria-label="調研總結卡"
      className="mt-3 rounded-lg bg-[var(--surface-alt)] p-2"
    >
      <p className="text-sm font-bold">
        調研總結卡
        {latest.revisitDue && (
          <span className="ml-2 rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            待回訪
          </span>
        )}
      </p>
      <p className="mt-1 text-sm leading-6">{line(latest)}</p>
      {latest.verificationLabel && (
        <p className="text-sm leading-6 text-[var(--dim)]">
          驗證點：{latest.verificationLabel}
        </p>
      )}
      {latest.revisitResult && (
        <p className="text-sm leading-6">
          回訪結果：{latest.revisitResult}
          {latest.revisitDecisionChanged !== null &&
            `・${latest.revisitDecisionChanged ? "將改決策" : "決策維持"}`}
          {latest.revisitAt && `（${fmtDate(latest.revisitAt)}）`}
        </p>
      )}
      {latest.revisitDue && (
        <div className="mt-2 space-y-2">
          <p className="text-sm leading-6">
            驗證日期已到，請記錄結果。
          </p>
          <div className="grid grid-cols-3 gap-2" role="group" aria-label="驗證結果">
            {(["符合預期", "不符合", "尚無法判定"] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={revisitResult === v}
                aria-label={`驗證結果 ${v}`}
                onClick={() => setRevisitResult(v)}
                className={`min-h-11 rounded-lg border px-2 text-sm font-semibold ${
                  revisitResult === v
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
                }`}
              >
                {v}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2" role="group" aria-label="是否改決策">
            {(
              [
                ["no", "不改決策"],
                ["yes", "改決策"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={revisitChanged === v}
                aria-label={label}
                onClick={() => setRevisitChanged(v)}
                className={`min-h-11 rounded-lg border px-2 text-sm font-semibold ${
                  revisitChanged === v
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={!revisitResult || !revisitChanged || revisitMutation.isPending}
            onClick={() => revisitMutation.mutate()}
            className={`${primaryBtn} w-full`}
          >
            送出回訪
          </button>
        </div>
      )}
      <textarea
        {...FIELDS.updateDecisionSummaryNote.note}
        aria-label="總結卡筆記"
        placeholder="自由筆記（選填）"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={2}
        className={`${textareaCls} mt-2`}
      />
      <button
        type="button"
        disabled={noteMutation.isPending || note.trim() === latest.note}
        onClick={() => noteMutation.mutate()}
        className={`${ghostBtn} mt-2 w-full`}
      >
        保存筆記
      </button>
      {props.summaries.length > 1 && (
        <details
          className="mt-2"
          onToggle={(e) => {
            if ((e.target as HTMLDetailsElement).open) {
              void api
                .logDecisionSummaryView({ sessionId: props.sessionId })
                .catch(() => undefined);
            }
          }}
        >
          <summary className="min-h-11 cursor-pointer text-sm font-semibold">
            總結卡時間軸（{props.summaries.length} 版）
          </summary>
          <div className="space-y-1 text-sm leading-6">
            {[...props.summaries].reverse().map((x) => (
              <p key={x.id}>
                {line(x)}
                {x.note && <span className="block text-[var(--dim)]">筆記：{x.note}</span>}
                {x.revisitResult && (
                  <span className="block text-[var(--dim)]">
                    回訪：{x.revisitResult}
                  </span>
                )}
              </p>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

// 市場看法差異觀點題（第四、五階檢查點後各一，可選）：先答判斷、後顯示
// 座標來源與日期；兩者皆非／其他避免假二分；可跳過、不扣分、不影響
// 學習進度。過期座標標過期、不呈現為現行。
function DivergenceCard(props: {
  sessionId: string;
  item: DivergenceItem;
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const invalidate = useInvalidateResearch();
  const item = props.item;
  const [otherText, setOtherText] = useState(item.otherText);
  const answerMutation = useMutation({
    mutationFn: (choice: "a" | "b" | "neither" | "other" | "skipped") =>
      api.answerDivergence({
        sessionId: props.sessionId,
        axisId: item.axisId,
        choice,
        otherText: choice === "other" ? otherText.trim() : "",
      }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) =>
      props.onNotice(e instanceof Error ? e.message : "作答失敗", true),
  });
  const options = [
    ["a", item.optionA],
    ["b", item.optionB],
    ["neither", "兩者皆非"],
    ["other", "其他"],
  ] as const;
  return (
    <section
      aria-label={`第 ${item.stage} 階市場看法差異`}
      className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <h3 className="text-base font-bold">
        市場看法差異（第 {item.stage} 階・可選觀點題）
        {item.expired && (
          <span className="ml-2 rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
            已過期
          </span>
        )}
      </h3>
      <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
        先選你的判斷，作答後才顯示來源與日期；可跳過，不扣分。
      </p>
      <p className={`${questionCls} mt-2`}>{item.issue}</p>
      <div className="mt-2 space-y-2" role="group" aria-label="市場看法差異選項">
        {options.map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={item.choice === value}
            aria-label={`市場看法差異選項 ${label}`}
            disabled={answerMutation.isPending}
            onClick={() => answerMutation.mutate(value)}
            className={`min-h-11 w-full rounded-lg border px-3 text-left text-sm font-semibold disabled:opacity-50 ${
              item.choice === value
                ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                : "border-[var(--border)] bg-[var(--surface)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <input
        {...FIELDS.answerDivergence.otherText}
        aria-label="市場看法差異其他說明"
        placeholder="選「其他」時可補一句（選填）"
        value={otherText}
        onChange={(e) => setOtherText(e.target.value)}
        className={`${inputCls} mt-2`}
      />
      {item.choice !== "skipped" && (
        <button
          type="button"
          disabled={answerMutation.isPending}
          onClick={() => answerMutation.mutate("skipped")}
          className={`${ghostBtn} mt-2 w-full`}
        >
          跳過此題（不扣分）
        </button>
      )}
      {item.choice === "skipped" && (
        <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
          已跳過；之後仍可作答。
        </p>
      )}
      {item.coordinate && (
        <div className="mt-2 space-y-1 rounded-lg bg-[var(--surface-alt)] p-2 text-sm leading-6">
          <p className="font-semibold">
            來源{item.expired ? "（已過期）" : ""}
          </p>
          <p>
            {item.optionA}：
            <a
              href={item.coordinate.sourceA}
              target="_blank"
              rel="noreferrer"
              className="break-all underline"
            >
              {item.coordinate.sourceA}
            </a>
            （{item.coordinate.sourceDateA}）
          </p>
          <p>
            {item.optionB}：
            <a
              href={item.coordinate.sourceB}
              target="_blank"
              rel="noreferrer"
              className="break-all underline"
            >
              {item.coordinate.sourceB}
            </a>
            （{item.coordinate.sourceDateB}）
          </p>
          <p>下一個驗證事件：{item.coordinate.verificationEvent}</p>
        </div>
      )}
    </section>
  );
}

function DecisionCard(props: {
  session: Session;
  summaries: DecisionSummary[];
  open?: boolean;
  onToggleOpen?: () => void;
  onNotice: (msg: string, isError?: boolean) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const open = props.open ?? true;
  const invalidate = useInvalidateResearch();
  const s = props.session;
  const decided = s.status === "decided";
  // Prefill from the recorded decision so an already-decided session can
  // adjust state directly （晉升／淘汰／延長觀察） without reopening a new
  // round and without blanking the stored reason / reopen conditions /
  // observation point. The workspace keys this card by session + decision
  // + decidedAt, so the prefill refreshes after each adjustment.
  const [decision, setDecision] = useState<"promote" | "eliminate" | "observe">(
    s.decision ?? "observe",
  );
  const [reason, setReason] = useState(s.decisionReason ?? "");
  const [conditions, setConditions] = useState<
    { type: string; description: string; checkMethod: string }[]
  >(
    s.reopenConditions.length > 0
      ? s.reopenConditions.map((c) => ({
          type: c.type,
          description: c.description,
          checkMethod: c.checkMethod,
        }))
      : [{ type: "custom", description: "", checkMethod: "" }],
  );
  const [observeV, setObserveV] = useState(s.observeVerification ?? "");
  const [observeDate, setObserveDate] = useState(s.observeDate ?? "");
  const [tier, setTier] = useState(s.validityTier || "medium");
  const [reasonPrimary, setReasonPrimary] = useState(
    s.decisionReasonPrimary ?? "",
  );
  const [confidence, setConfidence] = useState(s.decisionConfidence ?? "");
  const [verificationType, setVerificationType] = useState(
    s.verificationPointType ?? "",
  );
  const [summaryNote, setSummaryNote] = useState(
    props.summaries[props.summaries.length - 1]?.note ?? "",
  );
  const [confirmReopen, setConfirmReopen] = useState(false);

  const decideMutation = useMutation({
    mutationFn: () =>
      api.decideResearch({
        sessionId: s.id,
        decision,
        reason: reason.trim(),
        // Always send the (prefilled) conditions / observation fields so
        // switching state back and forth never wipes what was recorded.
        reopenConditions: conditions
          .filter((c) => c.description.trim())
          .map((c) => ({
            type: c.type as
              | "contract_event"
              | "user_metric"
              | "valuation"
              | "earnings_checkpoint"
              | "custom",
            description: c.description.trim(),
            checkMethod: c.checkMethod.trim(),
            triggeredAt: null,
          })),
        observeVerification: observeV.trim(),
        observeDate,
        validityTier: tier as "fast" | "medium" | "slow",
        reasonPrimary: reasonPrimary as (typeof REASON_PRIMARY_VOCAB)[number] | "",
        confidence: confidence as "low" | "medium" | "high" | "",
        verificationPointType: verificationType as
          | (typeof VERIFICATION_POINT_TYPES)[number]
          | "",
        summaryNote: summaryNote.trim(),
      }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => props.onNotice(e instanceof Error ? e.message : "決策失敗", true),
  });
  const reopenMutation = useMutation({
    mutationFn: () => api.reopenResearch({ sessionId: s.id }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
      if (r.ok && r.sessionId) props.onOpenSession(r.sessionId);
    },
    onError: (e) => props.onNotice(e instanceof Error ? e.message : "重開失敗", true),
  });
  const promoteRetryMutation = useMutation({
    mutationFn: () => api.retryResearchPromote({ sessionId: s.id }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) =>
      props.onNotice(e instanceof Error ? e.message : "重新觸發晉升失敗", true),
  });
  const archiveMutation = useMutation({
    mutationFn: (archived: boolean) =>
      api.archiveResearch({ sessionId: s.id, archived }),
    onSuccess: (r) => {
      props.onNotice(r.message, !r.ok);
      invalidate();
    },
    onError: (e) => props.onNotice(e instanceof Error ? e.message : "封存失敗", true),
  });

  const alreadyPromoted = decided && s.decision === "promote";
  const decisionForm = (
    <>
      <div className="mt-2 grid grid-cols-3 gap-2" role="group" aria-label="決策選項">
        {(
          [
            ["promote", "晉升追蹤"],
            ["eliminate", "淘汰留痕"],
            ["observe", s.decision === "observe" ? "延長觀察" : "觀察"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={decision === value}
            onClick={() => setDecision(value)}
            className={`min-h-11 rounded-lg border px-2 text-sm font-semibold ${
              decision === value
                ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                : "border-[var(--border)] text-[var(--dim)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {decision === "promote" && (
        <p className="mt-2 text-sm leading-6">
          {alreadyPromoted
            ? "已晉升追蹤；若追蹤或排程未建立完成，用下方「重新觸發晉升追蹤」。"
            : "確認後開始點評、建立追蹤與查核排程。"}
        </p>
      )}
      {alreadyPromoted && decision !== "promote" && (
        <p className="mt-2 text-sm leading-6 text-[var(--amber)]">
          改為{decision === "eliminate" ? "淘汰" : "觀察"}
          只調整調研決策，不會自動移除已建立的追蹤與排程；要停止追蹤請至追蹤清單移除。
        </p>
      )}
      {decision === "eliminate" && (
        <div className="mt-2 space-y-2">
          <textarea
            {...FIELDS.decideResearch.reason}
              aria-label="淘汰理由"
            placeholder="淘汰理由（必填）"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            className={textareaCls}
          />
          {conditions.map((c, i) => (
            <div key={i} className="space-y-2 rounded-lg bg-[var(--surface-alt)] p-2">
              <select
                aria-label={`重開條件 ${i + 1} 類型`}
                value={c.type}
                onChange={(e) =>
                  setConditions(
                    conditions.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)),
                  )
                }
                className="min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
              >
                {Object.entries(REOPEN_TYPE_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <input
                aria-label={`重開條件 ${i + 1} 描述`}
                placeholder="條件描述（必填至少一條）"
                value={c.description}
                onChange={(e) =>
                  setConditions(
                    conditions.map((x, j) =>
                      j === i ? { ...x, description: e.target.value } : x,
                    ),
                  )
                }
                className={inputCls}
              />
              <input
                aria-label={`重開條件 ${i + 1} 檢查方式`}
                placeholder="檢查方式（看什麼數字／公告）"
                value={c.checkMethod}
                onChange={(e) =>
                  setConditions(
                    conditions.map((x, j) =>
                      j === i ? { ...x, checkMethod: e.target.value } : x,
                    ),
                  )
                }
                className={inputCls}
              />
            </div>
          ))}
          <button
            type="button"
            onClick={() =>
              setConditions([
                ...conditions,
                { type: "custom", description: "", checkMethod: "" },
              ])
            }
            className={`${ghostBtn} w-full`}
          >
            ＋ 新增重開條件
          </button>
        </div>
      )}
      {decision === "observe" && (
        <div className="mt-2 space-y-2">
          <input
            {...FIELDS.decideResearch.observeVerification}
              aria-label="觀察驗證點"
            placeholder="驗證點（必填）"
            value={observeV}
            onChange={(e) => setObserveV(e.target.value)}
            className={inputCls}
          />
          <label className="block text-sm">
            {s.decision === "observe" ? "新的驗證日期（必填）" : "驗證日期（必填）"}
            <input
              type="date"
              aria-label="觀察驗證日期"
              value={observeDate}
              onChange={(e) => setObserveDate(e.target.value)}
              className={`${inputCls} mt-1`}
            />
          </label>
        </div>
      )}
      <div className="mt-3 space-y-2 rounded-lg bg-[var(--surface-alt)] p-2">
        <p className="text-sm font-semibold">
          決策描述（選填）
        </p>
        <label className="block text-sm">
          主因
          <select
            aria-label="決策主因"
            value={reasonPrimary}
            onChange={(e) => setReasonPrimary(e.target.value)}
            className="mt-1 min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
          >
            <option value="">未填</option>
            {REASON_PRIMARY_VOCAB.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend className="text-sm">對此決策的信心</legend>
          <div className="mt-1 space-y-1">
            {CONFIDENCE_OPTIONS.map(([value, label]) => (
              <label
                key={value}
                className="flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
              >
                <input
                  type="radio"
                  name={`confidence-${s.id}`}
                  aria-label={`對此決策的信心 ${label}`}
                  checked={confidence === value}
                  onChange={() => setConfidence(value)}
                />
                {label}
              </label>
            ))}
            {confidence !== "" && (
              <button
                type="button"
                onClick={() => setConfidence("")}
                className={`${ghostBtn} w-full`}
              >
                清除信心（未填）
              </button>
            )}
          </div>
        </fieldset>
        <label className="block text-sm">
          下一個驗證點類型
          <select
            aria-label="驗證點類型"
            value={verificationType}
            onChange={(e) => setVerificationType(e.target.value)}
            className="mt-1 min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
          >
            <option value="">未填</option>
            {VERIFICATION_POINT_TYPES.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {decision !== "observe" && (
          <label className="block text-sm">
            驗證日期（選填）
            <input
              type="date"
              aria-label="驗證日期"
              value={observeDate}
              onChange={(e) => setObserveDate(e.target.value)}
              className={`${inputCls} mt-1`}
            />
          </label>
        )}
        <textarea
          {...FIELDS.decideResearch.summaryNote}
          aria-label="總結卡自由筆記"
          placeholder="總結卡自由筆記（選填）"
          value={summaryNote}
          onChange={(e) => setSummaryNote(e.target.value)}
          rows={2}
          className={textareaCls}
        />
      </div>
      <label className="mt-2 block text-sm">
        結論有效期分級
        <select
          aria-label="結論有效期分級"
          value={tier}
          onChange={(e) => setTier(e.target.value)}
          className="mt-1 min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 text-sm"
        >
          <option value="fast">快（30 天，事件密集）</option>
          <option value="medium">中（90 天）</option>
          <option value="slow">慢（180 天）</option>
        </select>
      </label>
      <button
        type="button"
        disabled={
          decideMutation.isPending || (alreadyPromoted && decision === "promote")
        }
        onClick={() => decideMutation.mutate()}
        className={`${primaryBtn} mt-3 w-full`}
      >
        {decided ? "確認調整狀態" : "確認決策"}
      </button>
    </>
  );

  if (decided) {
    return (
      <section
        aria-label="決策紀錄"
        className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-bold">
            決策：
            {s.decision === "eliminate"
              ? "淘汰"
              : s.decision === "observe"
                ? "觀察"
                : "晉升追蹤"}
            <span className="ml-2 text-sm font-normal text-[var(--dim)]">
              {fmtDate(s.decidedAt)}
            </span>
          </h3>
          <CollapseToggle label="決策" open={open} onToggle={props.onToggleOpen} />
        </div>
        {s.decisionReason && (
          <p className="mt-1 text-sm leading-6">理由：{s.decisionReason}</p>
        )}
        {s.decision === "observe" && (
          <p className="mt-1 text-sm leading-6">
            驗證點：{s.observeVerification}（{s.observeDate ?? "—"}）
          </p>
        )}
        <div hidden={!open}>
        {s.reopenConditions.length > 0 && (
          <div className="mt-2 space-y-1 text-sm leading-6">
            <p className="font-semibold">重開條件</p>
            {s.reopenConditions.map((c, i) => (
              <p key={i}>
                {i + 1}. [{REOPEN_TYPE_LABEL[c.type] ?? c.type}] {c.description}
                <span className={c.triggeredAt ? "text-[var(--down)]" : "text-[var(--dim)]"}>
                  （{c.triggeredAt ? `已觸發 ${c.triggeredAt}，建議重審` : "未觸發"}）
                </span>
                {c.checkMethod && (
                  <span className="block text-[var(--dim)]">檢查方式：{c.checkMethod}</span>
                )}
              </p>
            ))}
          </div>
        )}
        <SummaryCard
          sessionId={s.id}
          summaries={props.summaries}
          onNotice={props.onNotice}
        />
        <h4 className="mt-3 text-sm font-bold">調整狀態</h4>
        {decisionForm}
        {s.decision === "promote" && (
          <div className="mt-2">
            <p className="text-sm leading-6">
              晉升後自動建立追蹤與查核排程，失敗可重試。</p>
            <button
              type="button"
              disabled={promoteRetryMutation.isPending}
              onClick={() => promoteRetryMutation.mutate()}
              aria-label={`重新觸發 ${s.code} 晉升追蹤`}
              className={`${ghostBtn} mt-2 w-full`}
            >
              重新觸發晉升追蹤
            </button>
          </div>
        )}
        <InfoDetails label="調整與重開">
          <p>狀態調整直接寫回本輪決策；重開建立新一輪，舊決策保留。複檢獨立於結論三問，有題送達才顯示。</p>
        </InfoDetails>
        {!confirmReopen ? (
          <button
            type="button"
            onClick={() => setConfirmReopen(true)}
            className={`${ghostBtn} mt-2 w-full`}
          >
            重開調研（先確認重開條件）
          </button>
        ) : (
          <div className="mt-2 rounded-lg bg-[var(--amber-bg)] p-2">
            <p className="text-sm leading-6">
              重開前確認：上方重開條件
              {s.reopenConditions.some((c) => c.triggeredAt)
                ? "已有觸發者"
                : "目前皆未觸發"}
              。仍要重開新一輪嗎？舊紀錄保留、不覆寫。
            </p>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={reopenMutation.isPending}
                onClick={() => reopenMutation.mutate()}
                className={primaryBtn}
              >
                確認重開新一輪
              </button>
              <button
                type="button"
                onClick={() => setConfirmReopen(false)}
                className={ghostBtn}
              >
                取消
              </button>
            </div>
          </div>
        )}
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label="決策"
      className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">決策</h3>
        <CollapseToggle label="決策" open={open} onToggle={props.onToggleOpen} />
      </div>
      <div hidden={!open}>
      {decisionForm}
      <button
        type="button"
        disabled={archiveMutation.isPending}
        onClick={() => archiveMutation.mutate(s.status !== "archived")}
        className={`${ghostBtn} mt-2 w-full`}
      >
        {s.status === "archived" ? "取消封存（回調研中）" : "封存"}
      </button>
      </div>
    </section>
  );
}

// Industry classification correction (stage-2 repair): pending sessions
// show a prominent classify form; classified sessions keep a collapsed
// correction entry. Every change is logged server-side.
function IndustryClassifyCard(props: {
  session: Session;
  onNotice: (msg: string, isError?: boolean) => void;
}) {
  const invalidate = useInvalidateResearch();
  const s = props.session;
  const pending =
    !s.industryPrimary ||
    s.industryPrimary === "未分類" ||
    s.industryPrimary === "待人工分類";
  const [industry, setIndustry] = useState(pending ? "" : s.industryPrimary);
  const [error, setError] = useState("");
  const mutation = useMutation({
    mutationFn: (name?: string) =>
      api.setResearchIndustry({
        sessionId: s.id,
        industry: (name ?? industry).trim(),
      }),
    onSuccess: (r) => {
      if (r.ok) {
        setError("");
        props.onNotice(r.message);
        invalidate();
      } else {
        setError(r.message);
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "分類失敗，請再試一次。"),
  });
  const submit = () => {
    if (!industry.trim()) {
      setError("請填產業名（例如 ASIC設計服務、手術機器人/醫療器材）。");
      return;
    }
    setError("");
    mutation.mutate(undefined);
  };
  const form = (
    <div className="mt-2 space-y-2">
      <label className="block text-sm">
        產業名
        <input
          {...FIELDS.setResearchIndustry.industry}
          aria-label="產業名"
          value={industry}
          onChange={(e) => {
            setIndustry(e.target.value);
            setError("");
          }}
          placeholder="例如 ASIC設計服務"
          className="mt-1 min-h-11 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm"
        />
      </label>
      {error && (
        <p role="alert" className="text-sm leading-6 text-[var(--down)]">
          {error}
        </p>
      )}
      <button
        type="button"
        disabled={mutation.isPending}
        onClick={submit}
        className={`${primaryBtn} w-full`}
      >
        {mutation.isPending
          ? "分類中…"
          : pending
            ? "確認分類"
            : "更正分類"}
      </button>
    </div>
  );
  if (pending) {
    return (
      <section
        aria-label="確認產業分類"
        className="mt-3 rounded-xl border border-[var(--amber)] bg-[var(--amber-bg)] p-3"
      >
        <h3 className="text-base font-bold">確認產業分類</h3>
        <p className="mt-1 text-sm leading-6">
          選一個產業，題目會依此準備背景資料。
        </p>
        {s.classificationSuggestions.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">建議：</span>
            {s.classificationSuggestions.map((name) => (
              <button
                key={name}
                type="button"
                disabled={mutation.isPending}
                aria-label={`確認分類為${name}`}
                onClick={() => {
                  setIndustry(name);
                  setError("");
                  mutation.mutate(name);
                }}
                className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-sm font-semibold"
              >
                {name}
              </button>
            ))}
          </div>
        )}
        {form}
      </section>
    );
  }
  return (
    <details className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <summary className="min-h-11 cursor-pointer text-sm font-semibold">
        產業分類：{s.industryPrimary}（更正）
      </summary>
      {form}
    </details>
  );
}

// ---------------------------------------------------------------------------
// 調研逐檔導出 PDF (2026-12-24）: one stock's research record —
// 熟悉度診斷、五階內容（先讀背景、問題、回答、評分評語、動態追問、補教、
// 補考、市場看法差異）、結論三問、複檢與決策（含總結卡時間軸）。
// Content mirrors what the workspace shows at export time: pending /
// unanswered states are labelled as such, divergence coordinates appear
// only after answering （先答後顯示）, and governance internals (ledger,
// proposals, generation metrics, audit log) stay out. Footer footprint
// is appended by pdf.tsx, same as 分析／追蹤 PDF.
// ---------------------------------------------------------------------------

function researchFollowupPdfBlocks(
  followups: Followup[],
  targetKey: string,
): PdfBlock[] {
  const items = followups
    .filter((f) => f.targetKey === targetKey)
    .sort((a, b) => a.round - b.round);
  const blocks: PdfBlock[] = [];
  for (const f of items) {
    const statusLabel =
      f.status === "pending_answer"
        ? "有追問待答"
        : f.status === "pending_grading"
          ? "評分中"
          : f.halfMarked
            ? "半懂（已給補教）"
            : f.clarified
              ? "已釐清"
              : "仍未釐清";
    blocks.push({
      kind: "p",
      bold: true,
      text: `動態追問・第 ${f.round} 輪（最多 2 輪）・${statusLabel}${
        f.scoreBefore !== null ? `・追問前 ${f.scoreBefore} 分` : ""
      }`,
    });
    if (f.confusion)
      blocks.push({ kind: "p", text: `未釐清點：${f.confusion}` });
    blocks.push({ kind: "p", text: f.question });
    if (f.status === "pending_answer") {
      blocks.push({ kind: "p", text: "追問回答：（待答）" });
    } else if (f.answer === "（未答・不懂）" || f.answer === "（未答）") {
      blocks.push({
        kind: "p",
        text: `追問回答：未答（不懂）${f.score !== null ? `（${f.score} 分）` : ""}${
          f.status === "pending_grading" ? "（評分中）" : ""
        }`,
      });
    } else if (f.answer) {
      blocks.push({
        kind: "p",
        text: `追問回答：${f.answer}${f.score !== null ? `（最終 ${f.score} 分）` : ""}${
          f.status === "pending_grading" ? "（評分中）" : ""
        }`,
      });
    }
    if (f.comment) blocks.push({ kind: "p", text: `評語：${f.comment}` });
    const reteach = stripReteachLabel(f.reteachNote);
    if (reteach) blocks.push({ kind: "p", text: `補教：${reteach}` });
  }
  return blocks;
}

function buildResearchPdfSpec(data: Workspace): PdfDocumentSpec {
  const s = data.session;
  if (!s) throw new Error("找不到這筆調研紀錄，無法導出。");
  const marketLabel = s.market === "TW" ? "台股" : "美股";
  const decisionLabel = s.decision
    ? (DECISION_LABEL[s.decision] ?? s.decision)
    : null;
  const statusLabel =
    s.status === "active"
      ? `調研中・第 ${s.currentStage}/5 階`
      : s.status === "archived"
        ? "已封存"
        : `已決策：${decisionLabel ?? "—"}`;
  const pathLabel =
    s.pathMode === "fast"
      ? "快速版"
      : s.pathMode === "skip_to_3"
        ? "跳至第 3 階＋補考"
        : s.pathMode === "full"
          ? "全程五階"
          : "—";
  const blocks: PdfBlock[] = [];

  // --- 摘要 ---
  blocks.push({ kind: "h2", text: "摘要" });
  const facts: [string, string][] = [
    ["市場／產業", `${marketLabel}・${s.industryPrimary || "待人工分類"}${
      s.industrySecondary.length > 0
        ? `・${s.industrySecondary.join("、")}`
        : ""
    }`],
    ["調研狀態", statusLabel],
    ["學習進度", `${s.completenessScore}%`],
    [
      "熟悉度診斷",
      s.diagnosisScore !== null
        ? `${s.diagnosisScore}/6・${pathLabel}`
        : s.diagnosisGradingStatus === "pending"
          ? "評分中"
          : "尚未完成",
    ],
    ["開始日期", fmtDate(s.createdAt)],
    ["最後更新", fmtDate(s.updatedAt)],
  ];
  if (s.decidedAt) facts.push(["決策日期", fmtDate(s.decidedAt)]);
  if (s.conclusionValidUntil)
    facts.push(["結論有效至", s.conclusionValidUntil]);
  blocks.push({ kind: "kv", rows: facts, cols: 2 });

  // --- 熟悉度診斷 ---
  blocks.push({ kind: "h2", text: "熟悉度診斷" });
  const diagnosisAnswers =
    s.diagnosisAnswers.length > 0
      ? s.diagnosisAnswers
      : [
          { question: "定位：這家公司靠什麼賺錢、賣給誰？", answer: "", score: null, comment: "" },
          { question: "態勢：產業現在往哪走、誰在搶什麼？", answer: "", score: null, comment: "" },
          { question: "對手：主要競爭者是誰、護城河在哪？", answer: "", score: null, comment: "" },
        ];
  if (s.diagnosisAnswers.length === 0)
    blocks.push({ kind: "note", text: "尚未送出診斷，以下為診斷題目。" });
  diagnosisAnswers.forEach((a, i) => {
    blocks.push({ kind: "h3", text: `診斷第 ${i + 1} 題` });
    blocks.push({ kind: "p", bold: true, text: a.question });
    blocks.push({
      kind: "p",
      text: `回答：${a.answer || "（未答）"}${
        a.score !== null ? `（${a.score} 分）` : ""
      }${s.diagnosisGradingStatus === "pending" ? "（待評分）" : ""}`,
    });
    if (a.comment) blocks.push({ kind: "p", text: `評語：${a.comment}` });
    blocks.push(...researchFollowupPdfBlocks(data.followups, `diagnosis:${i}`));
  });

  // --- 五階 ---
  const today = pdfTodayLabel();
  for (const st of data.stages) {
    const meta = STAGE_STATE_META[st.state] ?? STAGE_STATE_META.not_started;
    blocks.push({
      kind: "h2",
      text: `第 ${st.stage} 階・${st.name}（${meta?.label ?? st.state}${
        st.checkpointScore !== null ? `・${st.checkpointScore} 分` : ""
      }${st.retestScore !== null ? `・補考 ${st.retestScore} 分` : ""}${
        st.completedAt ? `・${fmtDate(st.completedAt)}` : ""
      }）`,
    });

    blocks.push({ kind: "h3", text: `先讀背景（${st.references.length} 條）` });
    if (st.references.length === 0) {
      blocks.push({ kind: "note", text: "本階尚無背景資料。" });
    }
    for (const r of st.references) {
      const expired = r.expiresAt !== null && r.expiresAt < today;
      blocks.push({
        kind: "p",
        text: `[${r.entryClass === "fact" ? "事實" : "判讀"}] ${
          SECTION_LABEL[r.section] ?? r.section
        }：${r.summary}（${SOURCE_LEVEL_LABEL[r.sourceLevel] ?? r.sourceLevel}${
          r.sourceDate ? `・${r.sourceDate}` : ""
        }${expired ? `・已過期（${r.expiresAt}），留意日期` : r.expiresAt ? `・有效至 ${r.expiresAt}` : ""}${
          r.correctedAt ? `・已更正（${fmtDate(r.correctedAt)}）` : ""
        }）`,
      });
      for (const url of r.sourceUrls)
        blocks.push({
          kind: "link",
          title: `${SECTION_LABEL[r.section] ?? r.section}來源`,
          url,
          date: r.sourceDate ?? undefined,
        });
    }

    blocks.push({ kind: "h3", text: "本階問題與回答" });
    if (st.checkpointQ) blocks.push({ kind: "p", bold: true, text: st.checkpointQ });
    const checkpointPending = st.checkpointGradingStatus === "pending";
    const checkpointSubmitted =
      checkpointPending ||
      st.checkpointGradingStatus === "graded" ||
      st.checkpointScore !== null;
    blocks.push({
      kind: "p",
      text: `回答：${
        st.checkpointAnswer ||
        (checkpointSubmitted ? "（未答）" : "（尚未作答）")
      }${st.checkpointScore !== null ? `（${st.checkpointScore} 分）` : ""}${
        checkpointPending ? "（待評分）" : ""
      }`,
    });
    if (st.checkpointReason)
      blocks.push({ kind: "p", text: `評語：${st.checkpointReason}` });
    blocks.push(
      ...researchFollowupPdfBlocks(data.followups, `checkpoint:${st.stage}`),
    );
    // One reteach, shown once (same de-dupe as the workspace).
    const stageReteach = stripReteachLabel(st.reteachNote);
    const reteachAlreadyShown =
      stageReteach !== "" &&
      data.followups.some(
        (f) =>
          (f.targetKey === `checkpoint:${st.stage}` ||
            f.targetKey === `retest:${st.stage}`) &&
          stripReteachLabel(f.reteachNote) === stageReteach,
      );
    if (stageReteach && !reteachAlreadyShown)
      blocks.push({ kind: "p", text: `補教：${stageReteach}` });

    // 補考： only the presented record (due / started), never a reserve
    // question that the workspace does not show.
    const retestPending = st.retestGradingStatus === "pending";
    const retestStarted =
      st.retestAnswer.trim() !== "" ||
      st.retestScore !== null ||
      retestPending ||
      data.followups.some((f) => f.targetKey === `retest:${st.stage}`);
    const checkpointFu = followupSummary(
      data.followups.filter((f) => f.targetKey === `checkpoint:${st.stage}`),
    );
    const retestDue = checkpointFu.half || st.reteachNote !== "" || retestStarted;
    const retestGenerating =
      st.retestGenerationStatus === "generating" ||
      st.retestGenerationStatus === "checking";
    if (retestDue && retestGenerating && !retestStarted) {
      blocks.push({ kind: "h3", text: "補考" });
      blocks.push({
        kind: "note",
        text: st.retestGenerationMessage || "補考題生成中，尚未呈現。",
      });
    } else if (retestDue && st.retestQ !== "") {
      const retestSourceLabel =
        st.retestQSource === "targeted"
          ? "針對問題點生成"
          : st.retestQSource === "reserve_fallback"
            ? "備援題（原預訂題）"
            : st.retestQSource === "template_fallback"
              ? "備援題（模板題）"
              : st.retestQSource === "previous_targeted_fallback"
                ? "備援題（前次針對性題）"
                : !retestStarted
                  ? "備援題（原預訂題）"
                  : "";
      blocks.push({
        kind: "h3",
        text: `補考（換情境、考同一機制）${retestSourceLabel ? `・${retestSourceLabel}` : ""}`,
      });
      blocks.push({ kind: "p", bold: true, text: st.retestQ });
      if (
        st.retestGenerationMessage &&
        (st.retestQSource === "targeted" ||
          st.retestGenerationStatus === "fallback")
      )
        blocks.push({ kind: "note", text: st.retestGenerationMessage });
      const retestSubmitted =
        retestPending ||
        st.retestGradingStatus === "graded" ||
        st.retestScore !== null;
      blocks.push({
        kind: "p",
        text: `補考回答：${
          st.retestAnswer || (retestSubmitted ? "（未答）" : "（尚未作答）")
        }${st.retestScore !== null ? `（${st.retestScore} 分）` : ""}${
          retestPending ? "（待評分）" : ""
        }`,
      });
      if (st.retestReason)
        blocks.push({ kind: "p", text: `補考評語：${st.retestReason}` });
      blocks.push(
        ...researchFollowupPdfBlocks(data.followups, `retest:${st.stage}`),
      );
    }

    // 市場看法差異（第 4／5 階可選觀點題）: coordinates only when the
    // server reveals them (after answering), exactly as on screen.
    for (const d of data.divergence.filter((x) => x.stage === st.stage)) {
      blocks.push({
        kind: "h3",
        text: `市場看法差異（可選觀點題）${d.expired ? "・已過期" : ""}`,
      });
      blocks.push({ kind: "p", bold: true, text: d.issue });
      const choiceLabel =
        d.choice === "a"
          ? d.optionA
          : d.choice === "b"
            ? d.optionB
            : d.choice === "neither"
              ? "兩者皆非"
              : d.choice === "other"
                ? `其他${d.otherText ? `：${d.otherText}` : ""}`
                : d.choice === "skipped"
                  ? "已跳過（不扣分）"
                  : "尚未作答";
      blocks.push({
        kind: "bullets",
        items: [`選項 A：${d.optionA}`, `選項 B：${d.optionB}`, `我的判斷：${choiceLabel}`],
      });
      if (d.coordinate) {
        blocks.push({
          kind: "link",
          title: `選項 A 來源（${d.coordinate.sourceDateA}）`,
          url: d.coordinate.sourceA,
        });
        blocks.push({
          kind: "link",
          title: `選項 B 來源（${d.coordinate.sourceDateB}）`,
          url: d.coordinate.sourceB,
        });
        blocks.push({
          kind: "p",
          text: `下一個驗證事件：${d.coordinate.verificationEvent}`,
        });
      }
    }
  }

  // --- 結論三問 ---
  blocks.push({ kind: "h2", text: "結論三問" });
  const c = data.conclusion;
  if (!c) {
    blocks.push({ kind: "note", text: "尚未回答結論三問。" });
  } else {
    const total =
      c.q1Score !== null && c.q2Score !== null && c.q3Score !== null
        ? c.q1Score + c.q2Score + c.q3Score
        : null;
    if (total !== null)
      blocks.push({ kind: "p", bold: true, text: `三問總分 ${total}/6` });
    if (c.gradingStatus === "pending")
      blocks.push({ kind: "note", text: "三問評分中。" });
    const questions = [
      { label: "產品競爭力是什麼？", text: c.q1Text, score: c.q1Score, comment: c.q1Comment },
      { label: "護城河在哪、什麼能攻破？", text: c.q2Text, score: c.q2Score, comment: c.q2Comment },
      { label: "產業態勢順風還是逆風？", text: c.q3Text, score: c.q3Score, comment: c.q3Comment },
    ];
    questions.forEach((q, i) => {
      blocks.push({
        kind: "h3",
        text: `Q${i + 1} ${q.label}${q.score !== null ? `・${q.score} 分` : ""}`,
      });
      blocks.push({ kind: "p", text: q.text || "（未答）" });
      if (q.comment) blocks.push({ kind: "p", text: `評語：${q.comment}` });
      blocks.push(
        ...researchFollowupPdfBlocks(data.followups, `conclusion:${i}`),
      );
    });
    if (c.weaknessSummary) {
      blocks.push({ kind: "h3", text: "評斷：弱項補充說明" });
      for (const line of c.weaknessSummary.split("\n").filter(Boolean))
        blocks.push({ kind: "p", text: line });
    }
    if (c.strongestCounter)
      blocks.push({ kind: "p", text: `最強反方：${c.strongestCounter}` });
    if (c.nextVerification)
      blocks.push({ kind: "p", text: `下一驗證點：${c.nextVerification}` });
    if (c.delayedRetestDue || c.delayedRetestResult || c.delayedRetestItems.length > 0) {
      blocks.push({ kind: "h3", text: "延遲複測" });
      if (c.delayedRetestDue)
        blocks.push({ kind: "p", text: `複測日期：${c.delayedRetestDue}` });
      if (c.delayedRetestStatus === "graded" && c.delayedRetestTotal !== null)
        blocks.push({
          kind: "p",
          text: `複測結果：${c.delayedRetestTotal}/${c.delayedRetestMax ?? "—"} 分${
            c.delayedRetestDate ? `（${c.delayedRetestDate}）` : ""
          }`,
        });
      else if (c.delayedRetestResult)
        blocks.push({ kind: "p", text: `複測結果：${c.delayedRetestResult}` });
      else if (c.delayedRetestStatus === "pending")
        blocks.push({ kind: "note", text: "複測答案已送出，待評分。" });
      c.delayedRetestItems.forEach((item, i) => {
        blocks.push({ kind: "p", bold: true, text: `複測第 ${i + 1} 題：${item.question}` });
        blocks.push({
          kind: "p",
          text: `回答：${item.answer || "（未答）"}${
            item.score !== null ? `（${item.score} 分）` : ""
          }`,
        });
        if (item.comment)
          blocks.push({ kind: "p", text: `評語：${item.comment}` });
      });
    }
  }

  // --- 複檢 ---
  if (data.rechecks.length > 0) {
    blocks.push({ kind: "h2", text: "複檢" });
    data.rechecks.forEach((r, i) => {
      blocks.push({
        kind: "h3",
        text: `複檢第 ${i + 1} 題・${r.kind === "event" ? "一級事件複檢" : "到期複檢"}${
          r.eventTitle ? `・${r.eventTitle}` : ""
        }${r.eventDate ? `（${r.eventDate}）` : ""}${
          r.status === "graded" && r.score !== null ? `・${r.score}/2 分` : ""
        }`,
      });
      if (r.eventSummary && r.status !== "graded")
        blocks.push({ kind: "p", text: r.eventSummary });
      if (r.sourceUrl)
        blocks.push({ kind: "link", title: "事件來源", url: r.sourceUrl });
      blocks.push({ kind: "p", bold: true, text: r.question });
      if (r.status === "pending_answer") {
        blocks.push({
          kind: "p",
          text: `回答：（待答）${r.expiresAt ? `・到期 ${fmtDate(r.expiresAt)}，逾期不扣分` : ""}`,
        });
      } else {
        blocks.push({
          kind: "p",
          text: `回答：${r.answer || "（未答）"}${
            r.status === "pending_grading" ? "（待評分）" : ""
          }`,
        });
      }
      if (r.comment) blocks.push({ kind: "p", text: `評語：${r.comment}` });
      if (r.impactNote)
        blocks.push({ kind: "callout", tone: "teal", text: `事件影響判讀：${r.impactNote}` });
    });
  }

  // --- 決策 ---
  blocks.push({ kind: "h2", text: "決策" });
  if (!s.decision) {
    blocks.push({
      kind: "note",
      text:
        s.status === "archived"
          ? "已封存，尚未做決策（晉升／觀察／淘汰）。"
          : "尚未做決策（晉升／觀察／淘汰）。",
    });
  } else {
    const tierLabel =
      s.validityTier === "fast"
        ? "快（30 天，事件密集）"
        : s.validityTier === "slow"
          ? "慢（180 天）"
          : s.validityTier === "medium"
            ? "中（90 天）"
            : s.validityTier || "—";
    const decisionFacts: [string, string][] = [
      ["決策", `${decisionLabel}${s.decidedAt ? `（${fmtDate(s.decidedAt)}）` : ""}`],
      ["結論有效期分級", tierLabel],
    ];
    if (s.decisionReasonPrimary)
      decisionFacts.push(["主因", s.decisionReasonPrimary]);
    if (s.decisionConfidence)
      decisionFacts.push([
        "對此決策的信心",
        CONFIDENCE_LABEL[s.decisionConfidence] ?? s.decisionConfidence,
      ]);
    if (s.verificationPointType)
      decisionFacts.push(["驗證點類型", s.verificationPointType]);
    if (s.conclusionValidUntil)
      decisionFacts.push(["結論有效至", s.conclusionValidUntil]);
    blocks.push({ kind: "kv", rows: decisionFacts, cols: 2 });
    if (s.decisionReason)
      blocks.push({ kind: "p", text: `理由：${s.decisionReason}` });
    if (s.decision === "observe" && (s.observeVerification || s.observeDate))
      blocks.push({
        kind: "p",
        text: `觀察驗證點：${s.observeVerification || "—"}（${s.observeDate ?? "—"}）`,
      });
    if (s.reopenConditions.length > 0) {
      blocks.push({ kind: "h3", text: "重開條件" });
      blocks.push({
        kind: "bullets",
        items: s.reopenConditions.map(
          (cond) =>
            `[${REOPEN_TYPE_LABEL[cond.type] ?? cond.type}] ${cond.description}（${
              cond.triggeredAt
                ? `已觸發 ${cond.triggeredAt}，建議重審`
                : "未觸發"
            }）${cond.checkMethod ? `；檢查方式：${cond.checkMethod}` : ""}`,
        ),
      });
    }
  }
  if (data.decisionSummaries.length > 0) {
    blocks.push({
      kind: "h3",
      text: `調研總結卡時間軸（${data.decisionSummaries.length} 版）`,
    });
    for (const x of [...data.decisionSummaries].reverse()) {
      blocks.push({
        kind: "p",
        text:
          `v${x.version}・${DECISION_LABEL[x.decision] ?? x.decision}` +
          `${x.reasonPrimary ? `・主因 ${x.reasonPrimary}` : ""}` +
          `${x.confidence ? `・對此決策的信心 ${CONFIDENCE_LABEL[x.confidence] ?? x.confidence}` : ""}` +
          `${x.verificationPointType ? `・驗證點 ${x.verificationPointType}` : ""}` +
          `${x.verificationDate ? `（${x.verificationDate}）` : ""}` +
          `・學習進度 ${x.completenessScore}%` +
          `${x.halfStages.length > 0 ? `・半懂第 ${x.halfStages.join("、")} 階` : ""}` +
          `・${fmtDate(x.createdAt)}${x.revisitDue ? "・待回訪" : ""}`,
      });
      if (x.verificationLabel)
        blocks.push({ kind: "p", text: `驗證點：${x.verificationLabel}` });
      if (x.note) blocks.push({ kind: "p", text: `筆記：${x.note}` });
      if (x.revisitResult)
        blocks.push({
          kind: "p",
          text: `回訪結果：${x.revisitResult}${
            x.revisitDecisionChanged !== null
              ? `・${x.revisitDecisionChanged ? "將改決策" : "決策維持"}`
              : ""
          }${x.revisitAt ? `（${fmtDate(x.revisitAt)}）` : ""}`,
        });
    }
  }

  blocks.push({ kind: "divider" });
  blocks.push({
    kind: "note",
    text: `研究學習紀錄，不是買賣建議；不推定持有 ${s.code}。內容為導出當下工作區所見，待答／待評分項目已標示。`,
  });

  return {
    title: `${s.code} ${s.name} 調研報告`,
    subtitle: `${marketLabel}・${s.industryPrimary || "待人工分類"}・${statusLabel}・學習進度 ${s.completenessScore}%`,
    meta: `開始 ${fmtDate(s.createdAt)}・最後更新 ${fmtDate(s.updatedAt)}・導出日期 ${pdfTodayLabel()}`,
    headerTitle: `${s.code} ${s.name} 調研報告`,
    headerRight: `導出 ${pdfTodayLabel()}`,
    footer: `${s.code} ${s.name} 調研報告・研究學習紀錄，不是買賣建議`,
    filename: `${s.code}-${s.name}-調研報告-${pdfDateStamp()}.pdf`,
    blocks,
  };
}

export function ResearchWorkspace(props: {
  sessionId: string;
  backLabel: string;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
  // Called after this session is permanently deleted from the workspace,
  // so the host can return to the origin list and show the result there.
  onDeleted?: (message: string) => void;
  featuredInfo?: { grade: string | null; score: number | null } | null;
}) {
  const [notice, setNotice] = useState("");
  const [noticeError, setNoticeError] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // One-task-at-a-time rearrangement (2026-12-23): only the current
  // stage is expanded, finished sections collapse to one line, and the
  // sticky header always shows progress + the next step. Overrides are
  // null = follow the auto next-step; user toggles win until they tap
  // the next-step button. Hidden sections stay mounted so unsent
  // drafts are never lost by collapsing.
  const [openStageOverride, setOpenStageOverride] = useState<number | null>(
    null,
  );
  const [diagnosisOpenOverride, setDiagnosisOpenOverride] = useState<
    boolean | null
  >(null);
  const [conclusionOpenOverride, setConclusionOpenOverride] = useState<
    boolean | null
  >(null);
  const [decisionOpenOverride, setDecisionOpenOverride] = useState<
    boolean | null
  >(null);
  useEffect(() => {
    setOpenStageOverride(null);
    setDiagnosisOpenOverride(null);
    setConclusionOpenOverride(null);
    setDecisionOpenOverride(null);
    setNotice("");
  }, [props.sessionId]);
  const [highlightedSection, setHighlightedSection] = useState<string | null>(
    null,
  );
  const highlightTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (highlightTimer.current !== null) {
        window.clearTimeout(highlightTimer.current);
      }
    },
    [],
  );
  const jumpToSection = (id: string, highlightId?: string) => {
    // Wait a tick so a just-expanded section is laid out before scrolling.
    window.setTimeout(() => {
      const el = document.getElementById(id);
      if (!el) return;
      const reduced = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      el.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
      setHighlightedSection(highlightId ?? id);
      if (highlightTimer.current !== null) {
        window.clearTimeout(highlightTimer.current);
      }
      highlightTimer.current = window.setTimeout(
        () => setHighlightedSection(null),
        2000,
      );
    }, 60);
  };
  const onNotice = (msg: string, isError = false) => {
    setNotice(msg);
    setNoticeError(isError);
  };
  const workspace = useQuery({
    queryKey: ["researchWorkspace", props.sessionId],
    queryFn: () => api.getResearchWorkspace({ sessionId: props.sessionId }),
    // While a Muse grading task is in flight, poll so scores/comments
    // appear in place when written back.
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d) return false;
      const pending =
        d.session?.diagnosisGradingStatus === "pending" ||
        d.session?.generation.status === "generating" ||
        d.session?.generation.status === "checking" ||
        d.conclusion?.gradingStatus === "pending" ||
        d.conclusion?.delayedRetestStatus === "pending" ||
        d.rechecks.some((r) => r.status === "pending_grading") ||
        d.followups.some((f) => f.status === "pending_grading") ||
        d.stages.some(
          (st) =>
            st.checkpointGradingStatus === "pending" ||
            st.retestGradingStatus === "pending" ||
            st.retestGenerationStatus === "generating" ||
            st.retestGenerationStatus === "checking",
        );
      return pending ? 5000 : false;
    },
  });
  const data = workspace.data;
  const s = data?.session;
  const readOnly = s?.status === "decided";
  const correctedBasisCount = useMemo(() => {
    if (!data?.conclusion) return 0;
    const conclusionAt = data.conclusion.updatedAt;
    return data.packEntries.filter(
      (e) => e.correctedAt !== null && e.correctedAt > conclusionAt,
    ).length;
  }, [data]);

  // --- Next-step derivation (presentation only) ---
  const pendingFollowup = data?.followups.find(
    (f) => f.status === "pending_answer",
  );
  const diagnosisGraded =
    s?.diagnosisGradingStatus === "graded" ||
    (readOnly && s?.diagnosisScore !== null && s?.diagnosisScore !== undefined);
  const diagnosisPending = s?.diagnosisGradingStatus === "pending";
  const stageAnswered = (st: Stage) =>
    st.checkpointGradingStatus === "graded" || st.checkpointScore !== null;
  const allStagesAnswered =
    !!data && data.stages.length > 0 && data.stages.every(stageAnswered);
  const conclusionTotal =
    data?.conclusion &&
    data.conclusion.q1Score !== null &&
    data.conclusion.q2Score !== null &&
    data.conclusion.q3Score !== null
      ? data.conclusion.q1Score +
        data.conclusion.q2Score +
        data.conclusion.q3Score
      : null;
  const conclusionLocked =
    data?.conclusion?.gradingStatus === "pending" ||
    data?.conclusion?.gradingStatus === "graded" ||
    conclusionTotal !== null;
  const latestSummary =
    data?.decisionSummaries[data.decisionSummaries.length - 1];
  const revisitDue = !!latestSummary?.revisitDue;
  const industryPending =
    !!s &&
    (!s.industryPrimary ||
      s.industryPrimary === "未分類" ||
      s.industryPrimary === "待人工分類");
  const generationStatus = s?.generation.status ?? "none";
  const showGeneration =
    !!s &&
    (generationStatus === "generating" ||
      generationStatus === "checking" ||
      generationStatus === "failed" ||
      generationStatus === "partial" ||
      (diagnosisGraded && generationStatus === "none" && !readOnly));

  type NextTarget =
    | { kind: "recheck" }
    | { kind: "diagnosis" }
    | { kind: "stage"; stage: number }
    | { kind: "conclusion" }
    | { kind: "decision" }
    | { kind: "generation" }
    | null;
  let nextLabel = "";
  let nextTarget: NextTarget = null;
  if (s && data) {
    const currentStageObj =
      data.stages.find((st) => st.stage === s.currentStage) ?? data.stages[0];
    if (data.rechecks.some((r) => r.status === "pending_answer")) {
      nextLabel = "下一步：回答複檢";
      nextTarget = { kind: "recheck" };
    } else if (revisitDue) {
      nextLabel = "下一步：回訪驗證結果";
      nextTarget = { kind: "decision" };
    } else if (pendingFollowup) {
      nextLabel = "下一步：回答追問";
      if (pendingFollowup.scope === "diagnosis") {
        nextTarget = { kind: "diagnosis" };
      } else if (pendingFollowup.scope === "conclusion") {
        nextTarget = { kind: "conclusion" };
      } else {
        const stageNo = Number(pendingFollowup.targetKey.split(":")[1]);
        nextTarget = {
          kind: "stage",
          stage: Number.isFinite(stageNo) ? stageNo : s.currentStage,
        };
      }
    } else if (diagnosisPending) {
      nextLabel = "下一步：等待診斷評分";
      nextTarget = { kind: "diagnosis" };
    } else if (!diagnosisGraded && !readOnly) {
      nextLabel = "下一步：完成熟悉度診斷";
      nextTarget = { kind: "diagnosis" };
    } else if (
      generationStatus === "generating" ||
      generationStatus === "checking"
    ) {
      nextLabel = `下一步：題目生成中，可先答第 ${s.currentStage} 階`;
      nextTarget = { kind: "stage", stage: s.currentStage };
    } else if (generationStatus === "failed" && !readOnly) {
      nextLabel = "下一步：題目生成失敗，可重試或先答目前題目";
      nextTarget = { kind: "generation" };
    } else if (
      currentStageObj &&
      (currentStageObj.checkpointGradingStatus === "pending" ||
        currentStageObj.retestGradingStatus === "pending")
    ) {
      nextLabel = `下一步：等待第 ${currentStageObj.stage} 階評分`;
      nextTarget = { kind: "stage", stage: currentStageObj.stage };
    } else if (!allStagesAnswered && !readOnly) {
      const firstOpen =
        data.stages.find((st) => !stageAnswered(st)) ?? currentStageObj;
      const stageNo = firstOpen?.stage ?? s.currentStage;
      const retestDue =
        !!firstOpen &&
        (firstOpen.reteachNote !== "" || firstOpen.state === "half") &&
        firstOpen.retestScore === null &&
        stageAnswered(firstOpen);
      nextLabel = retestDue
        ? `下一步：第 ${stageNo} 階補考`
        : `下一步：第 ${stageNo} 階作答`;
      nextTarget = { kind: "stage", stage: stageNo };
    } else if (data.conclusion?.gradingStatus === "pending") {
      nextLabel = "下一步：等待結論三問評分";
      nextTarget = { kind: "conclusion" };
    } else if (!conclusionLocked && !readOnly) {
      nextLabel = "下一步：回答結論三問";
      nextTarget = { kind: "conclusion" };
    } else if (!readOnly && s.status !== "archived") {
      nextLabel = "下一步：做決策（晉升／觀察／淘汰）";
      nextTarget = { kind: "decision" };
    } else if (s.status === "archived") {
      nextLabel = "已封存";
      nextTarget = { kind: "decision" };
    } else {
      nextLabel = `已決策：${
        s.decision === "eliminate"
          ? "淘汰"
          : s.decision === "observe"
            ? `觀察（驗證點 ${s.observeDate ?? "—"}）`
            : "晉升追蹤"
      }`;
      nextTarget = { kind: "decision" };
    }
  }

  const autoOpenStage =
    nextTarget?.kind === "stage" ? nextTarget.stage : 0;
  const openStage = openStageOverride ?? autoOpenStage;
  const diagnosisOpen =
    diagnosisOpenOverride ??
    (!diagnosisGraded ||
      diagnosisPending ||
      pendingFollowup?.scope === "diagnosis");
  const conclusionOpen =
    conclusionOpenOverride ??
    (pendingFollowup?.scope === "conclusion" ||
      data?.conclusion?.gradingStatus === "pending" ||
      (allStagesAnswered && !conclusionLocked && !readOnly));
  const decisionOpen =
    decisionOpenOverride ??
    (revisitDue || (conclusionLocked && !readOnly && !pendingFollowup));

  const goNext = () => {
    if (!nextTarget) return;
    if (nextTarget.kind === "recheck") {
      jumpToSection("research-recheck-wrap", "research-recheck");
    } else if (nextTarget.kind === "diagnosis") {
      setDiagnosisOpenOverride(true);
      jumpToSection("research-diagnosis-wrap", "research-diagnosis");
    } else if (nextTarget.kind === "stage") {
      setOpenStageOverride(nextTarget.stage);
      jumpToSection(
        `research-stage-row-${nextTarget.stage}`,
        `research-stage-${nextTarget.stage}`,
      );
    } else if (nextTarget.kind === "conclusion") {
      setConclusionOpenOverride(true);
      jumpToSection("research-conclusion-wrap", "research-conclusion");
    } else if (nextTarget.kind === "decision") {
      setDecisionOpenOverride(true);
      jumpToSection("research-decision-wrap");
    } else {
      jumpToSection("research-generation-wrap");
    }
  };

  return (
    <div>
      <button
        type="button"
        onClick={props.onBack}
        aria-label={props.backLabel}
        className="fixed bottom-safe-offset-4 left-4 z-20 min-h-11 rounded-full bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] shadow-lg"
      >
        ← {props.backLabel}
      </button>
      {workspace.isPending && <p className="text-sm text-[var(--dim)]">載入調研…</p>}
      {data && !s && (
        <p className="text-sm leading-6">找不到這筆調研紀錄，請回調研總覽重新開啟。</p>
      )}
      {s && data && (
        <div className="pb-16">
          {/* Sticky header: company, learning progress, next step. */}
          <header className="sticky top-2 z-10 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 shadow-sm">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="num text-xl font-bold">{s.code}</span>
              <span className="text-lg font-semibold">{s.name}</span>
              <ResearchBadge state={s} />
              <span className="ml-auto text-xs text-[var(--dim)]">
                研究工具，不是買賣建議
              </span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <span className="shrink-0 text-sm font-semibold">學習進度</span>
              <span className="flex-1">
                <LearningProgress score={s.completenessScore} />
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p className="min-w-0 flex-1 text-sm font-semibold leading-6">
                {nextLabel}
              </p>
              {nextTarget && (
                <button
                  type="button"
                  onClick={goNext}
                  aria-label="前往下一步"
                  className="min-h-11 shrink-0 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)]"
                >
                  前往
                </button>
              )}
            </div>
            {(s.industryPrimary || props.featuredInfo) && (
              <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
                {s.industryPrimary}
                {s.industrySecondary.length > 0 &&
                  `・${s.industrySecondary.join("、")}`}
                {props.featuredInfo &&
                  `${s.industryPrimary ? "・" : ""}精選 ${props.featuredInfo.grade ?? "—"} 級${
                    props.featuredInfo.score !== null
                      ? `・${props.featuredInfo.score.toFixed(1)} 分`
                      : ""
                  }`}
              </p>
            )}
            <div className="mt-2">
              <ExportPdfButton
                label="導出調研 PDF"
                ariaLabel={`導出 ${s.code} ${s.name} 調研報告 PDF`}
                build={() => buildResearchPdfSpec(data)}
              />
            </div>
          </header>

          {notice && (
            <p
              className={`mt-2 rounded-lg p-2 text-sm leading-6 ${
                noticeError
                  ? "bg-[var(--down-bg)] text-[var(--down)]"
                  : "bg-[var(--teal-bg)] text-[var(--teal)]"
              }`}
            >
              {notice}
            </p>
          )}
          {!readOnly && (
            <InfoDetails label="怎麼繼續">
              <p>
                在一般對話告訴 Muse「繼續調研 {s.code} 第 {s.currentStage}{" "}
                階」走背景卡；本頁填短答送出，由 Muse 評分，不用自己評分。
              </p>
            </InfoDetails>
          )}
          {industryPending && (
            <IndustryClassifyCard
              key={`industry-${s.id}-${s.industryPrimary}`}
              session={s}
              onNotice={onNotice}
            />
          )}

          <nav aria-label="五階進度" className="mt-3 grid grid-cols-5 gap-1">
            {data.stages.map((st) => {
              const meta =
                STAGE_STATE_META[st.state] ?? STAGE_STATE_META.not_started;
              const isOpen = openStage === st.stage;
              return (
                <button
                  key={st.stage}
                  type="button"
                  aria-expanded={isOpen}
                  aria-label={`第 ${st.stage} 階 ${st.name}，${meta?.label ?? ""}${isOpen ? "，已展開" : "，點開"}`}
                  onClick={() => {
                    setOpenStageOverride(st.stage);
                    jumpToSection(
                      `research-stage-row-${st.stage}`,
                      `research-stage-${st.stage}`,
                    );
                  }}
                  className={`min-h-11 cursor-pointer rounded-lg px-1 py-1 text-center text-xs font-semibold active:opacity-70 ${meta?.cls ?? ""} ${
                    isOpen ? "ring-2 ring-[var(--teal)]" : ""
                  }`}
                >
                  {st.stage}. {st.name}
                  <span className="block font-normal">
                    {st.retestScore !== null
                      ? `補考 ${st.retestScore} 分`
                      : st.checkpointScore !== null
                        ? `${st.checkpointScore} 分`
                        : (meta?.label ?? "")}
                  </span>
                </button>
              );
            })}
          </nav>

          {/* Decision stays right under the stage bar; the form collapses. */}
          <div id="research-decision-wrap" className="scroll-mt-44">
            <DecisionCard
              key={`decision-${s.id}-${s.decision ?? ""}-${s.decidedAt ?? ""}`}
              session={s}
              summaries={data.decisionSummaries}
              open={decisionOpen}
              onToggleOpen={() => setDecisionOpenOverride(!decisionOpen)}
              onNotice={onNotice}
              onOpenSession={props.onOpenSession}
            />
          </div>

          {data.rechecks.length > 0 && (
            <div id="research-recheck-wrap" className="scroll-mt-44">
              <RecheckSection
                rechecks={data.rechecks}
                code={s.code}
                highlighted={highlightedSection === "research-recheck"}
                onNotice={onNotice}
                onGuideDecision={() => {
                  setDecisionOpenOverride(true);
                  jumpToSection("research-decision-wrap");
                }}
              />
            </div>
          )}

          <div id="research-diagnosis-wrap" className="scroll-mt-44">
            <DiagnosisCard
              key={`diagnosis-${s.id}`}
              session={s}
              followups={data.followups}
              readOnly={readOnly}
              highlighted={highlightedSection === "research-diagnosis"}
              open={diagnosisOpen}
              onToggleOpen={() => setDiagnosisOpenOverride(!diagnosisOpen)}
              onNotice={onNotice}
            />
          </div>

          {showGeneration && (
            <div id="research-generation-wrap" className="scroll-mt-44">
              <GenerationPanel
                session={s}
                readOnly={readOnly}
                onNotice={onNotice}
              />
            </div>
          )}

          {/* Five stages, one expanded at a time; others are one-line rows. */}
          <section aria-label="五階" className="mt-3">
            <h3 className="text-base font-bold">五階</h3>
            {data.stages.map((st) => {
              const meta =
                STAGE_STATE_META[st.state] ?? STAGE_STATE_META.not_started;
              const isOpen = openStage === st.stage;
              const stagePendingFu = data.followups.filter(
                (f) =>
                  (f.targetKey === `checkpoint:${st.stage}` ||
                    f.targetKey === `retest:${st.stage}`) &&
                  f.status === "pending_answer",
              ).length;
              return (
                <div
                  key={`stage-${s.id}-${st.stage}`}
                  id={`research-stage-row-${st.stage}`}
                  className="scroll-mt-44"
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-label={`${isOpen ? "收合" : "展開"}第 ${st.stage} 階 ${st.name}`}
                    onClick={() =>
                      setOpenStageOverride(isOpen ? 0 : st.stage)
                    }
                    className="mt-2 flex min-h-11 w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-left"
                  >
                    <span className="text-sm font-bold">
                      第 {st.stage} 階・{st.name}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-xs font-semibold ${meta?.cls ?? ""}`}
                    >
                      {meta?.label}
                      {st.checkpointScore !== null &&
                        `・${st.checkpointScore} 分`}
                      {st.retestScore !== null &&
                        `・補考 ${st.retestScore} 分`}
                    </span>
                    {stagePendingFu > 0 && (
                      <span className="rounded bg-[var(--amber-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--amber)]">
                        有追問待答
                      </span>
                    )}
                    <span className="ml-auto text-sm font-semibold text-[var(--dim)]">
                      {isOpen ? "收合" : "展開"}
                    </span>
                  </button>
                  <div hidden={!isOpen}>
                    <StageCard
                      sessionId={s.id}
                      stage={st}
                      followups={data.followups}
                      readOnly={readOnly}
                      generationStatus={s.generation.status}
                      highlighted={
                        highlightedSection === `research-stage-${st.stage}`
                      }
                      onNotice={onNotice}
                    />
                    {data.divergence
                      .filter((d) => d.stage === st.stage)
                      .map((d) => (
                        <DivergenceCard
                          key={d.axisId}
                          sessionId={s.id}
                          item={d}
                          onNotice={onNotice}
                        />
                      ))}
                  </div>
                </div>
              );
            })}
          </section>

          <div id="research-conclusion-wrap" className="scroll-mt-44">
            <ConclusionCard
              key={`conclusion-${s.id}`}
              session={s}
              conclusion={data.conclusion}
              followups={data.followups}
              correctedBasisCount={correctedBasisCount}
              readOnly={readOnly}
              highlighted={highlightedSection === "research-conclusion"}
              open={conclusionOpen}
              onToggleOpen={() => setConclusionOpenOverride(!conclusionOpen)}
              onNotice={onNotice}
            />
          </div>

          {!industryPending && (
            <IndustryClassifyCard
              key={`industry-${s.id}-${s.industryPrimary}`}
              session={s}
              onNotice={onNotice}
            />
          )}

          <details className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
            <summary className="min-h-11 cursor-pointer text-sm font-semibold text-[var(--down)]">
              刪除調研紀錄
            </summary>
            <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
              永久移除這一檔的調研紀錄，無法復原；共享背景與追蹤清單不受影響。只是暫停請用決策區的封存。
            </p>
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              aria-label={`刪除 ${s.code} ${s.name} 調研紀錄`}
              className={`${dangerGhostBtn} mt-2 w-full`}
            >
              刪除調研紀錄…
            </button>
          </details>
          {confirmingDelete && (
            <DeleteResearchDialog
              session={s}
              onCancel={() => setConfirmingDelete(false)}
              onDeleted={(message) => {
                setConfirmingDelete(false);
                if (props.onDeleted) {
                  props.onDeleted(message);
                } else {
                  props.onBack();
                }
              }}
            />
          )}
          <p className="mt-3 text-sm leading-6 text-[var(--dim)]">
            研究學習紀錄，不是買賣建議；不推定持有 {s.code}。
          </p>
        </div>
      )}
    </div>
  );
}
