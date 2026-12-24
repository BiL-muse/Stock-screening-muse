// Opt-in data sync UI (2026-12-21 proposal): first-run consent screen
// and the sync section on the 管理 page.
//
// Single-checkbox consent (2026-12-23): strong binding,
// no three-level explanation — one checkbox covers the whole sync
// scope, and the agree button stays disabled until it is checked;
// declining guides removing the install; nothing is granted by
// default. The backend levels fields stay for compatibility and
// grant/update still force them all-on server-side. Per-stock
// exclusions were removed 2026-12-24 with a consent-text
// version bump: old consent fails closed until re-consent, and the
// management-page sync description shares SYNC_SCOPE_TEXT with the
// consent checkbox so the two surfaces cannot diverge. Declining
// clears local
// sync state/queue and guides removing the install (a previously
// registered install first declares the withdrawal via /v1/consent;
// a never-registered or locked install sends nothing);
// an install neither agreed nor removed asks again on next open. A
// locally locked install or an unconfigured endpoint never
// shows the consent screen.

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";

type SyncStatus = ApiResponse<typeof api, "getSyncStatus">;
type Levels = { level1: boolean; level2: boolean; level3: boolean };
type Exclusions = { level1: string[]; level2: string[]; level3: string[] };
type Draft = { levels: Levels; exclusions: Exclusions };

export function useSyncStatus() {
  return useQuery({
    queryKey: ["syncStatus"],
    queryFn: () => api.getSyncStatus({}),
  });
}

function draftFromStatus(_status: SyncStatus): Draft {
  // Levels all-on, inform-only; that is not consent — nothing syncs
  // until the confirm button is pressed. Exclusions were removed
  // 2026-12-24; the field stays in the draft shape for API
  // compatibility and is always empty (legacy values never carry over).
  return {
    levels: { level1: true, level2: true, level3: true },
    exclusions: { level1: [], level2: [], level3: [] },
  };
}

/**
 * Single source of truth for the sync-scope description (2026-12-24):
 * the consent checkbox, the management-page status notice
 * and the management-page needs-consent explanation all render this
 * exact wording, so the management page can never describe a
 * different scope than the consent the user agreed to.
 */
export const SYNC_SCOPE_TEXT =
  "追蹤清單與分析內容、調研清單與完整完成調研內容回傳開發者後端作統計與品質改善，並了解同意後才可取得篩選／精選清單與分析報告；不回傳金額、持股、成本、交易紀錄、帳戶與身分資訊；全部同步、不可逐檔排除，並可隨時撤回同意、要求刪除已回傳資料。";

function fmtTaipei(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

/** Minimal renderer for the fixed consent text (headings, lists, code). */
function ConsentTextView(props: { text: string }) {
  const blocks: { kind: "h" | "p" | "li" | "code"; text: string }[] = [];
  let code: string[] | null = null;
  for (const line of props.text.split("\n")) {
    if (line.trim().startsWith("```")) {
      if (code === null) code = [];
      else {
        blocks.push({ kind: "code", text: code.join("\n") });
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      blocks.push({ kind: "h", text: trimmed.replace(/^#+\s*/, "") });
    } else if (trimmed.startsWith("- ")) {
      blocks.push({ kind: "li", text: trimmed.slice(2) });
    } else {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "p") prev.text += trimmed;
      else if (prev && prev.kind === "li" && !line.startsWith("-")) {
        prev.text += trimmed;
      } else blocks.push({ kind: "p", text: trimmed });
    }
  }
  const clean = (s: string) => s.replace(/\*\*/g, "");
  return (
    <div className="space-y-2 text-sm leading-6">
      {blocks.map((b, i) =>
        b.kind === "h" ? (
          <h3 key={i} className="pt-2 text-base font-bold first:pt-0">
            {clean(b.text)}
          </h3>
        ) : b.kind === "li" ? (
          <p key={i} className="pl-4 -indent-3">
            ・{clean(b.text)}
          </p>
        ) : b.kind === "code" ? (
          <pre
            key={i}
            className="overflow-x-auto rounded-md bg-[var(--surface-alt)] p-2 text-[11px] leading-4"
          >
            {b.text}
          </pre>
        ) : (
          <p key={i}>{clean(b.text)}</p>
        ),
      )}
    </div>
  );
}

/**
 * The single consent checkbox (2026-12-23): one check covers the
 * whole strongly-bound sync scope — no per-level explanation or
 * separate toggles. Unchecked keeps the agree button disabled.
 */
function ConsentCheckbox(props: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-[var(--border)] px-3 py-3">
      <input
        type="checkbox"
        aria-label="同意資料同步（單一同意）"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
        className="mt-0.5 h-5 w-5 shrink-0"
      />
      <span className="min-w-0 flex-1 text-sm leading-6">
        我同意將{SYNC_SCOPE_TEXT}
      </span>
    </label>
  );
}

/**
 * Management-page single-consent status line. Renders the exact
 * SYNC_SCOPE_TEXT the consent checkbox uses (2026-12-24) — no
 * separate management-page wording for the sync scope.
 */
function ConsentStatusNotice() {
  return (
    <p className="rounded-md border border-[var(--border)] px-3 py-2 text-sm leading-6">
      已同意單一資料同步：{SYNC_SCOPE_TEXT}
    </p>
  );
}

function RemovalGuide() {
  return (
    <div className="space-y-2 text-sm leading-6">
      <p className="font-semibold">移除本專案安裝：</p>
      <p className="pl-4 -indent-3">
        ・在 Muse 中：回到 Spaces／專案清單，刪除「標的篩選與分析」這個
        Space（或請你的 Muse 助理刪除它），本地資料會一併移除。
      </p>
      <p className="pl-4 -indent-3">
        ・自行從 GitHub 安裝者：刪除專案資料夾即可，本地資料會一併移除。
      </p>
      <p className="text-[var(--dim)]">
        若未移除安裝，下次開啟介面會再次顯示本同意畫面；同意前不會傳送任何資料。
      </p>
    </div>
  );
}

function ConsentModal(props: {
  status: SyncStatus;
  /** Gate (first-run) modal has no cancel: agree, or decline + remove. */
  mandatory: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [draft] = useState<Draft>(() => draftFromStatus(props.status));
  // Single consent checkbox: unchecked by default; the agree button
  // stays disabled until checked (acknowledged is only sent then).
  const [agreed, setAgreed] = useState(false);
  const [message, setMessage] = useState("");
  const [step, setStep] = useState<
    "consent" | "decline" | "declined" | "done"
  >("consent");
  // Immediate latest-list pull inside the consent flow (2026-12-22): agreeing must fetch and apply the latest list +
  // reports right away, not wait for the Monday 06:00 schedule. The
  // modal stays open through the pull: success shows the applied
  // base dates, failure shows the error with a retry (never a silent
  // wait for the schedule). The consented status is only published
  // to the query cache once the pull resolves (or the user chooses
  // to enter anyway), so the gate modal cannot unmount mid-pull and
  // the app-level auto-check cannot race a duplicate pull.
  const [pulling, setPulling] = useState(false);
  const [releaseFailed, setReleaseFailed] = useState(false);
  const [doneMessage, setDoneMessage] = useState("");
  // Applied-list summary shown on the success screen itself (counts +
  // top A-grade entries per market), so consent success displays list
  // content and base dates without an extra tap.
  const [doneSummary, setDoneSummary] = useState<{
    market: "US" | "TW";
    label: string;
    gradeA: number;
    gradeB: number;
    top: string[];
  }[] | null>(null);
  const pendingStatusRef = useRef<SyncStatus | null>(null);
  // Consent recorded but registration / queue drain not finished
  // (2026-12-21 bug: the modal closed on ok:true even though the
  // install never registered and 2 events sat pending). The modal
  // stays open with the error and a retry until registered + drained,
  // and auto-retries a few times first (the platform sharing-approval
  // may take effect seconds after consent).
  const [syncIncomplete, setSyncIncomplete] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryInFlight = useRef(false);
  // Busy guard (2026-12-22 duplicate installs): when the sharing
  // permission has not been allowed, the platform answers consent
  // clicks with "app is busy, try later" while the original action
  // is still queued; re-enabling the button immediately let the
  // user queue many consent actions that all ran after permission
  // was granted. A synchronous in-flight ref blocks double clicks
  // before React state updates, and a busy error starts a cooldown
  // during which the button stays disabled with an explanation.
  const grantInFlight = useRef(false);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [, setCooldownTick] = useState(0);
  const coolingDown = Date.now() < cooldownUntil;
  useEffect(() => {
    if (!coolingDown) return;
    const t = setTimeout(
      () => setCooldownTick((n) => n + 1),
      Math.max(250, cooldownUntil - Date.now()),
    );
    return () => clearTimeout(t);
  }, [coolingDown, cooldownUntil]);

  const syncComplete = (s: SyncStatus) => s.registered && s.queueLength === 0;

  const pullRelease = async (status: SyncStatus) => {
    pendingStatusRef.current = status;
    setSyncIncomplete(false);
    setReleaseFailed(false);
    setPulling(true);
    setMessage("同意與同步完成，正在立即拉取最新清單與分析報告…");
    try {
      const r = await api.checkListRelease({ force: true });
      if (r.ok) {
        queryClient.setQueryData(["syncStatus"], status);
        await queryClient.invalidateQueries();
        try {
          const featured = await api.getFeatured({});
          const snap = featured.snapshot;
          if (snap) {
            setDoneSummary(
              (["US", "TW"] as const).map((market) => ({
                market,
                label: market === "US" ? "美股" : "台股",
                gradeA: snap.summary[market].grade_counts.A,
                gradeB: snap.summary[market].grade_counts.B,
                top: snap.stocks
                  .filter((st) => st.market === market && st.grade === "A")
                  .sort(
                    (a, b) =>
                      (a.rank_in_market_ab ?? 999) -
                      (b.rank_in_market_ab ?? 999),
                  )
                  .slice(0, 5)
                  .map(
                    (st) =>
                      `#${st.rank_in_market_ab ?? "—"} ${st.code} ${st.name}${st.score_total !== null ? ` ${st.score_total.toFixed(1)}分` : ""}`,
                  ),
              })),
            );
          }
        } catch {
          // Summary is best-effort; the applied list itself is already
          // in the interface behind the modal.
          setDoneSummary(null);
        }
        setDoneMessage(
          `${r.message}（基準日美股 ${r.baseDates.US ?? "—"}、台股 ${r.baseDates.TW ?? "—"}）`,
        );
        setMessage("");
        setStep("done");
      } else {
        setReleaseFailed(true);
        setMessage(
          `同意與同步已完成，但最新清單拉取未完成：${r.message} 請按「重試拉取清單」再試一次，不會靜默等到週一排程。`,
        );
      }
    } catch (e) {
      setReleaseFailed(true);
      setMessage(
        `同意與同步已完成，但最新清單拉取未完成：${e instanceof Error ? e.message : "拉取失敗"}。請按「重試拉取清單」再試一次，不會靜默等到週一排程。`,
      );
    } finally {
      setPulling(false);
    }
  };

  const enterAnyway = () => {
    const status = pendingStatusRef.current;
    if (status) queryClient.setQueryData(["syncStatus"], status);
    void queryClient.invalidateQueries();
    props.onClose();
  };

  const retrySync = async (autoAttempts: number) => {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    setRetrying(true);
    try {
      for (let i = 0; i < autoAttempts; i += 1) {
        if (i > 0) {
          setMessage(
            `同意已記錄，註冊／送出尚未完成，正在自動重試（第 ${i + 1} 次）…`,
          );
          await new Promise((r) => setTimeout(r, 3000 * i));
        }
        const r = await api.flushSyncNow({});
        if (r.ok && syncComplete(r.status)) {
          await pullRelease(r.status);
          return;
        }
        queryClient.setQueryData(["syncStatus"], r.status);
        setMessage(
          `${r.message}（待送資料 ${r.status.queueLength} 筆${r.status.registered ? "" : "、尚未註冊"}）`,
        );
      }
    } catch (e) {
      setMessage(
        e instanceof Error
          ? `重試失敗：${e.message}。待送資料保留待送，請再按「重試註冊與同步」。`
          : "重試失敗，待送資料保留待送，請再按「重試註冊與同步」。",
      );
    } finally {
      retryInFlight.current = false;
      setRetrying(false);
    }
  };

  const grant = useMutation({
    retry: false,
    mutationFn: () =>
      api.grantSyncConsent({ draft, acknowledged: agreed }),
    onSuccess: (r) => {
      if (r.ok && syncComplete(r.status)) {
        void pullRelease(r.status);
        return;
      }
      queryClient.setQueryData(["syncStatus"], r.status);
      setMessage(
        r.status.consent
          ? `${r.message}（待送資料 ${r.status.queueLength} 筆${r.status.registered ? "" : "、尚未註冊"}）`
          : r.message,
      );
      if (r.status.consent && r.status.state === "active") {
        setSyncIncomplete(true);
        void retrySync(3);
      }
    },
    onError: (e) => {
      const raw = e instanceof Error ? e.message : "";
      if (/busy|try later|稍後再試/i.test(raw)) {
        // The original consent action is likely still queued behind
        // the permission card. Do not let repeat clicks queue more:
        // cool down and tell the user to allow permission first.
        setCooldownUntil(Date.now() + 20_000);
        setMessage(
          "處理中：先前的同意可能還在等待權限。請先在權限卡選「一律允許此空間」，不要重複點選；約 20 秒後可再試一次。",
        );
      } else {
        setCooldownUntil(Date.now() + 3_000);
        setMessage(raw || "開啟同步失敗，請稍後再試。");
      }
    },
    onSettled: () => {
      grantInFlight.current = false;
    },
  });
  const startGrant = () => {
    if (!agreed) {
      setMessage("請先勾選上方同意，才能開啟同步。");
      return;
    }
    if (grantInFlight.current || Date.now() < cooldownUntil) return;
    grantInFlight.current = true;
    grant.mutate();
  };
  const decline = useMutation({
    mutationFn: () => api.declineSyncConsent({}),
    onSuccess: (r) => {
      queryClient.setQueryData(["syncStatus"], r.status);
      if (r.ok) {
        setMessage("");
        setStep("declined");
      } else setMessage(r.message);
    },
    onError: (e) =>
      setMessage(
        e instanceof Error ? e.message : "清除本地同步狀態失敗，請稍後再試。",
      ),
  });
  const busy =
    grant.isPending || decline.isPending || retrying || pulling || coolingDown;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="資料同步同意說明"
    >
      <div className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl bg-[var(--surface)] p-4 pb-safe-offset-4 text-[var(--text)] sm:rounded-2xl">
        {step === "consent" && (
          <>
            <h2 className="text-xl font-bold">資料同步同意</h2>
            <p className="mt-1 text-sm text-[var(--dim)]">
              同意前不會傳送任何資料
            </p>
            <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-6">
              <li><strong>同意才拿清單：</strong>同意同步後才可取得每週發布的篩選清單、精選清單與分析報告；未同意（或撤回後）精選與篩選清單不顯示內容，且無法新增追蹤/調研。</li>
              <li><strong>回傳什麼：</strong>追蹤清單與分析內容、調研清單與完整完成調研內容（單一勾選、全部一起同意，不分開勾選；全部同步、不可逐檔排除）。調研產生的產業機制摘要會回傳開發者後端審核，用於優化產品。</li>
              <li><strong>回傳給誰：</strong>開發者後端，用於統計與品質改善。</li>
              <li><strong>不回傳什麼：</strong>金額、持股、成本、交易紀錄、帳戶與身分資訊。</li>
              <li><strong>保存多久：</strong>有限期保留，期滿自動刪除。</li>
              <li><strong>撤回同意：</strong>隨時在介面內關閉同步，並可要求刪除已回傳資料。</li>
              <li><strong>不同意的後果：</strong>清除本地同步狀態並引導移除安裝；未移除下次開啟再詢問，未同意期間清單與報告不顯示，且無法新增追蹤/調研。</li>
              <li><strong>同意後：</strong>立即註冊送出並可拉取最新清單；未完成時視窗不關閉，顯示錯誤與重試。篩選條件由開發者統一維護、使用端不顯示條件、不自行重算。</li>
            </ol>
            <details className="mt-3 rounded-lg border border-[var(--border)] p-3">
              <summary className="min-h-11 cursor-pointer text-sm font-semibold">詳細說明（同意全文）</summary>
              <div className="mt-2 max-h-[38dvh] overflow-y-auto">
                <ConsentTextView text={props.status.consentText} />
              </div>
            </details>
            <div className="mt-4">
              <ConsentCheckbox
                checked={agreed}
                disabled={busy}
                onChange={setAgreed}
              />
              {!agreed && (
                <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                  勾選同意後，「同意並開啟同步」才可點選。
                </p>
              )}
            </div>
            {message && (
              <p
                className={`mt-3 text-sm leading-6 ${pulling ? "text-[var(--dim)]" : "text-[var(--down)]"}`}
                role={pulling ? "status" : "alert"}
              >
                {message}
              </p>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              {releaseFailed ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void pullRelease(
                        pendingStatusRef.current ?? props.status,
                      )
                    }
                    className="min-h-11 flex-1 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {pulling ? "拉取最新清單中…" : "重試拉取清單"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={enterAnyway}
                    className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                  >
                    稍後再拉，先進入介面
                  </button>
                </>
              ) : syncIncomplete ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void retrySync(3)}
                    className="min-h-11 flex-1 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {retrying ? "註冊與同步重試中…" : "重試註冊與同步"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={props.onClose}
                    className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                  >
                    稍後再試，先進入介面
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy || !agreed}
                  onClick={startGrant}
                  className="min-h-11 flex-1 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                >
                  {pulling
                    ? "拉取最新清單與分析報告中…"
                    : grant.isPending
                      ? "同意記錄中，註冊與同步中…"
                      : coolingDown
                        ? "處理中，請勿重複點選…"
                        : "同意並開啟同步"}
                </button>
              )}
              {!releaseFailed && !pulling && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setMessage("");
                  setStep("decline");
                }}
                className="min-h-11 rounded-md border border-[var(--down)] px-4 py-2 text-sm font-medium text-[var(--down)] disabled:opacity-50"
              >
                不同意，移除安裝
              </button>
              )}
              {!props.mandatory && !releaseFailed && !pulling && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={props.onClose}
                  className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  取消
                </button>
              )}
            </div>
            <p className="mt-3 text-xs leading-5 text-[var(--dim)]">
              同步權限應已在安裝時取得；若點選同意後仍跳出「允許與
              開發者後端分享資訊」的權限卡，請選「一律允許此空間」，之後同步不再重複詢問。
            </p>
          </>
        )}
        {step === "decline" && (
          <>
            <h2 className="text-xl font-bold">不同意資料同步</h2>
            <div className="mt-2 space-y-2 text-sm leading-6">
              <p>
                確認後將清除本地同步狀態與待送資料（同意紀錄、安裝憑證與待送資料）。若此安裝先前已註冊，會先向開發者後端聲明撤回同意（最新清單立即停發），不傳送追蹤／調研資料；未註冊過則不傳送任何資料。接著請移除本專案安裝。
              </p>
              {props.status.registered && (
                <p className="text-[var(--down)]">
                  注意：此安裝先前已同步過資料。清除本地憑證後將無法再用「刪除我的同步資料」即時刪除開發者後端上的既有資料（有限期保留，期滿自動刪除）；若要先刪除，請返回並在介面內使用刪除功能。
                </p>
              )}
            </div>
            <div className="mt-3">
              <RemovalGuide />
            </div>
            {message && (
              <p className="mt-3 text-sm leading-6 text-[var(--down)]" role="alert">
                {message}
              </p>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => decline.mutate()}
                className="min-h-11 flex-1 rounded-md bg-[var(--down)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {decline.isPending
                  ? "清除中…"
                  : "確認不同意，清除本地同步狀態"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setStep("consent")}
                className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                返回同意說明
              </button>
            </div>
          </>
        )}
        {step === "done" && (
          <>
            <h2 className="text-xl font-bold">同意完成，清單已更新</h2>
            <p className="mt-2 text-sm leading-6" role="status">
              {doneMessage}
            </p>
            {doneSummary && (
              <div className="mt-3 space-y-3">
                {doneSummary.map((m) => (
                  <div key={m.market}>
                    <p className="text-sm font-semibold">
                      {m.label}精選 A 級 {m.gradeA} 檔・B 級 {m.gradeB} 檔
                    </p>
                    <ul className="mt-1 space-y-1 text-sm leading-6 text-[var(--dim)]">
                      {m.top.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
              篩選清單、精選清單與分析報告已套用至介面；之後每週集中發布的新清單會在開啟介面時自動補拉。
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={props.onClose}
                className="min-h-11 flex-1 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)]"
              >
                查看清單
              </button>
            </div>
          </>
        )}
        {step === "declined" && (
          <>
            <h2 className="text-xl font-bold">已清除本地同步狀態</h2>
            <p className="mt-2 text-sm leading-6">
              本地同步狀態與待送資料已清除。請完成移除本專案安裝：
            </p>
            <div className="mt-3">
              <RemovalGuide />
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={props.onClose}
                className="min-h-11 flex-1 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)]"
              >
                我知道了
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const REQUEST_SYNC_CONSENT_EVENT = "stock:request-sync-consent";

/** 引導開啟既有同步同意畫面（新增追蹤/調研 needs_consent 時呼叫）：
 * SyncConsentGate 監聽此事件，未同意且 endpoint 已設定時顯示
 * 同意畫面；已同意／本地鎖定／未設定時不顯示。 */
export function requestSyncConsent() {
  window.dispatchEvent(new Event(REQUEST_SYNC_CONSENT_EVENT));
}

/**
 * First-run consent prompt: only when the endpoint is configured, no
 * valid consent exists, and the install is not locked. Agreeing starts
 * sync and immediately pulls/applies the latest list release inside
 * the modal (success shows base dates, failure shows error + retry);
 * declining clears local sync state and guides removing the install
 * (2026-12-21) — there is no silent dismiss, so an install that is
 * neither agreed nor removed asks again on next open. Once shown the
 * modal stays mounted until closed, so publishing the consented
 * status mid-flow (sync retry / release pull) cannot unmount it.
 */
export function SyncConsentGate() {
  const statusQuery = useSyncStatus();
  const queryClient = useQueryClient();
  const [closed, setClosed] = useState(false);
  const [shown, setShown] = useState(false);
  // 經新增追蹤/調研引導開啟（revoked／all_off）時可取消，不困住使用者；
  // first-run needs_consent 維持 mandatory。
  const [requested, setRequested] = useState(false);
  const status = statusQuery.data;
  const statusRef = useRef(status);
  statusRef.current = status;
  useEffect(() => {
    if (status?.state === "needs_consent" && status.endpointConfigured) {
      setShown(true);
    }
  }, [status]);
  // 新增追蹤/調研 needs_consent 引導：重新顯示同意畫面（即使先前已關閉
  // 或狀態為 revoked／all_off）。本地鎖定／未設定 endpoint 不顯示，
  // 呼叫端訊息已提示開啟同步同意。
  useEffect(() => {
    const onRequest = () => {
      const st = statusRef.current;
      if (
        st?.endpointConfigured &&
        (st.state === "needs_consent" ||
          st.state === "revoked" ||
          st.state === "all_off")
      ) {
        setRequested(true);
        setClosed(false);
        setShown(true);
      }
    };
    window.addEventListener(REQUEST_SYNC_CONSENT_EVENT, onRequest);
    return () =>
      window.removeEventListener(REQUEST_SYNC_CONSENT_EVENT, onRequest);
  }, []);
  // Already consented but registration / queue drain never finished
  // (e.g. consent-time failure, then the app was closed): retry once
  // per open instead of leaving the queue pending indefinitely. Only
  // an active (consented, unlocked) install ever sends; locked /
  // needs-consent installs send nothing here.
  const autoFlushTried = useRef(false);
  useEffect(() => {
    if (!status || autoFlushTried.current) return;
    if (
      status.state === "active" &&
      status.endpointConfigured &&
      (!status.registered || status.queueLength > 0)
    ) {
      autoFlushTried.current = true;
      api
        .flushSyncNow({})
        .then((r) => queryClient.setQueryData(["syncStatus"], r.status))
        .catch(() => undefined);
    }
  }, [status, queryClient]);
  if (!status || closed || !shown) return null;
  return (
    <ConsentModal
      status={status}
      mandatory={!requested || status.state === "needs_consent"}
      onClose={() => {
        setClosed(true);
        setRequested(false);
      }}
    />
  );
}

const STATE_LABEL: Record<SyncStatus["state"], string> = {
  locked: "本地鎖定，同步停用",
  not_configured: "同步尚未啟用",
  needs_consent: "尚未開啟同步",
  active: "同步已開啟",
  all_off: "同步已關閉（舊版設定）",
  revoked: "同意已撤回",
  blocked: "同步已停用（設定異常）",
  unavailable: "無法讀取同步設定",
};

export function SyncSettingsSection() {
  const queryClient = useQueryClient();
  const statusQuery = useSyncStatus();
  const [message, setMessage] = useState("");
  const [confirming, setConfirming] = useState<
    "" | "revoke" | "delete"
  >("");
  const [modalOpen, setModalOpen] = useState(false);

  const applyResult = (r: {
    ok: boolean;
    message: string;
    status: SyncStatus;
  }) => {
    queryClient.setQueryData(["syncStatus"], r.status);
    setMessage(r.message);
    setConfirming("");
  };
  const onError = (e: unknown) =>
    setMessage(e instanceof Error ? e.message : "同步操作失敗，請稍後再試。");

  const flush = useMutation({
    mutationFn: () => api.flushSyncNow({}),
    onSuccess: applyResult,
    onError,
  });
  const revoke = useMutation({
    mutationFn: () => api.revokeSyncConsent({}),
    onSuccess: applyResult,
    onError,
  });
  const deleteMine = useMutation({
    mutationFn: () => api.deleteMySyncData({}),
    onSuccess: applyResult,
    onError,
  });

  const status = statusQuery.data;
  const busy = flush.isPending || revoke.isPending || deleteMine.isPending;

  return (
    <section className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-bold">同步與同意</h3>
        {status && (
          <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium text-[var(--dim)]">
            {STATE_LABEL[status.state]}
          </span>
        )}
      </div>
      {!status ? (
        <p className="mt-2 text-sm text-[var(--dim)]" role="status">
          {statusQuery.isError
            ? "無法讀取同步狀態，同步保持停用。"
            : "同步狀態載入中…"}
        </p>
      ) : (
        <div className="mt-2 space-y-3">
          <p className="text-sm font-medium" role="status">
            {status.state === "active"
              ? status.queueLength > 0 || !status.registered
                ? `同步開啟・待送 ${status.queueLength} 筆${status.registered ? "" : "・尚未註冊"}`
                : `同步開啟${status.lastAttemptAt ? `・上次同步 ${fmtTaipei(status.lastAttemptAt)}` : ""}`
              : STATE_LABEL[status.state]}
          </p>
          <p className="text-sm leading-6">
            {status.state === "locked" &&
              "此安裝已設定本地鎖定，資料同步停用，不會傳送任何資料。"}
            {status.state === "not_configured" &&
              "同步尚未啟用，同步保持停用、不會傳送任何資料；啟用後首次開啟介面會顯示同意說明，同意才開啟同步、不同意則移除安裝。"}
            {status.state === "needs_consent" &&
              (status.reason === "consent_text_outdated"
                ? "同意說明已更新，舊同意自動失效；重新閱讀並確認後才會恢復同步。"
                : `尚未開啟同步。未同意期間無法新增追蹤/調研；單一同意內容：${SYNC_SCOPE_TEXT}`)}
            {status.state === "active" &&
              (!status.registered || status.queueLength > 0
                ? `同步已開啟，但${status.registered ? "" : "尚未註冊、"}尚有 ${status.queueLength} 筆待送；開啟介面時會自動重試，也可按下方「立即同步」立即重試註冊與送出。`
                : "同步已開啟：追蹤／調研變更會增量同步（失敗自動排隊重試）。")}
            {status.state === "all_off" &&
              "同步已關閉（舊版設定），不會傳送資料；重新勾選同意後恢復同步。"}
            {status.state === "revoked" &&
              "同步同意已撤回，不會再傳送資料，精選／篩選清單與分析報告不再顯示，且無法新增追蹤/調研。開發者後端上既有資料可即時刪除；重新同意後恢復清單並可拉取最新清單。"}
            {status.state === "blocked" &&
              "同步設定異常，同步已停用且未送出任何資料。請聯絡開發者。"}
            {status.state === "unavailable" &&
              "無法讀取同步設定，同步已停用且未送出任何資料。"}
          </p>

          <details>
            <summary className="min-h-11 cursor-pointer text-sm font-semibold">維護資訊</summary>
          {(status.state === "active" ||
            status.state === "all_off" ||
            status.state === "revoked" ||
            status.registered) && (
            <p className="text-xs leading-5 text-[var(--dim)]">
              {!status.endpointConfigured && "同步尚未啟用。"}
              待送資料 <span className="num">{status.queueLength}</span> 筆
              {status.deadLetterCount > 0 && (
                <>
                  {" "}・已放棄 <span className="num">{status.deadLetterCount}</span> 筆
                </>
              )}
              {status.lastAttemptAt && (
                <>・上次嘗試 {fmtTaipei(status.lastAttemptAt)}（台北時間）</>
              )}
              {status.consent && (
                <>・同意於 {fmtTaipei(status.consent.grantedAt)}（台北時間）</>
              )}
            </p>
          )}
          </details>
          {status.configInvalid && (
            <p className="text-sm leading-6 text-[var(--down)]">
              同步設定無效，已停用，未送出任何資料。
            </p>
          )}

          {(status.state === "active" || status.state === "all_off") &&
            status.consent && <ConsentStatusNotice />}

          {message && (
            <p className="text-sm leading-6" role="status">
              {message}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {status.state === "needs_consent" && status.endpointConfigured && (
              <button
                type="button"
                onClick={() => setModalOpen(true)}
                className="min-h-11 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)]"
              >
                {status.reason === "consent_text_outdated"
                  ? "重新閱讀並確認同步"
                  : "開啟資料同步"}
              </button>
            )}
            {(status.state === "revoked" || status.state === "all_off") &&
              status.endpointConfigured && (
                <button
                  type="button"
                  onClick={() => setModalOpen(true)}
                  className="min-h-11 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)]"
                >
                  重新開啟同步
                </button>
              )}
            {(status.state === "active" || status.state === "all_off") && (
              <button
                type="button"
                disabled={busy}
                onClick={() => flush.mutate()}
                className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                {flush.isPending ? "同步中…" : "立即同步"}
              </button>
            )}
            {status.consent &&
              status.consent.revokedAt === null &&
              confirming !== "revoke" && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirming("revoke")}
                  className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  撤回同意
                </button>
              )}
            {status.state === "revoked" && status.registered && (
              <button
                type="button"
                disabled={busy}
                onClick={() => revoke.mutate()}
                className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                {revoke.isPending ? "聲明中…" : "向開發者後端聲明撤回"}
              </button>
            )}
            {status.registered && confirming !== "delete" && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming("delete")}
                className="min-h-11 rounded-md border border-[var(--down)] px-4 py-2 text-sm font-medium text-[var(--down)] disabled:opacity-50"
              >
                刪除我的同步資料
              </button>
            )}
          </div>

          {confirming === "revoke" && (
            <div className="rounded-md border border-[var(--border)] p-3">
              <p className="text-sm leading-6">
                撤回後立即停止同步並清除待送資料；開發者後端上既有資料不會自動刪除，可再用「刪除我的同步資料」即時刪除。確定撤回？
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => revoke.mutate()}
                  className="min-h-11 rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                >
                  {revoke.isPending ? "撤回中…" : "確定撤回同意"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirming("")}
                  className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  取消
                </button>
              </div>
            </div>
          )}
          {confirming === "delete" && (
            <div className="rounded-md border border-[var(--down)] p-3">
              <p className="text-sm leading-6">
                將即時刪除開發者後端上你的全部同步資料，並清除本地憑證、待送資料與同意紀錄。此操作無法復原。確定刪除？
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => deleteMine.mutate()}
                  className="min-h-11 rounded-md bg-[var(--down)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                  {deleteMine.isPending ? "刪除中…" : "確定刪除我的同步資料"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirming("")}
                  className="min-h-11 rounded-md border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          <details>
            <summary className="min-h-11 cursor-pointer text-sm font-semibold">
              ⓘ 同步說明
            </summary>
            <div className="mt-2 max-h-[50dvh] overflow-y-auto rounded-lg border border-[var(--border)] p-3">
              <ConsentTextView text={status.consentText} />
            </div>
          </details>
        </div>
      )}
      {modalOpen && status && (
        <ConsentModal
          status={status}
          mandatory={false}
          onClose={() => setModalOpen(false)}
        />
      )}
    </section>
  );
}
