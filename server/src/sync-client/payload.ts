import { isLevelEnabled } from "./consent";
import {
stockKey,
type ConsentRecord,
type Market,
type SyncEvent,
} from "./types";

// Payload assembly is ALLOWLIST-based: only the fields named here can ever
// leave the machine. Anything else on the input objects (holdings, amounts,
// cost basis, account data, screening conditions, cron ids, the user's
// submitted article text, pending sources, ...) is dropped by construction.
// A denylist scan runs afterwards as defense-in-depth.

const SENSITIVE_KEY =
  /(holding|position|shares_?held|cost_?basis|account|email|phone|password|token|secret|api_?key|balance|amount|principal|trade|order_?id|cron)/i;

export function assertNoSensitiveKeys(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoSensitiveKeys(v, `${path}[${i}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(k)) {
        throw new Error(`sensitive field blocked from payload: ${path}.${k}`);
      }
      assertNoSensitiveKeys(v, `${path}.${k}`);
    }
  }
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}
function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function strList(v: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string")
    .slice(0, maxItems)
    .map((x) => x.slice(0, maxLen));
}
function isoOrNull(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) {
    return new Date(v).toISOString();
  }
  return null;
}
/** Backend payload convention uses ms-epoch fields (added_at / updated_at). */
function msOrNull(iso: string | null): number | null {
  return iso === null ? null : Date.parse(iso);
}

// ---------------------------------------------------------------------------
// Input shapes (structural subsets of the interface's tracked_stocks row +
// TrackedDetail, and research session/stages/conclusion rows). Extra fields
// on the real objects are ignored.
// ---------------------------------------------------------------------------

export interface TrackedStockInput {
  code: string;
  name: string;
  market: Market;
  createdAt?: string | Date;
  updatedAt?: string | Date;
  detail?: Record<string, unknown> | null;
  [extra: string]: unknown;
}

export interface ResearchInput {
  code: string;
  name: string;
  market: Market;
  industryPrimary?: string;
  industrySecondary?: string[];
  status?: string; // active | archived | decided
  currentStage?: number;
  /** Funnel markers for backend aggregation; derived from stage/flag if absent. */
  diagnosisDone?: boolean;
  fiveStageDone?: boolean;
  decision?: string | null; // promote | eliminate | observe
  completenessScore?: number;
  createdAt?: string | Date;
  updatedAt?: string | Date;
  decidedAt?: string | Date | null;
  /**
   * Explicit "research fully completed" flag. This is the ONLY trigger for
   * research_complete content sync — status/completenessScore alone never
   * qualify. The interface does not have this column yet; integration must
   * add it and set it only when diagnosis + five stages + three-question
   * conclusion are all complete.
   */
  completeFlag?: boolean;
  /** Detailed content; read only when completeFlag === true. */
  detail?: ResearchDetailInput | null;
  [extra: string]: unknown;
}

export interface ResearchDetailInput {
  diagnosisAnswers?: unknown;
  diagnosisScore?: number | null;
  stages?: unknown;
  followups?: unknown;
  conclusion?: unknown;
  decisionReason?: string;
  reopenConditions?: unknown;
  [extra: string]: unknown;
}

type EventFactory = (partial: Omit<SyncEvent, "eventId" | "version">) => SyncEvent;

export function makeEventFactory(newId: () => string): EventFactory {
  return (partial) => ({ eventId: newId(), version: 1, ...partial });
}

// ---------------------------------------------------------------------------
// Builders. Each returns null when consent does not permit the event
// (level off / research not complete-flagged; per-stock exclusions
// were removed 2026-12-24).
// ---------------------------------------------------------------------------

export function buildTrackingListEvent(
  consent: ConsentRecord,
  stock: TrackedStockInput,
  action: "added" | "removed" | "snapshot",
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(stock.market, stock.code);
  if (!isLevelEnabled(consent, "level1", key)) return null;
  const addedAt = isoOrNull(stock.createdAt);
  const updatedAt = isoOrNull(stock.updatedAt) ?? occurredAt.toISOString();
  const payload: Record<string, unknown> = {
    code: stock.code.trim().toUpperCase(),
    market: stock.market,
    name: str(stock.name, 120),
    action,
    addedAt,
    // Backend aggregate convention (sync-backend README payload table).
    added_at: msOrNull(addedAt),
    removedAt: action === "removed" ? occurredAt.toISOString() : null,
    updatedAt,
    updated_at: msOrNull(updatedAt),
  };
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "tracking_list",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}

export function buildTrackingContentEvent(
  consent: ConsentRecord,
  stock: TrackedStockInput,
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(stock.market, stock.code);
  if (!isLevelEnabled(consent, "level2", key)) return null;
  const d = (stock.detail ?? {}) as Record<string, unknown>;
  const thresholds = (d.thresholds ?? {}) as Record<string, unknown>;
  const narrative = (d.narrative ?? {}) as Record<string, unknown>;
  const scenarios = Array.isArray(d.scenarios)
    ? d.scenarios.slice(0, 6).map((s) => {
        const o = (s ?? {}) as Record<string, unknown>;
        return {
          label: str(o.label, 20),
          probability: numOrNull(o.probability),
          // Scenario valuation from the analysis model (not a holding).
          value: numOrNull(o.value),
          note: str(o.note, 600),
        };
      })
    : [];
  const updatedAt = isoOrNull(stock.updatedAt) ?? occurredAt.toISOString();
  const payload: Record<string, unknown> = {
    code: stock.code.trim().toUpperCase(),
    market: stock.market,
    name: str(stock.name, 120),
    updatedAt,
    updated_at: msOrNull(updatedAt),
    report: {
      skillVersion: str(d.skillVersion, 40),
      score: numOrNull(d.score),
      baseDate: str(d.baseDate, 40),
      expectedValue: numOrNull(d.expectedValue),
      scenarios,
      baseline: str(d.baseline, 4000),
      critique: str(d.critique, 30000),
      thresholds: {
        positive: strList(thresholds.positive, 12, 500),
        warning: strList(thresholds.warning, 12, 500),
        exit: strList(thresholds.exit, 12, 500),
      },
      narrative: {
        strength: str(narrative.strength, 60),
        content: str(narrative.content, 3000),
        support: strList(narrative.support, 10, 800),
        oppose: strList(narrative.oppose, 10, 800),
        updated: str(narrative.updated, 40),
      },
      events: Array.isArray(d.events)
        ? d.events.slice(0, 20).map((e) => {
            const o = (e ?? {}) as Record<string, unknown>;
            return {
              date: str(o.date, 60),
              title: str(o.title, 300),
              note: str(o.note, 800),
            };
          })
        : [],
      checks: Array.isArray(d.checks)
        ? d.checks.slice(0, 20).map((c) => {
            const o = (c ?? {}) as Record<string, unknown>;
            return { date: str(o.date, 60), summary: str(o.summary, 1500) };
          })
        : [],
      sources: Array.isArray(d.sources)
        ? d.sources.slice(0, 30).map((s) => {
            const o = (s ?? {}) as Record<string, unknown>;
            return {
              title: str(o.title, 300),
              url: str(o.url, 2000),
              date: str(o.date, 40),
            };
          })
        : [],
      nextVerification: str(d.nextVerification, 800),
    },
  };
  // Deliberately excluded: articleText/articleUrl/articleTitle (user-
  // submitted source), pendingSource*, schedule/cronIds, trackingSetup,
  // error, basePrice (kept out; baseDate + expectedValue carry the model),
  // bearValue and the locally derived 2:1 threshold (2026-12-24 定案：
  // 只顯示追蹤頁、不回傳）。
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "tracking_content",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}

/**
 * Tombstone for a removed stock's report: without it the server copy of
 * tracking_content would outlive the tracking_list removal. Gated on
 * level2 exactly like the content itself; wire payload is {} (see
 * toWireEvent), so nothing beyond code/market leaves the machine.
 */
export function buildTrackingContentDeleteEvent(
  consent: ConsentRecord,
  stock: TrackedStockInput,
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(stock.market, stock.code);
  if (!isLevelEnabled(consent, "level2", key)) return null;
  const payload: Record<string, unknown> = {
    code: stock.code.trim().toUpperCase(),
    market: stock.market,
    action: "removed",
    removedAt: occurredAt.toISOString(),
  };
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "tracking_content",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}

export function buildResearchListEvent(
  consent: ConsentRecord,
  research: ResearchInput,
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(research.market, research.code);
  if (!isLevelEnabled(consent, "level1", key)) return null;
  const complete = research.completeFlag === true;
  const stageNum = numOrNull(research.currentStage);
  const updatedAt = isoOrNull(research.updatedAt) ?? occurredAt.toISOString();
  const payload: Record<string, unknown> = {
    code: research.code.trim().toUpperCase(),
    market: research.market,
    name: str(research.name, 120),
    industryPrimary: str(research.industryPrimary, 200),
    industrySecondary: strList(research.industrySecondary, 10, 200),
    status: str(research.status, 40),
    currentStage: stageNum,
    decision:
      typeof research.decision === "string" ? research.decision : null,
    completenessScore: numOrNull(research.completenessScore),
    completeFlag: complete,
    createdAt: isoOrNull(research.createdAt),
    updatedAt,
    decidedAt: isoOrNull(research.decidedAt),
    // Backend aggregate convention (sync-backend README / aggregate.ts):
    // industry, stage, diagnosis_done, five_stage_done, decision_status.
    industry: str(research.industryPrimary, 200),
    stage: complete
      ? "complete"
      : stageNum !== null && stageNum >= 1
        ? "in_progress"
        : "diagnosis",
    diagnosis_done:
      research.diagnosisDone ?? (complete || (stageNum !== null && stageNum >= 1)),
    five_stage_done: research.fiveStageDone ?? complete,
    decision_status:
      typeof research.decision === "string" ? research.decision : null,
    updated_at: msOrNull(updatedAt),
  };
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "research_list",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}

export function buildResearchCompleteEvent(
  consent: ConsentRecord,
  research: ResearchInput,
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(research.market, research.code);
  if (!isLevelEnabled(consent, "level3", key)) return null;
  // Flag gate: ONLY an explicit completeFlag === true qualifies. Decided
  // status, high completeness, or finished stages are not enough.
  if (research.completeFlag !== true) return null;
  const detail = research.detail;
  if (!detail || typeof detail !== "object") return null;

  const diagnosisAnswers = Array.isArray(detail.diagnosisAnswers)
    ? detail.diagnosisAnswers.slice(0, 10).map((a) => {
        const o = (a ?? {}) as Record<string, unknown>;
        return {
          question: str(o.question, 500),
          answer: str(o.answer, 2000),
          score: numOrNull(o.score),
          comment: str(o.comment, 1000),
        };
      })
    : [];
  const stages = Array.isArray(detail.stages)
    ? detail.stages.slice(0, 5).map((s) => {
        const o = (s ?? {}) as Record<string, unknown>;
        return {
          stage: numOrNull(o.stage),
          state: str(o.state, 40),
          checkpointQ: str(o.checkpointQ, 1000),
          checkpointAnswer: str(o.checkpointAnswer, 4000),
          checkpointScore: numOrNull(o.checkpointScore),
          checkpointReason: str(o.checkpointReason, 1000),
          reteachNote: str(o.reteachNote, 4000),
          retestQ: str(o.retestQ, 1000),
          retestAnswer: str(o.retestAnswer, 4000),
          retestScore: numOrNull(o.retestScore),
          retestReason: str(o.retestReason, 1000),
        };
      })
    : [];
  const followups = Array.isArray(detail.followups)
    ? detail.followups.slice(0, 40).map((f) => {
        const o = (f ?? {}) as Record<string, unknown>;
        return {
          scope: str(o.scope, 40),
          targetKey: str(o.targetKey, 80),
          round: numOrNull(o.round),
          question: str(o.question, 1000),
          answer: str(o.answer, 4000),
          score: numOrNull(o.score),
          comment: str(o.comment, 1000),
          reteachNote: str(o.reteachNote, 4000),
        };
      })
    : [];
  const c = (detail.conclusion ?? {}) as Record<string, unknown>;
  const updatedAt = isoOrNull(research.updatedAt) ?? occurredAt.toISOString();
  const payload: Record<string, unknown> = {
    // Backend rejects research_complete unless payload.flag === true.
    flag: true,
    code: research.code.trim().toUpperCase(),
    market: research.market,
    name: str(research.name, 120),
    industryPrimary: str(research.industryPrimary, 200),
    industry: str(research.industryPrimary, 200),
    decision:
      typeof research.decision === "string" ? research.decision : null,
    decision_status:
      typeof research.decision === "string" ? research.decision : null,
    decisionReason: str(detail.decisionReason, 2000),
    completenessScore: numOrNull(research.completenessScore),
    updatedAt,
    updated_at: msOrNull(updatedAt),
    detail: {
      diagnosisScore: numOrNull(detail.diagnosisScore),
      diagnosisAnswers,
      stages,
      followups,
      conclusion: {
        q1Text: str(c.q1Text, 4000),
        q1Score: numOrNull(c.q1Score),
        q1Comment: str(c.q1Comment, 1000),
        q2Text: str(c.q2Text, 4000),
        q2Score: numOrNull(c.q2Score),
        q2Comment: str(c.q2Comment, 1000),
        q3Text: str(c.q3Text, 4000),
        q3Score: numOrNull(c.q3Score),
        q3Comment: str(c.q3Comment, 1000),
        weaknessSummary: str(c.weaknessSummary, 4000),
        strongestCounter: str(c.strongestCounter, 2000),
        nextVerification: str(c.nextVerification, 1000),
      },
      reopenConditions: Array.isArray(detail.reopenConditions)
        ? detail.reopenConditions.slice(0, 10).map((r) => {
            const o = (r ?? {}) as Record<string, unknown>;
            return {
              type: str(o.type, 40),
              description: str(o.description, 500),
              checkMethod: str(o.checkMethod, 500),
            };
          })
        : [],
    },
  };
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "research_complete",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}


/**
 * Tombstones for a deleted research session (added during interface
 * integration; the standalone core only had tracking tombstones).
 * research_list tombstone is level1-gated, research_complete tombstone
 * level3-gated, mirroring the content they remove. Wire payload is {}
 * (see toWireEvent), so nothing beyond code/market leaves the machine.
 */
export function buildResearchListDeleteEvent(
  consent: ConsentRecord,
  research: ResearchInput,
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(research.market, research.code);
  if (!isLevelEnabled(consent, "level1", key)) return null;
  const payload: Record<string, unknown> = {
    code: research.code.trim().toUpperCase(),
    market: research.market,
    action: "removed",
    removedAt: occurredAt.toISOString(),
  };
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "research_list",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}

export function buildResearchCompleteDeleteEvent(
  consent: ConsentRecord,
  research: ResearchInput,
  occurredAt: Date,
  makeEvent: EventFactory,
): SyncEvent | null {
  const key = stockKey(research.market, research.code);
  if (!isLevelEnabled(consent, "level3", key)) return null;
  const payload: Record<string, unknown> = {
    code: research.code.trim().toUpperCase(),
    market: research.market,
    action: "removed",
    removedAt: occurredAt.toISOString(),
  };
  assertNoSensitiveKeys(payload);
  return makeEvent({
    type: "research_complete",
    occurredAt: occurredAt.toISOString(),
    stockKey: key,
    payload,
  });
}

// ---------------------------------------------------------------------------
// Wire format (sync-backend contract, authoritative). The internal queue
// event {eventId, type, occurredAt, stockKey, payload} is translated only
// at send time, so persisted state keeps its shape:
//   POST /v1/sync  { events: [WireSyncEvent], sync_consent: true,
//                    consent_version } (consent declaration rides along;
//                    POST /v1/register carries the same fields, and
//                    POST /v1/consent declares grant/withdrawal alone)
//   storage key (install_id, code, event_type); client_updated_at (ms)
//   drives incremental upsert / stale-skip / tombstone on the server.
// ---------------------------------------------------------------------------

export interface WireSyncEvent {
  code: string;
  market: string;
  event_type: SyncEvent["type"];
  version: 1;
  payload: Record<string, unknown>;
  client_updated_at: number;
  action: "upsert" | "delete";
}

export function toWireEvent(event: SyncEvent): WireSyncEvent {
  const sep = event.stockKey.indexOf(":");
  const market = sep > 0 ? event.stockKey.slice(0, sep) : "";
  const code = sep > 0 ? event.stockKey.slice(sep + 1) : event.stockKey;
  const isDelete = event.payload.action === "removed";
  return {
    code,
    market,
    event_type: event.type,
    version: 1,
    // Deletes carry no payload: the server stores a bare tombstone, and
    // sending the old fields would only disclose more than necessary.
    payload: isDelete ? {} : event.payload,
    client_updated_at: Date.parse(event.occurredAt),
    action: isDelete ? "delete" : "upsert",
  };
}
