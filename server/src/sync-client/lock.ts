import {
CONSENT_TEXT_VERSION,
type BlockReason,
type GateResult,
type SyncLockFile,
type SyncState,
} from "./types";
import { parseConsentRecord } from "./consent";

/**
 * Parse a lock record (hand-placed file or DB record; same shape).
 * Returns the lock record, or a BlockReason. Corrupt/unknown-version
 * are blocked states (fail-closed). Missing ("lock_missing") is a
 * fresh, unlocked install: automatic operations stay blocked (zero
 * requests) until the user agrees on the consent screen, and only
 * the consent flow may then record lock:false — no silent unlock.
 */
export function parseLockFile(
  raw: string | null,
): { ok: true; lock: SyncLockFile } | { ok: false; reason: BlockReason } {
  if (raw === null || raw.trim() === "") {
    return { ok: false, reason: "lock_missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "lock_corrupt" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "lock_corrupt" };
  }
  const o = parsed as Record<string, unknown>;
  if (o.version !== 1) {
    return {
      ok: false,
      reason:
        typeof o.version === "number" ? "lock_version_unknown" : "lock_corrupt",
    };
  }
  if (typeof o.lock !== "boolean") return { ok: false, reason: "lock_corrupt" };
  // Strict shape: unknown keys mean the file was not written by a known
  // version of this module — fail closed rather than guess.
  for (const k of Object.keys(o)) {
    if (!["version", "lock", "reason", "createdAt"].includes(k)) {
      return { ok: false, reason: "lock_corrupt" };
    }
  }
  if (o.reason !== undefined && typeof o.reason !== "string") {
    return { ok: false, reason: "lock_corrupt" };
  }
  if (o.createdAt !== undefined && typeof o.createdAt !== "string") {
    return { ok: false, reason: "lock_corrupt" };
  }
  return {
    ok: true,
    lock: {
      version: 1,
      lock: o.lock,
      ...(typeof o.reason === "string" ? { reason: o.reason } : {}),
      ...(typeof o.createdAt === "string" ? { createdAt: o.createdAt } : {}),
    },
  };
}

/**
 * Effective lock record, file first: a hand-placed sync-lock.json that
 * says lock:true (使用者 local) or is corrupt / unknown-version ALWAYS
 * wins over the DB record, so that install can never sync and consent
 * can never be granted over it. A legacy lock:false file only fills
 * in until the DB has its own lock record; once the DB record exists
 * it is authoritative for unlocked installs. No file and no DB record
 * = fresh install awaiting consent.
 */
export function effectiveLockRaw(
  fileLockRaw: string | null,
  dbLockRaw: string | null,
): string | null {
  if (fileLockRaw !== null && fileLockRaw.trim() !== "") {
    const parsed = parseLockFile(fileLockRaw);
    if (!parsed.ok || parsed.lock.lock) return fileLockRaw;
    return dbLockRaw ?? fileLockRaw;
  }
  return dbLockRaw;
}

export function serializeLockFile(lock: SyncLockFile): string {
  return JSON.stringify(lock, null, 2) + "\n";
}

/** The lock record the consent flow stores (DB) for a normal install. */
export function unlockedLockFile(now: Date): SyncLockFile {
  return {
    version: 1,
    lock: false,
    reason: "consent-flow",
    createdAt: now.toISOString(),
  };
}

/** The lock file placed manually on the maintainer's local install; never in the repo. */
export function developerLocalLockFile(now: Date): SyncLockFile {
  return {
    version: 1,
    lock: true,
    reason: "developer-local",
    createdAt: now.toISOString(),
  };
}

/**
 * Strictly validate persisted client state. Returns null on any deviation;
 * callers must then send nothing and must not overwrite the corrupt state
 * (it is preserved for diagnosis; recovery is an explicit user action).
 */
export function parseSyncState(raw: string | null): SyncState | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const o = parsed as Record<string, unknown>;
  if (o.version !== 1) return null;
  // Normalize consent on read: legacy exclusions (removed
  // 2026-12-24) are ignored/cleared here so no surface ever sees or
  // honours them; malformed legacy values do not corrupt the state.
  if (o.consent !== null) {
    const consent = parseConsentRecord(o.consent);
    if (consent === null) return null;
    o.consent = consent;
  }
  for (const k of ["installId", "installKey"] as const) {
    if (o[k] !== null && (typeof o[k] !== "string" || !(o[k] as string))) {
      return null;
    }
  }
  if ((o.installId === null) !== (o.installKey === null)) return null;
  // Pending registration credentials (added 2026-12-22): absent in
  // older persisted state = null; when present both must be strings.
  for (const k of ["pendingInstallId", "pendingInstallKey"] as const) {
    if (o[k] === undefined) o[k] = null;
    if (o[k] !== null && (typeof o[k] !== "string" || !(o[k] as string))) {
      return null;
    }
  }
  if ((o.pendingInstallId === null) !== (o.pendingInstallKey === null)) return null;
  if (!Array.isArray(o.queue) || o.queue.length > 500) return null;
  for (const q of o.queue as unknown[]) {
    if (typeof q !== "object" || q === null) return null;
    const item = q as Record<string, unknown>;
    const ev = item.event as Record<string, unknown> | null;
    if (typeof ev !== "object" || ev === null) return null;
    if (
      typeof ev.eventId !== "string" ||
      !["tracking_list", "tracking_content", "research_list", "research_complete"].includes(
        ev.type as string,
      ) ||
      ev.version !== 1 ||
      typeof ev.occurredAt !== "string" ||
      typeof ev.stockKey !== "string" ||
      typeof ev.payload !== "object" ||
      ev.payload === null ||
      typeof item.contentHash !== "string" ||
      typeof item.attempts !== "number" ||
      typeof item.enqueuedAt !== "string"
    ) {
      return null;
    }
  }
  if (
    typeof o.lastSentHashes !== "object" ||
    o.lastSentHashes === null ||
    Array.isArray(o.lastSentHashes)
  ) {
    return null;
  }
  for (const v of Object.values(o.lastSentHashes as Record<string, unknown>)) {
    if (typeof v !== "string") return null;
  }
  for (const k of ["lastAttemptAt", "nextRetryAt"] as const) {
    if (o[k] !== null && typeof o[k] !== "number") return null;
  }
  if (typeof o.deadLetterCount !== "number" || o.deadLetterCount < 0) {
    return null;
  }
  return parsed as SyncState;
}

/**
 * The single gate every automatic operation (enqueue, register, flush)
 * must pass, re-evaluated from freshly read config on every call.
 * Order matters: lock first (kill switch), then state, then consent.
 */
export function evaluateGate(
  lockRaw: string | null,
  stateRaw: string | null,
): GateResult & { state?: SyncState } {
  const lock = parseLockFile(lockRaw);
  if (!lock.ok) return { allowed: false, reason: lock.reason };
  if (lock.lock.lock) return { allowed: false, reason: "locked" };

  // No persisted state yet = fresh install with no consent: blocked, but the
  // caller may initialize an empty state. Corrupt state is also blocked
  // and must not be silently reset (that could resurrect a queue).
  if (stateRaw === null) return { allowed: false, reason: "no_consent" };
  const state = parseSyncState(stateRaw);
  if (state === null) {
    let version: unknown;
    try {
      version = (JSON.parse(stateRaw) as Record<string, unknown>).version;
    } catch {
      version = undefined;
    }
    return {
      allowed: false,
      reason:
        typeof version === "number" && version !== 1
          ? "state_version_unknown"
          : "state_corrupt",
    };
  }
  if (state.consent === null) {
    return { allowed: false, reason: "no_consent", state };
  }
  const consent = parseConsentRecord(state.consent);
  if (consent === null) return { allowed: false, reason: "consent_corrupt", state };
  if (consent.consentTextVersion !== CONSENT_TEXT_VERSION) {
    return { allowed: false, reason: "consent_text_outdated", state };
  }
  if (consent.revokedAt !== null) {
    return { allowed: false, reason: "consent_revoked", state };
  }
  if (!consent.levels.level1 && !consent.levels.level2 && !consent.levels.level3) {
    return { allowed: false, reason: "all_levels_off", state };
  }
  return { allowed: true, state };
}

/**
 * Gate for the explicit, user-initiated delete-me request. Deletion must
 * remain possible after consent is revoked or absent, so consent is not
 * required — but the lock kill switch and corrupt-state rules still apply:
 * a locked (使用者 local) install makes zero requests of any kind.
 */
export function evaluateDeleteGate(
  lockRaw: string | null,
  stateRaw: string | null,
): GateResult & { state?: SyncState } {
  const lock = parseLockFile(lockRaw);
  if (!lock.ok) return { allowed: false, reason: lock.reason };
  if (lock.lock.lock) return { allowed: false, reason: "locked" };
  if (stateRaw === null) return { allowed: false, reason: "not_registered" };
  const state = parseSyncState(stateRaw);
  if (state === null) return { allowed: false, reason: "state_corrupt" };
  if (!state.installId || !state.installKey) {
    return { allowed: false, reason: "not_registered", state };
  }
  return { allowed: true, state };
}

/** Endpoint must be https (http only for localhost development/tests). */
export function isValidEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1")
  );
}
