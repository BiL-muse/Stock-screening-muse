// 加入母體第一步（加入母體綁定回傳提案 §5）：加入追蹤／開新調研
// 確認後，先呼叫 joinUniverse 加入母體取得分析報告，ready 才接續
// 原流程（startStockAnalysis／startResearch）；pending 顯示
// 「分析報告產出中」並每約 15 秒 checkUniverseJoin 輪詢，ready 後
// 自動接續；needs_consent 引導開啟同步同意；failed 可重試（重呼叫
// joinUniverse）。等待期間不建立半成品追蹤／調研。既有追蹤重新
// 點評、既有調研開啟不走此流程（呼叫端直接接續原流程）。
// 參考資料原文不經 joinUniverse 傳送，只傳 code/name/market/purpose。

import { useEffect, useRef, useState } from "react";
import {
  api,
  type UniverseJoinPurpose,
  type UniverseJoinResult,
} from "./api";
import { requestSyncConsent } from "./Sync";

export interface UniverseJoinStock {
  code: string;
  name: string;
  market: "US" | "TW";
}

export type UniverseJoinPhase =
  | "idle"
  | "joining"
  | "pending"
  | "needs_consent"
  | "failed";

export interface UniverseJoinGate<T> {
  phase: UniverseJoinPhase;
  message: string;
  stock: UniverseJoinStock | null;
  /** joining 或 pending（輪詢中）：呼叫端應停用確認按鈕。 */
  busy: boolean;
  /** 確認加入／開調研時呼叫；ready 後以 payload 接續原流程。 */
  begin: (stock: UniverseJoinStock, payload: T) => void;
  /** 失敗後重試：重呼叫 joinUniverse（同一標的與 payload）。 */
  retry: () => void;
  /** 取消等待／關閉確認框：停止輪詢，不建立半成品。 */
  reset: () => void;
}

const POLL_MS = 15_000;
// pending 輪詢上限：逾時停止並轉 failed 供重試，避免確認框無限等待。
const MAX_POLL_DURATION_MS = 30 * 60_000;
// checkUniverseJoin 暫時性網路錯誤的退避上限；狀態 failed 仍立即停止。
const MAX_POLL_BACKOFF_MS = 60_000;
const MAX_POLL_ERRORS = 3;

export function useUniverseJoinGate<T>(
  purpose: UniverseJoinPurpose,
  onReady: (payload: T) => void,
): UniverseJoinGate<T> {
  const [phase, setPhase] = useState<UniverseJoinPhase>("idle");
  const [message, setMessage] = useState("");
  const [stock, setStock] = useState<UniverseJoinStock | null>(null);
  const payloadRef = useRef<{ value: T } | null>(null);
  const stockRef = useRef<UniverseJoinStock | null>(null);
  // 世代計數：reset／新 begin 後，舊的非同步回覆一律忽略，避免關閉
  // 確認框後還自動接續建立。
  const generationRef = useRef(0);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  const applyResult = (gen: number, r: UniverseJoinResult) => {
    if (gen !== generationRef.current) return;
    setMessage(r.message ?? "");
    if (r.status === "ready") {
      const payload = payloadRef.current;
      generationRef.current += 1;
      setPhase("idle");
      setMessage("");
      setStock(null);
      stockRef.current = null;
      payloadRef.current = null;
      if (payload !== null) onReadyRef.current(payload.value);
    } else if (r.status === "pending") {
      setPhase("pending");
    } else if (r.status === "needs_consent") {
      setPhase("needs_consent");
    } else {
      setPhase("failed");
    }
  };

  const callJoin = (gen: number, s: UniverseJoinStock) => {
    setPhase("joining");
    api
      .joinUniverse({
        code: s.code,
        name: s.name,
        market: s.market,
        purpose,
      })
      .then((r) => applyResult(gen, r))
      .catch((e: unknown) => {
        if (gen !== generationRef.current) return;
        setPhase("failed");
        setMessage(
          e instanceof Error
            ? e.message
            : "取得分析報告失敗，請再試一次。",
        );
      });
  };

  const begin = (s: UniverseJoinStock, payload: T) => {
    if (phase === "joining" || phase === "pending") return;
    generationRef.current += 1;
    const gen = generationRef.current;
    stockRef.current = s;
    payloadRef.current = { value: payload };
    setStock(s);
    setMessage("");
    callJoin(gen, s);
  };

  const retry = () => {
    const s = stockRef.current;
    if (!s || phase === "joining" || phase === "pending") return;
    generationRef.current += 1;
    const gen = generationRef.current;
    setMessage("");
    callJoin(gen, s);
  };

  const reset = () => {
    generationRef.current += 1;
    stockRef.current = null;
    payloadRef.current = null;
    setStock(null);
    setPhase("idle");
    setMessage("");
  };

  // pending 輪詢：每約 15 秒 checkUniverseJoin，ready 自動接續原
  // 流程；needs_consent／failed 停止輪詢並顯示對應狀態。暫時性
  // 網路錯誤以退避重試，整體等待逾上限則轉 failed 供重試。
  useEffect(() => {
    if (phase !== "pending") return;
    const gen = generationRef.current;
    const startedAt = Date.now();
    let timer: number | null = null;
    let consecutiveErrors = 0;
    let cancelled = false;

    const schedule = (delayMs: number) => {
      if (cancelled || gen !== generationRef.current) return;
      timer = window.setTimeout(poll, delayMs);
    };

    const poll = () => {
      const s = stockRef.current;
      if (cancelled || gen !== generationRef.current || !s) return;
      if (Date.now() - startedAt >= MAX_POLL_DURATION_MS) {
        setPhase("failed");
        setMessage("分析報告產出等待逾時，請重試確認狀態。");
        return;
      }
      api
        .checkUniverseJoin({ code: s.code, market: s.market })
        .then((r) => {
          if (cancelled || gen !== generationRef.current) return;
          consecutiveErrors = 0;
          applyResult(gen, r);
          if (r.status === "pending") schedule(POLL_MS);
        })
        .catch((e: unknown) => {
          if (cancelled || gen !== generationRef.current) return;
          consecutiveErrors += 1;
          if (consecutiveErrors > MAX_POLL_ERRORS) {
            setPhase("failed");
            setMessage(
              e instanceof Error
                ? e.message
                : "確認分析報告狀態失敗，請重試。",
            );
            return;
          }
          schedule(
            Math.min(
              POLL_MS * 2 ** (consecutiveErrors - 1),
              MAX_POLL_BACKOFF_MS,
            ),
          );
        });
    };

    schedule(POLL_MS);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
    // applyResult 只讀 refs 與 setState，世代由 gen 固定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  return {
    phase,
    message,
    stock,
    busy: phase === "joining" || phase === "pending",
    begin,
    retry,
    reset,
  };
}

/** 加入母體狀態列：產出中／需同意／失敗重試，idle 時不顯示。 */
export function UniverseJoinStatus<T>(props: {
  gate: UniverseJoinGate<T>;
}) {
  const { gate } = props;
  if (gate.phase === "idle") return null;
  const label = gate.stock
    ? `${gate.stock.code} ${gate.stock.name}`
    : "此個股";
  if (gate.phase === "joining" || gate.phase === "pending") {
    return (
      <div
        role="status"
        className="mt-3 rounded-lg bg-[var(--teal-bg)] px-3 py-2 text-sm leading-6 text-[var(--teal)]"
      >
        <p className="font-semibold">
          {gate.phase === "joining"
            ? `第一步：${label} 取得分析報告中…`
            : `${label} 分析報告產出中…`}
        </p>
        {gate.message && <p>{gate.message}</p>}
        <p>
          報告完成後會自動接續下一步（每約 15
          秒自動確認）；等待期間不會建立半成品追蹤／調研。
        </p>
        <button
          type="button"
          onClick={gate.reset}
          className="mt-1 font-medium underline"
        >
          取消等待
        </button>
      </div>
    );
  }
  if (gate.phase === "needs_consent") {
    return (
      <div
        role="alert"
        className="mt-3 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]"
      >
        <p className="font-semibold">
          {label} 取得分析報告前，需先同意資料同步。
        </p>
        {gate.message && <p>{gate.message}</p>}
        <p>
          請開啟同步同意，同意後再重新確認加入；未同意期間無法新增追蹤/調研。
        </p>
        <button
          type="button"
          onClick={requestSyncConsent}
          className="mt-1 font-semibold underline"
        >
          開啟同步同意
        </button>
      </div>
    );
  }
  return (
    <div
      role="alert"
      className="mt-3 rounded-lg bg-[var(--amber-bg)] px-3 py-2 text-sm leading-6 text-[var(--amber)]"
    >
      <p className="font-semibold">{label} 取得分析報告未完成。</p>
      {gate.message && <p>{gate.message}</p>}
      <p>尚未建立追蹤／調研，可重試取得分析報告。</p>
      <button
        type="button"
        onClick={gate.retry}
        className="mt-1 font-semibold underline"
      >
        重試取得報告
      </button>
    </div>
  );
}
