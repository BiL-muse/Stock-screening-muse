// Install-time sync permission probe (2026-12-21).
//
// Why: the platform approval card ("allow Muse to share information
// with sync-backend… / create a registration with an online service",
// with an "always allow this space" option) otherwise only appears
// when the user agrees on the consent screen and grantSyncConsent
// POSTs /v1/register. The developer wants that permission obtained during
// installation instead, so consent afterwards registers directly
// without another card.
//
// The probe therefore makes exactly one outbound request to the sync
// backend host — GET /health, no body, no identifiers, no credentials
// — purely so the platform surfaces its approval for this space
// sharing information with that host. It is NOT consent, NOT
// registration, and carries no user data: /health is stateless on the
// backend (returns {ok, service, version}, stores nothing), and this
// module has no write dependency at all, so it cannot record consent,
// create an install id, or queue anything. The pre-consent rule
// "zero data requests" is preserved: the only thing sent is an empty
// health check the installer explicitly triggers, disclosed in the
// install instructions and in the action description.
//
// Fail-closed, same as every sync path: a hand-placed lock:true file
// (the developer's local install), a corrupt / unknown-version lock record, or
// an unconfigured / invalid endpoint all mean the probe sends nothing
// at all and reports probed:false. A fresh install (no lock record)
// or an already-unlocked install proceeds to the health check.

import {
  effectiveLockRaw,
  isValidEndpoint,
  parseLockFile,
  parseSyncState,
} from "./lock";

export interface SyncPermissionProbeDeps {
  /** Resolved sync backend base URL (built-in or local override). */
  endpoint: string;
  /** Local endpoint override present but invalid (fail-closed). */
  configInvalid: boolean;
  /** Hand-placed .sync/sync-lock.json contents; null = no file. */
  fileLockRaw: string | null;
  /** Consent-flow lock record from the space DB; null = none yet. */
  dbLockRaw: string | null;
  /** Persisted client state (space DB); read-only, for reporting. */
  stateRaw: string | null;
  /**
   * The single outbound request: GET the given /health URL with no
   * body and no identifying headers. Injected so tests can prove
   * exactly what leaves the machine (and that locked installs call
   * it zero times).
   */
  fetchHealth: (url: string) => Promise<{ status: number }>;
}

export interface SyncPermissionProbeResult {
  /** True only when the health check reached the backend (HTTP 2xx). */
  ok: boolean;
  /** True when the outbound health request was actually attempted. */
  probed: boolean;
  /** True when any HTTP response came back from the backend host. */
  reachable: boolean;
  httpStatus: number | null;
  /**
   * "" on success; otherwise locked / lock_corrupt /
   * lock_version_unknown / endpoint_invalid / network_error /
   * http_error / unavailable.
   */
  reason: string;
  message: string;
  endpoint: string;
  /** Reporting only: probe never changes these. */
  consentRecorded: boolean;
  registered: boolean;
  queueLength: number;
}

export async function runSyncPermissionProbe(
  deps: SyncPermissionProbeDeps,
): Promise<SyncPermissionProbeResult> {
  const state = parseSyncState(deps.stateRaw);
  const base = {
    endpoint: deps.endpoint,
    consentRecorded: state?.consent != null,
    registered: Boolean(state?.installId),
    queueLength: state?.queue.length ?? 0,
  };
  const notProbed = (
    reason: string,
    message: string,
  ): SyncPermissionProbeResult => ({
    ok: false,
    probed: false,
    reachable: false,
    httpStatus: null,
    reason,
    message,
    ...base,
  });

  // Lock first, exactly like the sync gate: the developer's local lock:true (or
  // a corrupt / unknown lock record) must not send even the empty
  // health check. lock_missing = fresh install awaiting consent —
  // the one case the install-time probe exists for — and an existing
  // lock:false record means consent already happened; both may probe.
  const lock = parseLockFile(
    effectiveLockRaw(deps.fileLockRaw, deps.dbLockRaw),
  );
  if (!lock.ok && lock.reason !== "lock_missing") {
    return notProbed(
      lock.reason,
      "同步鎖定設定損壞或版本不明，權限探測未送出任何請求（fail-closed）。",
    );
  }
  if (lock.ok && lock.lock.lock) {
    return notProbed(
      "locked",
      "此安裝已設定本地鎖定，資料同步停用；權限探測未送出任何請求。",
    );
  }
  if (deps.configInvalid || !isValidEndpoint(deps.endpoint)) {
    return notProbed(
      "endpoint_invalid",
      "同步伺服器尚未啟用或設定無效，權限探測未送出任何請求。",
    );
  }

  const url = `${deps.endpoint.replace(/\/+$/, "")}/health`;
  let status: number;
  try {
    status = (await deps.fetchHealth(url)).status;
  } catch {
    // Includes the platform denying the outbound request: no data was
    // sent either way (the health check carries none), and consent /
    // registration state is untouched. The installer should surface
    // this instead of claiming the permission was obtained.
    return {
      ok: false,
      probed: true,
      reachable: false,
      httpStatus: null,
      reason: "network_error",
      message:
        "權限探測未能連線同步伺服器（可能未允許權限或網路問題）；未送出任何使用者資料、未註冊、未記錄同意。請確認已選「一律允許此空間」後重試探測。",
      ...base,
    };
  }
  if (status < 200 || status >= 300) {
    return {
      ok: false,
      probed: true,
      reachable: true,
      httpStatus: status,
      reason: "http_error",
      message: `權限探測已送出無資料的 health 檢查，同步伺服器回應 HTTP ${status}；未註冊、未記錄同意。`,
      ...base,
    };
  }
  return {
    ok: true,
    probed: true,
    reachable: true,
    httpStatus: status,
    reason: "",
    message:
      "同步權限探測完成：僅送出無資料的 health 檢查，未註冊、未記錄同意、未傳送任何使用者資料。若剛才在權限卡選了「一律允許此空間」，之後在同意畫面點選同意將直接註冊，不再跳出權限卡。",
    ...base,
  };
}
