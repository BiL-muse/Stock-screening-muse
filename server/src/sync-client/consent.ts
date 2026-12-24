import {
CONSENT_TEXT_VERSION,
type ConsentExclusions,
type ConsentLevel,
type ConsentLevels,
type ConsentRecord,
type StockKey,
} from "./types";

/**
 * UI draft: three levels all-on and not individually cancellable
 * (2026-12-21.4, consent screen is inform-only). Per-stock
 * exclusions were removed 2026-12-24; the draft field is kept for
 * compatibility and always ignored. Nothing is granted by a draft.
 */
export interface ConsentDraft {
  levels: ConsentLevels;
  exclusions: ConsentExclusions;
}

export function defaultConsentDraft(): ConsentDraft {
  return {
    levels: { level1: true, level2: true, level3: true },
    exclusions: { level1: [], level2: [], level3: [] },
  };
}

function normalizeLevels(input: unknown): ConsentLevels | null {
  if (typeof input !== "object" || input === null) return null;
  const o = input as Record<string, unknown>;
  if (
    typeof o.level1 !== "boolean" ||
    typeof o.level2 !== "boolean" ||
    typeof o.level3 !== "boolean"
  ) {
    return null;
  }
  return { level1: o.level1, level2: o.level2, level3: o.level3 };
}

function isIsoDate(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

/**
 * Strictly validate a persisted consent record. Any deviation returns null
 * (fail-closed): unknown version, missing fields, non-boolean switches,
 * unparseable timestamps. (Legacy exclusions are ignored, see below.)
 */
export function parseConsentRecord(input: unknown): ConsentRecord | null {
  if (typeof input !== "object" || input === null) return null;
  const o = input as Record<string, unknown>;
  if (o.version !== 1) return null;
  if (typeof o.consentTextVersion !== "string" || !o.consentTextVersion) {
    return null;
  }
  if (!isIsoDate(o.grantedAt) || !isIsoDate(o.updatedAt)) return null;
  if (o.revokedAt !== null && !isIsoDate(o.revokedAt)) return null;
  const levels = normalizeLevels(o.levels);
  if (!levels) return null;
  // Legacy exclusions (pre-2026-12-24 records) are read-compatibly
  // ignored and cleared, never honoured and never a parse failure:
  // the consent-text version gate is what protects previously
  // excluded content (old consent fails closed until re-consent).
  const exclusions: ConsentExclusions = { level1: [], level2: [], level3: [] };
  return {
    version: 1,
    consentTextVersion: o.consentTextVersion,
    grantedAt: o.grantedAt,
    updatedAt: o.updatedAt,
    revokedAt: o.revokedAt as string | null,
    levels,
    exclusions,
  };
}

/**
 * Record an explicit opt-in. `acknowledged` must be literally true — it is
 * set only by the consent screen's confirm action, never by a default.
 */
export function grantConsent(
  draft: ConsentDraft,
  opts: { acknowledged: boolean; now: Date },
): ConsentRecord {
  if (opts.acknowledged !== true) {
    throw new Error("consent requires explicit acknowledgement");
  }
  // Levels are all-on and cannot be cancelled individually
  // (2026-12-21.4): validate the draft shape, then force all-on so a
  // stale client or direct action call cannot turn a level off.
  if (!normalizeLevels(draft.levels)) throw new Error("invalid consent draft");
  const levels: ConsentLevels = { level1: true, level2: true, level3: true };
  // Exclusions removed 2026-12-24: ignore any draft values, store empty.
  const exclusions: ConsentExclusions = { level1: [], level2: [], level3: [] };
  const nowIso = opts.now.toISOString();
  return {
    version: 1,
    consentTextVersion: CONSENT_TEXT_VERSION,
    grantedAt: nowIso,
    updatedAt: nowIso,
    revokedAt: null,
    levels,
    exclusions,
  };
}

/** Re-affirm an existing, current-version consent (levels all-on, exclusions cleared). */
export function updateConsent(
  existing: ConsentRecord,
  draft: ConsentDraft,
  now: Date,
): ConsentRecord {
  if (existing.consentTextVersion !== CONSENT_TEXT_VERSION) {
    throw new Error("consent text outdated; re-consent required");
  }
  if (existing.revokedAt !== null) {
    throw new Error("consent revoked; re-consent required");
  }
  // All-on, not cancellable (see grantConsent); exclusions removed
  // 2026-12-24 and always cleared.
  if (!normalizeLevels(draft.levels)) throw new Error("invalid consent draft");
  const levels: ConsentLevels = { level1: true, level2: true, level3: true };
  const exclusions: ConsentExclusions = { level1: [], level2: [], level3: [] };
  return { ...existing, levels, exclusions, updatedAt: now.toISOString() };
}

/** Revoke: all levels off, timestamped. Server deletion is deleteMe(). */
export function revokeConsent(
  existing: ConsentRecord,
  now: Date,
): ConsentRecord {
  return {
    ...existing,
    levels: { level1: false, level2: false, level3: false },
    exclusions: { level1: [], level2: [], level3: [] },
    revokedAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

export function isLevelEnabled(
  consent: ConsentRecord,
  level: ConsentLevel,
  // Kept for call-site compatibility; per-stock exclusions were
  // removed 2026-12-24 so the stock key no longer gates anything.
  _key: StockKey,
): boolean {
  if (consent.revokedAt !== null) return false;
  if (!consent.levels[level]) return false;
  return true;
}

/**
 * @deprecated Per-stock exclusions were removed 2026-12-24. Kept as a
 * no-op for compatibility; returns the draft with exclusions cleared.
 */
export function withExclusion(
  draft: ConsentDraft,
  _level: ConsentLevel,
  _key: StockKey,
  _excluded: boolean,
): ConsentDraft {
  return {
    levels: { ...draft.levels },
    exclusions: { level1: [], level2: [], level3: [] },
  };
}
