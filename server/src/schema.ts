import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Single-row table (id = 1) holding the user's editable screening and
// analysis settings as JSON: step-1 conditions and step-2 dimensions.
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Tombstones for tracked stocks the user deliberately removed, so the
// pre-existing four are not silently re-imported when the list is empty.
// Undo (restore) or a forced re-import clears the tombstone.
export const removedTracking = sqliteTable("removed_tracking", {
  id: text("id").primaryKey(),
  removedAt: integer("removed_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the weekly-refreshed screening state as
// JSON: latest universe snapshot, last matched list, NEW keys with first-seen
// dates, added/removed counts, and refresh status/error. Absent row means
// the bundled 2026-12-16 baseline snapshot is still in use.
export const screeningState = sqliteTable("screening_state", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Deep analyses for screening-list stocks written by the scheduled analysis
// queue (saveScreeningAnalysis), one row per stock keyed `US:CODE` / `TW:CODE`.
// `detail` holds the full analysis in the same shape as the bundled 20
// (financials_1y, earnings_calls, industry_cycle, ...). Re-writing the same
// stock overwrites with the newer version and its analysis date. The bundled
// 2026-12-16 twenty stay in the client bundle; a stored row overrides them.
export const screeningAnalyses = sqliteTable("screening_analyses", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  name: text("name").notNull(),
  analysisDate: text("analysis_date").notNull(),
  detail: text("detail").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the scheduled-analysis progress as JSON:
// queue status (running / paused / completed), the free-plan weekly usage
// percentage (reference only) as reported by the scheduling task
// (the interface only displays these, never queries the subscription itself),
// the stock currently being analyzed, and the next scheduled run.
export const analysisProgress = sqliteTable("analysis_progress", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the latest v19 精選 snapshot as JSON
// (trimmed shape: meta + per-market grade counts + per-stock grade,
// degraded four-dimension score/components, risk label, risk/reward or
// 未估值， next verification point). Absent row means the bundled
// 2026-12-18 v19 baseline in the client is still in use; saveFeaturedSnapshot
// writes a newer computation over it.
export const featuredState = sqliteTable("featured_state", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the interface's last screen as JSON
// ({updatedAt, values}: open tab / stock detail / research workspace,
// list filters, expanded sections, per-screen scroll positions), so a
// page reload — manual refresh or the shell reloading after an interface
// update — returns to the screen the user left instead of resetting to
// 精選 at the top. Stored server-side because a new build may be served
// from a different origin, where browser-local storage would be empty.
export const uiState = sqliteTable("ui_state", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per tracked stock: the four pre-existing tracking positions plus
// stocks added through the "新增個股分析" flow. `detail` holds the full
// structured snapshot (scenarios, thresholds, narrative, events, checks,
// article, critique) as JSON validated by the action schemas.
export const trackedStocks = sqliteTable("tracked_stocks", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  currency: text("currency").notNull(),
  source: text("source", {
    enum: ["existing", "article", "synthesized"],
  }).notNull(),
  status: text("status", {
    enum: ["queued", "analyzing", "done", "failed"],
  }).notNull(),
  detail: text("detail").notNull(),
  // Latest close (2026-12-23): refreshed by the open-interface
  // self-fetch (refreshPricesOnOpen), refreshTrackingPrices or
  // updateTrackingPrices. Display-only overlay —
  // never overwrites detail.basePrice/baseDate, scenario values, or the
  // 風報比／安全邊際 basis, and never enters sync payloads. Null/"" until
  // the first successful refresh; holidays keep the last trading day.
  latestPrice: real("latest_price"),
  latestPriceDate: text("latest_price_date").notNull().default(""),
  latestPriceSource: text("latest_price_source").notNull().default(""),
  latestPriceUpdatedAt: integer("latest_price_updated_at", {
    mode: "timestamp_ms",
  }),
  taskId: text("task_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------------------------------------------------------------------------
// 深度調研 (stage A minimal prototype, 2026-12-18 architecture doc).
// Three-layer memory: per-stock tables (sessions/stages/turns/ledger/
// conclusions) never reference another stock's rows; shared background
// lives in background_entries (layer global/industry) + industry_packs;
// proposals queue per-stock findings for promotion into the shared layer
// under action-layer anti-pollution checks. research_log is the automatic
// measurement/audit log every research write appends to.
// ---------------------------------------------------------------------------

export const researchSessions = sqliteTable("research_sessions", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  industryPrimary: text("industry_primary").notNull().default(""),
  // Company value-chain layer （三未通過修正一， 2026-12-22): 元件/模組/系統/
  // 軟體平台/服務/跨層通用； "" = 待人工判定 (never guessed). Generation may
  // cite same-layer + 跨層通用 entries as judgement basis; other layers
  // only as labelled upstream/downstream transmission material.
  valueChainLayer: text("value_chain_layer").notNull().default(""),
  // Company subclass profile （階段 A, 2026-12-23): JSON string[] subclass
  // tags from the governed vocabulary (first = primary), basis sentence,
  // classifier + date. Company layer only: never enters the pack, never
  // reused across stocks, never recycled. "" / [] = 待人工分類.
  subclassTags: text("subclass_tags").notNull().default("[]"),
  subclassBasis: text("subclass_basis").notNull().default(""),
  subclassClassifiedBy: text("subclass_classified_by").notNull().default(""),
  subclassClassifiedAt: text("subclass_classified_at").notNull().default(""),
  industrySecondary: text("industry_secondary").notNull().default("[]"),
  packId: text("pack_id"),
  previousSessionId: text("previous_session_id"),
  status: text("status", {
    enum: ["active", "archived", "decided"],
  })
    .notNull()
    .default("active"),
  entrySource: text("entry_source").notNull().default("research"),
  diagnosisScore: integer("diagnosis_score"),
  diagnosisAnswers: text("diagnosis_answers").notNull().default("[]"),
  // Muse grading lifecycle for the diagnosis: "" = not submitted (answers
  // may be drafted), "pending" = submitted, grading task in flight,
  // "graded" = scores/comments written back. The user never self-scores.
  diagnosisGradingStatus: text("diagnosis_grading_status")
    .notNull()
    .default(""),
  // Diagnosis confusion points (v2.1 限縮版生成）: [{question, confusion,
  // targetStage, confidence}] written by the diagnosis grading task (and
  // backfilled from follow-up confusions for sessions graded before this
  // column existed). Generation targets these confusions per stage.
  diagnosisConfusions: text("diagnosis_confusions").notNull().default("[]"),
  // Stage-question generation state machine: none / generating /
  // checking (adversarial check) / ready / partial / failed. The basis
  // JSON records the diagnosis score, path mode, pack entry count, seed
  // source, candidate questions awaiting the adversarial check, metrics
  // (search count, reference rate, glossary reuse), refusal and
  // misjudgment flags. Template questions stay in place until a
  // generated set passes the adversarial check.
  generationStatus: text("generation_status").notNull().default("none"),
  generationAt: integer("generation_at", { mode: "timestamp_ms" }),
  generationBasis: text("generation_basis").notNull().default("{}"),
  pathMode: text("path_mode"),
  currentStage: integer("current_stage").notNull().default(1),
  decision: text("decision", { enum: ["promote", "eliminate", "observe"] }),
  decisionReason: text("decision_reason").notNull().default(""),
  // Phase-1 decision parameters (all optional, never block the decision):
  // symmetric reason vocabulary + confidence in THIS decision + next
  // verification point type; vocab_version pins the vocabulary edition.
  decisionReasonPrimary: text("decision_reason_primary").notNull().default(""),
  decisionConfidence: text("decision_confidence").notNull().default(""),
  verificationPointType: text("verification_point_type").notNull().default(""),
  decisionVocabVersion: integer("decision_vocab_version").notNull().default(0),
  reopenConditions: text("reopen_conditions").notNull().default("[]"),
  observeVerification: text("observe_verification").notNull().default(""),
  observeDate: text("observe_date"),
  conclusionValidUntil: text("conclusion_valid_until"),
  validityTier: text("validity_tier").notNull().default("medium"),
  // Explicit "research fully completed" flag (2026-12-21 sync proposal):
  // 1 only when diagnosis is graded + all five stages are confirmed/half
  // + the three-question conclusion is answered and graded with no
  // pending follow-ups. Maintained by recomputeCompleteness in
  // research.ts; it is the ONLY trigger for level-3 research_complete
  // sync content (decided status / completeness 100 alone never qualify),
  // and it clears again if content changes break the criteria.
  completeFlag: integer("complete_flag").notNull().default(0),
  // Stage-4 moat evidence pack （護城河證據包， 2026-12-22 proposal):
  // JSON {callRecord, collectionSearchCount, reuseSource, items[],
  // stage4{...}}. Company-layer items live only here (this stock's
  // workspace, never reused across stocks, never synced, never in the
  // data bundle); industry-layer items additionally enter the industry
  // pack as proposed entries via the existing proposal flow. Call
  // quotes are short excerpts with source+date, never full transcripts.
  moatEvidencePack: text("moat_evidence_pack").notNull().default("{}"),
  completenessScore: integer("completeness_score").notNull().default(0),
  completenessBreakdown: text("completeness_breakdown")
    .notNull()
    .default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
});

export const researchStages = sqliteTable("research_stages", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  stage: integer("stage").notNull(),
  state: text("state", {
    enum: [
      "not_started",
      "in_progress",
      "confirmed",
      "half",
      "unlearned",
      "skipped",
    ],
  })
    .notNull()
    .default("not_started"),
  checkpointQ: text("checkpoint_q").notNull().default(""),
  checkpointAnswer: text("checkpoint_answer").notNull().default(""),
  checkpointScore: integer("checkpoint_score"),
  checkpointReason: text("checkpoint_reason").notNull().default(""),
  // Same Muse grading lifecycle as the diagnosis, per checkpoint/retest.
  checkpointGradingStatus: text("checkpoint_grading_status")
    .notNull()
    .default(""),
  // Generated-question metadata (v2.1): source template/generated (log
  // and targeting metrics only, not a permanent UI badge), which
  // conclusion question this stage scaffolds (stage 4→Q2, 2→Q3, 3→Q1),
  // whether the question targets a diagnosis confusion, and the
  // read-only industry-pack reference list [{entryId, summary}] shown
  // as pre-reading. Only active (gate-passed) entries may be referenced.
  checkpointQSource: text("checkpoint_q_source")
    .notNull()
    .default("template"),
  scaffolds: text("scaffolds").notNull().default(""),
  confusionTarget: integer("confusion_target").notNull().default(0),
  referenceEntries: text("reference_entries").notNull().default("[]"),
  reteachNote: text("reteach_note").notNull().default(""),
  retestQ: text("retest_q").notNull().default(""),
  // Post-reteach targeted retest generation (2026-12-18): the retest is
  // no longer pre-written at diagnosis time. When checkpoint follow-ups
  // end half-understood, a separate generation task writes a question
  // against the user's actual answers + reteach note; deterministic
  // anchor validation and an adversarial check must pass before it is
  // presented. `retest_q_source` records targeted vs labelled fallback
  // (legacy reserve question / template); the basis JSON holds the
  // generation id, attempt, fallback candidate, staged candidate and
  // check issues. Legacy rows keep "" so answered retest records and
  // hidden pre-2026-12-18 reserve questions are preserved as-is.
  retestQSource: text("retest_q_source").notNull().default(""),
  retestGenerationStatus: text("retest_generation_status")
    .notNull()
    .default(""),
  retestGenerationBasis: text("retest_generation_basis")
    .notNull()
    .default("{}"),
  retestGenerationAt: integer("retest_generation_at", {
    mode: "timestamp_ms",
  }),
  retestAnswer: text("retest_answer").notNull().default(""),
  retestScore: integer("retest_score"),
  retestReason: text("retest_reason").notNull().default(""),
  retestGradingStatus: text("retest_grading_status").notNull().default(""),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const researchTurns = sqliteTable("research_turns", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  turnNo: integer("turn_no").notNull(),
  stage: integer("stage"),
  kind: text("kind").notNull(),
  userText: text("user_text").notNull().default(""),
  assistantSummary: text("assistant_summary").notNull().default(""),
  sources: text("sources").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const researchLedger = sqliteTable("research_ledger", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  kind: text("kind", {
    enum: ["hypothesis", "open_question", "evidence_for", "evidence_against"],
  }).notNull(),
  content: text("content").notNull(),
  stage: integer("stage"),
  status: text("status", { enum: ["open", "resolved"] })
    .notNull()
    .default("open"),
  sourceEntryId: text("source_entry_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
});

export const researchConclusions = sqliteTable("research_conclusions", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  q1Text: text("q1_text").notNull().default(""),
  q1Score: integer("q1_score"),
  q1Comment: text("q1_comment").notNull().default(""),
  q2Text: text("q2_text").notNull().default(""),
  q2Score: integer("q2_score"),
  q2Comment: text("q2_comment").notNull().default(""),
  q3Text: text("q3_text").notNull().default(""),
  q3Score: integer("q3_score"),
  q3Comment: text("q3_comment").notNull().default(""),
  // Muse grading lifecycle for the three questions ("" / pending / graded).
  gradingStatus: text("grading_status").notNull().default(""),
  // Weakness supplementary explanation （弱項補充說明） written when the
  // conclusion follow-up rounds end (clarified or 2-round half): weak
  // concepts (low score / half / unanswered), the correct mechanism,
  // how they relate across the three questions, and what is still
  // missing. "" until the follow-up threads finish.
  weaknessSummary: text("weakness_summary").notNull().default(""),
  strongestCounter: text("strongest_counter").notNull().default(""),
  nextVerification: text("next_verification").notNull().default(""),
  basisEntryIds: text("basis_entry_ids").notNull().default("[]"),
  delayedRetestDue: text("delayed_retest_due"),
  delayedRetestResult: text("delayed_retest_result"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Dynamic follow-up questions （動態追問）: when Muse grades a diagnosis /
// checkpoint / retest / three-question answer below 2 or with a key
// confusion, one targeted follow-up is generated against that answer and
// shown under the original question. At most 2 rounds per question
// (target_key: diagnosis:<0-2> / checkpoint:<stage> / retest:<stage> /
// conclusion:<0-2>); still unclarified after round 2 stores a reteach
// note and marks the question half-understood without blocking progress.
// The parent question's score is overwritten with the post-follow-up
// final score, so totals / stage state / completeness use the final.
export const researchFollowups = sqliteTable("research_followups", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  scope: text("scope", {
    enum: ["diagnosis", "checkpoint", "retest", "conclusion"],
  }).notNull(),
  targetKey: text("target_key").notNull(),
  round: integer("round").notNull(),
  question: text("question").notNull(),
  confusion: text("confusion").notNull().default(""),
  answer: text("answer").notNull().default(""),
  scoreBefore: integer("score_before"),
  score: integer("score"),
  comment: text("comment").notNull().default(""),
  clarified: integer("clarified"),
  reteachNote: text("reteach_note").notNull().default(""),
  halfMarked: integer("half_marked").notNull().default(0),
  status: text("status", {
    enum: ["pending_answer", "pending_grading", "graded"],
  })
    .notNull()
    .default("pending_answer"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const industryPacks = sqliteTable("industry_packs", {
  id: text("id").primaryKey(),
  sector: text("sector").notNull().default(""),
  industry: text("industry").notNull(),
  labelSource: text("label_source").notNull().default("system"),
  stockCountInUniverse: integer("stock_count_in_universe"),
  parentPackId: text("parent_pack_id"),
  splitFrom: text("split_from"),
  lastMaintainedAt: integer("last_maintained_at", { mode: "timestamp_ms" }),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const backgroundEntries = sqliteTable("background_entries", {
  id: text("id").primaryKey(),
  layer: text("layer", { enum: ["global", "industry"] }).notNull(),
  packId: text("pack_id"),
  section: text("section").notNull(),
  content: text("content").notNull(),
  entryClass: text("entry_class", { enum: ["fact", "judgment"] }).notNull(),
  // Entry value-chain layer （三未通過修正一）: required at proposal time,
  // confirmed at promotion; "" only on legacy rows awaiting the stock
  // marking action. 跨層通用 needs per-entry justification.
  valueChainLayer: text("value_chain_layer").notNull().default(""),
  // Subclass applicability tags （階段 A, 2026-12-23): JSON string[] from
  // the governed per-industry vocabulary; scope specific/generic is
  // orthogonal to cross-layer generic. Stock marking is provisional
  // (no spot-check; batch review triggers recorded in measurement).
  subclassTags: text("subclass_tags").notNull().default("[]"),
  subclassScope: text("subclass_scope").notNull().default(""),
  subclassTaggedBy: text("subclass_tagged_by").notNull().default(""),
  subclassTaggedAt: text("subclass_tagged_at").notNull().default(""),
  tagConfidence: text("tag_confidence").notNull().default(""),
  tagProvisional: integer("tag_provisional").notNull().default(0),
  origin: text("origin").notNull().default("local"),
  // Applicability conditions （階段 C, 2026-12-23): JSON string[] applies /
  // not-applies situation features + basis. Conditions describe the
  // situation, never a company name or the judgement conclusion, and
  // never enter the question stem; generation selection scores them.
  // Empty = not yet backfilled (transitional scoring by subclass only).
  appliesWhen: text("applies_when").notNull().default("[]"),
  notAppliesWhen: text("not_applies_when").notNull().default("[]"),
  applicabilityBasis: text("applicability_basis").notNull().default(""),
  // Snapshot identity （階段 B): master-pack entry id for origin=snapshot
  // rows and the content hash aligning local / snapshot / recycled
  // copies of the same mechanism. "" on purely local legacy rows.
  snapshotEntryId: text("snapshot_entry_id").notNull().default(""),
  contentHash: text("content_hash").notNull().default(""),
  sourceUrls: text("source_urls").notNull().default("[]"),
  // Source split （深度報告沉澱提案 §7, 2026-12-23): mechanism_sources is
  // JSON [{url, level?, date?}] of industry-level sources the mechanism
  // stands on (>=1 required for origin=local_report); evidence_support
  // is JSON [{url, date?}] of company filings/calls that only
  // corroborate and never count toward mechanism-source independence.
  // evidence_support stays local: snapshot export ships mechanism
  // sources only, so a filing URL never identifies the origin company
  // downstream. Legacy rows carry "[]" (unsplit; source_urls rules).
  mechanismSources: text("mechanism_sources").notNull().default("[]"),
  evidenceSupport: text("evidence_support").notNull().default("[]"),
  sourceLevel: text("source_level").notNull().default("single_secondary"),
  sourceDate: text("source_date"),
  verifiedDate: text("verified_date"),
  expiresAt: text("expires_at"),
  reviewTrigger: text("review_trigger").notNull().default(""),
  status: text("status", {
    enum: ["active", "proposed", "superseded", "conflict", "retired"],
  })
    .notNull()
    .default("proposed"),
  supersededBy: text("superseded_by"),
  conflictWith: text("conflict_with").notNull().default("[]"),
  originSessionId: text("origin_session_id"),
  correctionNote: text("correction_note").notNull().default(""),
  correctedAt: integer("corrected_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const proposals = sqliteTable("proposals", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  entryId: text("entry_id").notNull(),
  targetLayer: text("target_layer").notNull(),
  impact: text("impact", { enum: ["high", "normal"] })
    .notNull()
    .default("normal"),
  basisSummary: text("basis_summary").notNull().default(""),
  evidenceSupport: text("evidence_support").notNull().default(""),
  systemSuggestion: text("system_suggestion").notNull().default("hold"),
  suggestionReason: text("suggestion_reason").notNull().default(""),
  decision: text("decision", { enum: ["promoted", "held"] }),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const researchLog = sqliteTable("research_log", {
  id: text("id").primaryKey(),
  sessionId: text("session_id"),
  eventType: text("event_type").notNull(),
  payload: text("payload").notNull().default("{}"),
  // B0 audit spot-check mark (2026-12-19): "" = unmarked, otherwise
  // correct / incorrect / doubtful, set by the user in the audit-log
  // viewer. Marks are records only — no error-rate auto-judgement.
  auditMark: text("audit_mark").notNull().default(""),
  auditMarkedAt: integer("audit_marked_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per market-level tracking-schedule operation (create /
// remove / restore / repair trigger), persisted as an outbox
// (2026-12-22 schedule-sync repair proposal; 2026-12-24 market
// dispatch): a tracking-list change declares the market's desired
// state (present = the market's fixed 4 jobs exist with body list =
// snapshot, absent = snapshot empty, market jobs removed) and the
// main-chat patrol (every 10 minutes) converges cron + Goals
// tracking idempotently — the interface-spawned task environment
// cannot cron.add/update (no durable presentation chat owner) or
// send messages, so it only accelerates the handoff. At most one
// unfinished op per market: a newer change supersedes older ops.
// Removal ops outlive the deleted tracked_stocks row, which is why
// this is its own table.
export const trackingScheduleOps = sqliteTable("tracking_schedule_ops", {
  id: text("id").primaryKey(),
  stockId: text("stock_id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  operation: text("operation", {
    enum: ["create", "remove", "restore", "repair"],
  }).notNull(),
  desired: text("desired", { enum: ["present", "absent"] })
    .notNull()
    .default("present"),
  status: text("status", {
    enum: ["pending", "claimed", "verified", "failed", "superseded"],
  }).notNull(),
  cronId: text("cron_id").notNull().default(""),
  // JSON array text of the verified-present (create) or removed
  // (remove) job ids; cron_id stays the comma-joined legacy mirror.
  cronIds: text("cron_ids").notNull().default("[]"),
  // Market op snapshot JSON ({kind:"market", market:"tw"|"us",
  // schedule:[fixed rows], stocks:[{id,code,name}], trigger}) taken
  // when the op was created (2026-12-24 market dispatch): the patrol
  // edits the market task list to this snapshot. Legacy per-stock
  // ops carry an old config snapshot / empty value and converge as
  // market ops against the current list.
  configJson: text("config_json").notNull().default(""),
  goalId: text("goal_id").notNull().default(""),
  goalSlug: text("goal_slug").notNull().default(""),
  attempts: integer("attempts").notNull().default(0),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
  error: text("error").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the opt-in sync client's persisted
// state as raw JSON strings, byte-for-byte the shapes the sync-client
// core parses: `lock_raw` is the lock record written by the consent flow
// (lock:false; absent row/column = fresh install awaiting consent) and
// `state_raw` is the full client state (consent record, anonymous
// install id/key, outbound queue, sent hashes, retry bookkeeping).
// Stored in the space DB because a fresh install's artifact directory
// can be a read-only filesystem (EROFS on mkdir), which previously made
// consent impossible to record. The hand-placed sync-lock.json file
// (使用者 local lock:true) is still read on every gate check and takes
// precedence over this row: a file lock:true / corrupt file blocks all
// sync regardless of DB contents, and no code path writes any sync file.
export const syncClientState = sqliteTable("sync_client_state", {
  id: integer("id").primaryKey(),
  lockRaw: text("lock_raw"),
  stateRaw: text("state_raw"),
  // Single-flight registration claim (2026-12-21 duplicate-install fix):
  // before POST /v1/register, the registering action atomically claims
  // this row (UPDATE ... WHERE register_claim IS NULL OR expired);
  // concurrent consent/flush actions that lose the claim poll the DB
  // and reuse the install id the winner persisted instead of creating
  // another backend install. Cleared by the winner after registering;
  // a stale claim expires so a crashed registration cannot wedge sync.
  registerClaim: text("register_claim"),
  registerClaimAt: integer("register_claim_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the centrally published screening /
// featured list release applied on a consented install (2026-12-22
// subscription switch): which release is applied, its base dates, and
// the last authorized release-check outcome. A failed check keeps the
// previously applied release and records the failure here so the UI can
// quietly label the old base date. Locked (local production) installs
// never write this row and never call the backend.
export const listReleaseState = sqliteTable("list_release_state", {
  id: integer("id").primaryKey(),
  appliedReleaseId: text("applied_release_id"),
  baseDates: text("base_dates").notNull().default("{}"),
  publishedAt: text("published_at"),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
  lastStatus: text("last_status").notNull().default(""),
  lastError: text("last_error").notNull().default(""),
  // Download-burst guard (2026-12-29): JSON {failures,blockedSequence,
  // nextRetryAt,packFailures,packBlockedSequence,packNextRetryAt,...}.
  // Persisted so force/manual/scheduled checks cannot re-download the
  // same failing sequence (or pack-only bundle) in a tight loop.
  releaseGuardState: text("release_guard_state").notNull().default(""),
  // Open-interface self-fetch price refresh (2026-12-23 架構修正）:
  // per-market last attempt as JSON in price_refresh_state
  // ({US|TW:{target,attemptedAt,status,fetchedDate}}) so a holiday /
  // lagging-data target or an HTTP 429 is not refetched on every
  // open; price_refresh_targets / last_attempt_at / last_status are
  // a human-readable summary of the same attempt. Columns renamed
  // from the removed price-pack check state by migration 0031; no
  // personal data, prices themselves live on the universe/tracking.
  priceRefreshState: text("price_refresh_state").notNull().default(""),
  priceRefreshTargets: text("price_refresh_targets").notNull().default(""),
  priceRefreshLastAttemptAt: integer("price_refresh_last_attempt_at", {
    mode: "timestamp_ms",
  }),
  priceRefreshLastStatus: text("price_refresh_last_status")
    .notNull()
    .default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Stocks this install itself joined into the universe （加入母體第一步，
// 2026-12-22 proposal): one row per stock keyed `US:CODE` / `TW:CODE`,
// recorded when joinUniverse succeeds (ready) or is awaiting the
// centrally produced first report (pending). This local own-join list
// is what getScreening filters on: the shared weekly release may carry
// other installs' joined stocks (source="joined"), and only rows here
// (or currently tracked stocks) make a joined stock visible on this
// install. Removing tracking / deleting research does NOT delete the
// row (the backend keeps the joined record until 90 days unreferenced);
// a denied (unconsented) install never writes a row.
export const universeJoins = sqliteTable("universe_joins", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  name: text("name").notNull(),
  purpose: text("purpose", { enum: ["tracking", "research"] }).notNull(),
  status: text("status", { enum: ["ready", "pending"] }).notNull(),
  joinedAt: integer("joined_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// DEPRECATED (2026-12-24 定案市場任務派工、取消客製化):
// formerly the user-adjustable tracking-schedule config. The fixed
// market schedule lives in actions.ts FIXED_MARKET_SCHEDULE; this
// table is kept untouched (no migration, no reads/writes).
export const trackingScheduleConfig = sqliteTable(
  "tracking_schedule_config",
  {
    id: integer("id").primaryKey(),
    value: text("value").notNull(),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
);

// Industry-pack contribution outbox （階段 B 回收， 2026-12-23): one row
// per locally promoted entry awaiting POST /v1/pack/contribute.
// content_hash is the idempotency key (unique); status queued / sent /
// acked / rejected. Flushed only under the research-level consent
// (level3); locked / unconsented
// installs keep rows queued and send nothing. The payload is the
// judgement-level mechanism + dual sources only — company-layer
// evidence never enters this table.
export const packOutbox = sqliteTable("pack_outbox", {
  id: text("id").primaryKey(),
  entryId: text("entry_id").notNull(),
  contentHash: text("content_hash").notNull(),
  payload: text("payload").notNull(),
  originCode: text("origin_code").notNull().default(""),
  originMarket: text("origin_market").notNull().default(""),
  status: text("status", {
    enum: ["queued", "sent", "acked", "rejected"],
  })
    .notNull()
    .default("queued"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error").notNull().default(""),
  nextRetryAt: integer("next_retry_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Single-row table (id = 1) holding the applied industry-pack snapshot
// state （階段 B 快照配送）: release sequence, vocabulary version,
// publish/apply times, merged entry count, local-priority conflict /
// shadow counts and retired count from the last merge. Management
// measurement reads expiry (>28 days) from published_at; the research
// page never shows snapshot or cold-start state.
export const packSnapshotState = sqliteTable("pack_snapshot_state", {
  id: integer("id").primaryKey(),
  sequence: integer("sequence"),
  vocabVersion: integer("vocab_version").notNull().default(0),
  publishedAt: text("published_at"),
  appliedAt: integer("applied_at", { mode: "timestamp_ms" }),
  entryCount: integer("entry_count").notNull().default(0),
  conflictCount: integer("conflict_count").notNull().default(0),
  shadowCount: integer("shadow_count").notNull().default(0),
  retiredCount: integer("retired_count").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 調研觀點融合一期 (2026-12-23): decision four parameters (all optional,
// symmetric reason vocabulary with vocab_version), summary-card versions
// with revisit closure, and canonical 分歧座標 axes + answers. Phase-1
// data must never be used retroactively for group aggregation (proposal
// section 4); no new sync event type carries these fields — they only
// ride the existing research_complete detail under existing consent.
export const researchDecisionSummaries = sqliteTable(
  "research_decision_summaries",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    version: integer("version").notNull(),
    previousId: text("previous_id").notNull().default(""),
    decision: text("decision").notNull(),
    reasonPrimary: text("reason_primary").notNull().default(""),
    confidence: text("confidence").notNull().default(""),
    verificationPointType: text("verification_point_type")
      .notNull()
      .default(""),
    verificationDate: text("verification_date").notNull().default(""),
    verificationLabel: text("verification_label").notNull().default(""),
    completenessScore: integer("completeness_score").notNull().default(0),
    halfStages: text("half_stages").notNull().default("[]"),
    note: text("note").notNull().default(""),
    vocabVersion: integer("vocab_version").notNull().default(1),
    revisitResult: text("revisit_result").notNull().default(""),
    revisitDecisionChanged: integer("revisit_decision_changed"),
    revisitAt: integer("revisit_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
);

// Canonical 分歧座標 axis registry: proposed -> active -> expired ->
// retired; ids never reused, merges record alias_of. Generation may only
// reference existing ids, never auto-create axes. Presentation requires
// the quality rubric (dual checkable sources+dates, comparable evidence,
// falsifiable verification event, unexpired, stage-relevant).
export const divergenceAxes = sqliteTable("divergence_axes", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  stage: integer("stage").notNull(),
  issue: text("issue").notNull(),
  optionA: text("option_a").notNull(),
  optionB: text("option_b").notNull(),
  sourceA: text("source_a").notNull().default(""),
  sourceDateA: text("source_date_a").notNull().default(""),
  sourceB: text("source_b").notNull().default(""),
  sourceDateB: text("source_date_b").notNull().default(""),
  verificationEvent: text("verification_event").notNull().default(""),
  evidenceComparable: integer("evidence_comparable").notNull().default(0),
  stageRelevant: integer("stage_relevant").notNull().default(0),
  status: text("status", {
    enum: ["proposed", "active", "expired", "retired"],
  })
    .notNull()
    .default("proposed"),
  aliasOf: text("alias_of").notNull().default(""),
  statusBasis: text("status_basis").notNull().default(""),
  expiresAt: text("expires_at").notNull().default(""),
  decisiveEventAt: text("decisive_event_at").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const divergenceAnswers = sqliteTable("divergence_answers", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  axisId: text("axis_id").notNull(),
  stage: integer("stage").notNull(),
  choice: text("choice", {
    enum: ["a", "b", "neither", "other", "skipped"],
  }).notNull(),
  otherText: text("other_text").notNull().default(""),
  answeredAt: integer("answered_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 延遲複檢一期 (2026-12-23, 定案): post-decision recheck questions
// delivered independently of the conclusion card. Two kinds share one
// table: kind=event (only tier-1 decisive tracking events, event_level
// must be 1) and kind=delayed (the delayed-retest due date reached).
// Global cap 2 delivered per rolling 7 days; a delivered question
// expires 14 days after delivery (expired = hidden, no deduction).
// Delivery proactively notifies the user (spawned task final reply
// reaches the main conversation); grading writes score/comment plus an
// impact note shown only after answering （先答後顯示判讀）, then the UI
// guides the user to update the decision / summary card. Phase-1 data
// is local only: no new sync event type carries these fields.
export const researchRecheckQuestions = sqliteTable(
  "research_recheck_questions",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    code: text("code").notNull(),
    name: text("name").notNull().default(""),
    market: text("market", { enum: ["US", "TW"] }).notNull(),
    kind: text("kind", { enum: ["event", "delayed"] })
      .notNull()
      .default("event"),
    eventLevel: integer("event_level").notNull().default(0),
    eventTitle: text("event_title").notNull().default(""),
    eventSummary: text("event_summary").notNull().default(""),
    sourceUrl: text("source_url").notNull().default(""),
    eventDate: text("event_date").notNull().default(""),
    dedupeKey: text("dedupe_key").notNull().default(""),
    question: text("question").notNull().default(""),
    status: text("status", {
      enum: [
        "generating",
        "pending_answer",
        "pending_grading",
        "graded",
        "expired",
        "failed",
      ],
    })
      .notNull()
      .default("generating"),
    answer: text("answer").notNull().default(""),
    score: integer("score"),
    comment: text("comment").notNull().default(""),
    impactNote: text("impact_note").notNull().default(""),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
    gradedAt: integer("graded_at", { mode: "timestamp_ms" }),
    notifiedAt: integer("notified_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
);

// Deep-report sedimentation registry （深度報告沉澱產業包提案， 2026-12-23):
// one row per (report_key, report_hash) registered at report write time
// (saveScreeningAnalysis / universe-join write-back). The content hash
// is the anti-re-extraction key: rewriting the identical report never
// re-registers, a changed report is a new row. status registered =
// industry mapped to a governed pack, sedimentation candidates may be
// submitted (max 2 per report hash, proposed only, never auto-promoted,
// never through recyclingGate/outbox/backend — locked zero-return is
// untouched); pending_vocab = industry unmapped, held in
// industry_vocab_pending, no pack auto-created. candidate_count /
// accepted_count accumulate submissions against this report hash.
export const reportSedimentationLog = sqliteTable("report_sedimentation_log", {
  id: text("id").primaryKey(),
  reportKey: text("report_key").notNull(),
  code: text("code").notNull(),
  market: text("market", { enum: ["US", "TW"] }).notNull(),
  reportHash: text("report_hash").notNull(),
  industryRaw: text("industry_raw").notNull().default(""),
  mappedIndustry: text("mapped_industry").notNull().default(""),
  mappingVersion: text("mapping_version").notNull().default(""),
  status: text("status", {
    enum: ["registered", "pending_vocab", "submitted"],
  })
    .notNull()
    .default("registered"),
  candidateCount: integer("candidate_count").notNull().default(0),
  acceptedCount: integer("accepted_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Unmapped report-industry clusters awaiting vocabulary governance
// （深度報告沉澱提案 §5): one row per raw/canonical cluster label that
// does not resolve to a governed industry pack. report_keys is the JSON
// set of distinct report keys seen; a cluster becomes proposal-ready
// at >=5 reports or >=10 qualified candidates (使用者 2026-12-23) —
// proposal only, a new industry/subclass still needs owner
// confirmation, never auto-created.
export const industryVocabPending = sqliteTable("industry_vocab_pending", {
  id: text("id").primaryKey(),
  rawIndustry: text("raw_industry").notNull(),
  reportKeys: text("report_keys").notNull().default("[]"),
  reportCount: integer("report_count").notNull().default(0),
  candidateCount: integer("candidate_count").notNull().default(0),
  status: text("status", {
    enum: ["pending", "proposal_ready", "resolved"],
  })
    .notNull()
    .default("pending"),
  mappedIndustry: text("mapped_industry").notNull().default(""),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Unified review decision log （深度報告沉澱提案 §8): every
// applyUnifiedReviewDecisions outcome across the three sources
// (local_proposed / local_report / backend_recycled), including
// red-line-blocked promotions, with reviewer reason and measured
// duration so review cost is auditable before the Monday snapshot.
export const unifiedReviewDecisions = sqliteTable("unified_review_decisions", {
  id: text("id").primaryKey(),
  entryId: text("entry_id").notNull(),
  source: text("source", {
    enum: ["local_proposed", "local_report", "backend_recycled"],
  }).notNull(),
  decision: text("decision", { enum: ["promote", "retire", "merged"] }).notNull(),
  outcome: text("outcome").notNull().default(""),
  reason: text("reason").notNull().default(""),
  durationMs: integer("duration_ms").notNull().default(0),
  redLineFlags: text("red_line_flags").notNull().default("[]"),
  reviewer: text("reviewer").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Management-page install/update operations (2026-12-24): one row per
// triggered install.py run (plan = read-only check, update = apply
// program files only). requestInstallOperation writes the row (running)
// before spawning the agent task and stores its taskId; the task must
// write the outcome back through reportInstallOperation (result_json =
// summary JSON: has-update/diff counts and file lists/commit SHAs/
// staged health for plan, applied commit/removed-file count/health for
// update). getInstallOperation reconciles a task that ended without
// writing back into failed, so the management page never shows a
// forever-running operation. History rows are kept; the page shows the
// latest one.
export const installOperations = sqliteTable("install_operations", {
  id: text("id").primaryKey(),
  operation: text("operation", { enum: ["plan", "update"] }).notNull(),
  status: text("status", {
    enum: ["pending", "running", "done", "failed"],
  }).notNull(),
  taskId: text("task_id").notNull().default(""),
  resultJson: text("result_json").notNull().default(""),
  error: text("error").notNull().default(""),
  startedAt: integer("started_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
