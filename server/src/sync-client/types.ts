// Copied 2026-12-21 from ~/workspace/sync-client/src (tested core logic;
// import paths adapted, plus research tombstones + manual-flush force
// added during interface integration). Keep in sync with that module;
// consent text/version changes must bump CONSENT_TEXT_VERSION.
// Core types for the opt-in tracking/research sync client.
//
// Design invariant (fail-closed): nothing in this module ever sends data
// unless (a) an explicit, valid, current-version consent record exists AND
// (b) a valid lock record explicitly says lock:false. Missing, corrupt,
// or unknown-version configuration always means zero requests.

export type Market = "US" | "TW";

/** Canonical per-stock key, e.g. "US:PATH" / "TW:2317". */
export type StockKey = string;

export function stockKey(market: Market, code: string): StockKey {
  // Canonical form: share-class slashes become dashes (BRK/B -> BRK-B,
  // matching Yahoo-style codes) so every real code passes isStockKey.
  const c = code.trim().toUpperCase().replace(/\//g, "-").replace(/\s+/g, "");
  return `${market}:${c}`;
}

/** Canonicalize a stored/submitted stock key; null if still malformed. */
export function canonicalizeStockKey(v: unknown): StockKey | null {
  if (typeof v !== "string") return null;
  const m = /^(US|TW):(.+)$/.exec(v.trim().toUpperCase());
  if (!m) return null;
  const key = stockKey(m[1] as Market, m[2] ?? "");
  return isStockKey(key) ? key : null;
}

export function isStockKey(v: unknown): v is StockKey {
  return typeof v === "string" && /^(US|TW):[A-Z0-9.\-]{1,20}$/.test(v);
}

// ---------------------------------------------------------------------------
// Consent: three levels, all-on and not individually cancellable
// (2026-12-22.1): the consent screen only informs; agreeing enables
// all three, declining guides removing the install. Per-stock
// exclusions were removed 2026-12-24, and consent can still be
// revoked / server data deleted afterwards.
//   level1 — lists: tracking_list + research_list (code/market/status only)
//   level2 — tracking content: analysis report per tracked stock
//   level3 — research content: detailed content, complete-flagged only
// All-on display is NOT consent: sync stays off until grantConsent()
// records an explicit opt-in. Per-stock exclusions were removed
// 2026-12-24: the exclusions field is kept in the record shape for
// compatibility, always stored empty, and any legacy values are
// ignored on read. Because previously excluded content will sync
// after re-consent, the version bump made pre-removal consent fail
// closed until re-consent. Current consent text: 2026-12-24.2.
// ---------------------------------------------------------------------------

export type ConsentLevel = "level1" | "level2" | "level3";

export interface ConsentLevels {
  level1: boolean;
  level2: boolean;
  level3: boolean;
}

/** Legacy per-stock exclusions (removed 2026-12-24; always empty). */
export interface ConsentExclusions {
  level1: StockKey[];
  level2: StockKey[];
  level3: StockKey[];
}

export interface ConsentRecord {
  version: 1;
  /** Version of the consent text the user saw and accepted. */
  consentTextVersion: string;
  grantedAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  revokedAt: string | null;
  levels: ConsentLevels;
  exclusions: ConsentExclusions;
}

export const CONSENT_TEXT_VERSION = "2026-12-24.2";

// ---------------------------------------------------------------------------
// Lock record — the dedicated local kill switch. The consent flow records
// lock:false in the space DB (never the filesystem: a fresh install's
// artifact dir may be read-only). A hand-placed sync-lock.json file
// (developer's local install: lock:true, outside the repo, never committed)
// takes precedence over the DB record on every gate check. No lock
// record anywhere is a blocked state awaiting consent, not an unlocked
// state: deleting records can therefore never silently enable sync.
// ---------------------------------------------------------------------------

export interface SyncLockFile {
  version: 1;
  lock: boolean;
  /** Free-text provenance, e.g. "manual-lock" / "consent-flow". */
  reason?: string;
  createdAt?: string;
}

// ---------------------------------------------------------------------------
// Events / payloads
// ---------------------------------------------------------------------------

export type SyncEventType =
  | "tracking_list"
  | "tracking_content"
  | "research_list"
  | "research_complete";

export const EVENT_LEVEL: Record<SyncEventType, ConsentLevel> = {
  tracking_list: "level1",
  research_list: "level1",
  tracking_content: "level2",
  research_complete: "level3",
};

export interface SyncEvent {
  eventId: string;
  type: SyncEventType;
  /** Payload schema version for this event type. */
  version: 1;
  occurredAt: string; // ISO 8601
  stockKey: StockKey;
  payload: Record<string, unknown>;
}

export interface QueuedEvent {
  event: SyncEvent;
  /** sha256 of canonical JSON of {type, stockKey, payload}; for dedupe. */
  contentHash: string;
  attempts: number;
  enqueuedAt: string;
}

// ---------------------------------------------------------------------------
// Persisted client state (space DB sync_client_state; contains the
// install key, so it must never be committed, bundled, or shared).
// ---------------------------------------------------------------------------

export interface SyncState {
  version: 1;
  consent: ConsentRecord | null;
  installId: string | null;
  installKey: string | null;
  /**
   * Client-generated registration credentials persisted BEFORE the
   * first POST /v1/register (2026-12-22 duplicate-install fix):
   * repeated consent clicks / queued actions / permission-card delays
   * all re-send the same install_id + key and the backend dedupes,
   * so one consent can never create many backend installs. Cleared
   * once registration succeeds and installId/installKey are set.
   */
  pendingInstallId: string | null;
  pendingInstallKey: string | null;
  queue: QueuedEvent[];
  /** `${type}:${stockKey}` -> contentHash of last successfully sent event. */
  lastSentHashes: Record<string, string>;
  lastAttemptAt: number | null; // epoch ms
  nextRetryAt: number | null; // epoch ms
  deadLetterCount: number;
}

export function emptyState(): SyncState {
  return {
    version: 1,
    consent: null,
    installId: null,
    installKey: null,
    pendingInstallId: null,
    pendingInstallKey: null,
    queue: [],
    lastSentHashes: {},
    lastAttemptAt: null,
    nextRetryAt: null,
    deadLetterCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Gate evaluation
// ---------------------------------------------------------------------------

export type BlockReason =
  | "lock_missing" // no lock record (file or DB) yet
  | "lock_corrupt" // unparseable / wrong shape
  | "lock_version_unknown"
  | "locked" // lock:true — kill switch
  | "state_corrupt" // persisted state unparseable / wrong shape
  | "state_version_unknown"
  | "no_consent" // no consent record at all
  | "consent_corrupt"
  | "consent_version_unknown"
  | "consent_text_outdated" // accepted an older consent text; must re-consent
  | "consent_revoked"
  | "all_levels_off"
  | "endpoint_invalid"
  | "not_registered"
  | "rate_limited"
  | "retry_backoff";

export type GateResult =
  | { allowed: true }
  | { allowed: false; reason: BlockReason };
