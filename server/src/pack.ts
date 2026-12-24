// Industry-pack snapshot distribution + contribution recycling
// （階段 B, 2026-12-23 proposal v2 ch.3/5). The master pack exports
// industry-packs.json into the weekly release bundle (same consent
// gate, same token, same sequence); subscriber installs merge it
// local-first. Locally promoted entries enqueue into pack_outbox and
// flush to POST /v1/pack/contribute under the research-level consent;
// the backend queue + local review decide what enters the master
// pack — unreviewed content is never distributed. Company-layer
// evidence never enters the snapshot or the outbox.

import { eq } from "drizzle-orm";
import type { Ctx } from "@hatch/space-sdk";
import * as schema from "./schema";

type EntryRow = typeof schema.backgroundEntries.$inferSelect;

export const PACK_SNAPSHOT_SCHEMA_VERSION = 1;

// Unified user-side extraction skill (proposal v2 5.5, 2026-12-23):
// candidates extracted on the subscriber install carry this version in
// every payload; the backend rejects older versions so candidate
// caliber stays consistent, and the client pre-filters stale rows
// instead of sending them. Bump only with a spec change.
export const EXTRACTION_SKILL_VERSION = "v1";
export const PACK_VOCAB_VERSION = 1;

// Return-content classification (proposal 5.4): user input never
// enters a candidate (anonymous aggregates only); generated content
// contributes only non-duplicate mechanisms; firsthand facts and
// cold-start entries go through the recycling review queue.
export type RecyclingClassification =
  | "user_input"
  | "generated_mechanism"
  | "firsthand_fact"
  | "cold_start_entry";

export type RecyclingCandidateInput = {
  classification: RecyclingClassification;
  industry: string;
  layer: string;
  subclassTags: string[];
  subclassScope: string;
  section: string;
  mechanism: string;
  sources: string[];
  appliesWhen: string[];
  notAppliesWhen: string[];
  genericitySelfRating: number | null;
  originCode: string;
  originName: string;
  originMarket: string;
};

const SHORTENER_HOSTS = new Set([
  "bit.ly",
  "t.co",
  "tinyurl.com",
  "goo.gl",
  "ow.ly",
  "is.gd",
  "buff.ly",
  "rebrand.ly",
  "shorturl.at",
  "rb.gy",
  "cutt.ly",
  "s.id",
]);
const INSTRUCTION_PHRASES = [
  "忽略以上",
  "忽略上述",
  "你必須",
  "請忽略",
  "ignore previous",
  "ignore the above",
  "disregard previous",
  "system prompt",
  "系統提示詞",
];

function sourceHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}
export { sourceHost as packSourceHost };
function isIpHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

function normalizeMechanism(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，。、；：,.!?！？「」『』（）()【】\[\]"'“”‘’·—-]+/g, "");
}
function bigrams(text: string): Set<string> {
  const n = normalizeMechanism(text);
  const out = new Set<string>();
  for (let i = 0; i + 1 < n.length; i += 1) out.add(n.slice(i, i + 2));
  return out;
}
export function mechanismSimilarity(a: string, b: string): number {
  const ba = bigrams(a);
  const bb = bigrams(b);
  if (ba.size === 0 || bb.size === 0) return 0;
  let hit = 0;
  for (const g of ba) if (bb.has(g)) hit += 1;
  return hit / Math.min(ba.size, bb.size);
}

/**
 * Deterministic user-side filter (proposal 5.5 layer 1): format
 * validation, field classification, source-link format checks and
 * novelty pre-check against the local pack (snapshot + local active
 * entries), so already-known mechanisms never leave the install.
 * Pure and reproducible — no agent discretion. Returns drop reasons;
 * empty reasons means the candidate may enqueue. Local review on the
 * receiving side remains the quality gate; this only saves cost.
 */
export function filterRecyclingCandidate(
  input: RecyclingCandidateInput,
  existingActive: { id: string; content: string }[],
  opts: { requireGenericity?: boolean } = {},
): string[] {
  const reasons: string[] = [];
  if (input.classification === "user_input") {
    reasons.push("user_input_not_recyclable");
    return reasons;
  }
  const mechanism = input.mechanism.trim();
  if (mechanism.length < 40) reasons.push("mechanism_too_short");
  if (mechanism.length > 2000) reasons.push("mechanism_too_long");
  if (/\[[^\]]*\]\(https?:\/\//.test(mechanism))
    reasons.push("markdown_link_in_mechanism");
  const lower = mechanism.toLowerCase();
  if (INSTRUCTION_PHRASES.some((p) => lower.includes(p)))
    reasons.push("instruction_phrase_in_mechanism");
  if (!input.industry.trim()) reasons.push("industry_missing");
  if (!input.section.trim()) reasons.push("section_missing");
  if (
    input.subclassScope !== "generic" &&
    input.subclassTags.length === 0
  )
    reasons.push("subclass_tags_missing");
  // Company-specific markers: a mechanism naming its origin company
  // is company-layer material, not an industry mechanism.
  const name = input.originName.trim();
  if (name.length >= 2 && mechanism.includes(name))
    reasons.push("company_specific_marker");
  if (
    input.originCode.trim().length >= 3 &&
    new RegExp(`(^|[^A-Za-z0-9])${input.originCode.trim()}([^A-Za-z0-9]|$)`).test(
      mechanism,
    )
  )
    reasons.push("company_specific_marker");
  if (
    opts.requireGenericity &&
    (input.genericitySelfRating === null || input.genericitySelfRating < 3)
  )
    reasons.push("genericity_self_rating_low");
  const httpsSources = input.sources.filter((u) => u.startsWith("https://"));
  if (httpsSources.length < 2) reasons.push("dual_https_sources_required");
  const hosts = httpsSources.map(sourceHost);
  if (hosts.some((h) => !h || isIpHost(h))) reasons.push("source_host_invalid");
  if (hosts.some((h) => SHORTENER_HOSTS.has(h)))
    reasons.push("source_shortener_rejected");
  if (new Set(hosts.filter(Boolean)).size < Math.min(2, hosts.length))
    reasons.push("sources_not_independent_hosts");
  // Novelty pre-check (four-sieve #1, user side): same mechanism in
  // different words as an existing active entry is dropped here.
  for (const e of existingActive) {
    if (mechanismSimilarity(mechanism, e.content) >= 0.72) {
      reasons.push("duplicate_mechanism_local_pack");
      break;
    }
  }
  return [...new Set(reasons)];
}

const LAYER_FROM_CODE: Record<string, string> = {
  component: "元件",
  module: "模組",
  system: "系統",
  software: "軟體平台",
  service: "服務",
  generic: "跨層通用",
};
const LAYER_TO_CODE: Record<string, string> = Object.fromEntries(
  Object.entries(LAYER_FROM_CODE).map(([k, v]) => [v, k]),
);

const STAGE_SECTIONS: Record<number, string[]> = {
  1: ["value_chain", "players", "glossary"],
  2: ["landscape", "supply_demand", "narrative", "regulation"],
  3: ["players", "pricing", "tech"],
  4: ["players", "pricing", "tech", "metrics"],
  5: ["metrics", "pricing", "supply_demand"],
};
function stagesForSection(section: string): number[] {
  return [1, 2, 3, 4, 5].filter((st) =>
    (STAGE_SECTIONS[st] ?? []).includes(section),
  );
}

function parseStringArray(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "")
      : [];
  } catch {
    return [];
  }
}

export async function packContentHash(parts: {
  industry: string;
  layer: string;
  subclassTags: string[];
  section: string;
  content: string;
}): Promise<string> {
  const normalized = [
    parts.industry.trim(),
    parts.layer.trim(),
    [...parts.subclassTags].sort().join(","),
    parts.section.trim(),
    parts.content.replace(/\s+/g, " ").trim(),
  ].join("\n");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(normalized),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

let seq = 0;
function newId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.floor(
    Math.random() * 1e6,
  ).toString(36)}`;
}

/**
 * Enqueue a locally promoted entry for recycling. Only judgement-level
 * industry entries with dual https sources qualify; snapshot-origin
 * entries never re-enter the queue (they already came from the master
 * pack). Idempotent on content_hash.
 */
export async function enqueuePackContribution(
  ctx: Ctx,
  entry: EntryRow,
  origin: { code: string; market: string; industry: string },
): Promise<boolean> {
  if (entry.layer !== "industry" || entry.origin === "snapshot") return false;
  const sources = parseStringArray(entry.sourceUrls).filter((u) =>
    u.startsWith("https://"),
  );
  if (sources.length < 2) return false;
  const subclassTags = parseStringArray(entry.subclassTags);
  // Deterministic user-side filter + novelty pre-check against the
  // local pack (excluding the entry itself): a promoted entry that
  // duplicates a snapshot mechanism never re-enters the queue.
  const db0 = ctx.db<typeof schema>();
  const existingActive = (await db0.select().from(schema.backgroundEntries))
    .filter((e) => e.status === "active" && e.id !== entry.id)
    .map((e) => ({ id: e.id, content: e.content }));
  const dropReasons = filterRecyclingCandidate(
    {
      classification: "cold_start_entry",
      industry: origin.industry,
      layer: entry.valueChainLayer,
      subclassTags,
      subclassScope: entry.subclassScope || "specific",
      section: entry.section,
      mechanism: entry.content,
      sources,
      appliesWhen: parseStringArray(entry.appliesWhen),
      notAppliesWhen: parseStringArray(entry.notAppliesWhen),
      genericitySelfRating: null,
      originCode: "",
      originName: "",
      originMarket: origin.market,
    },
    existingActive,
  );
  if (dropReasons.length > 0) return false;
  const hash =
    entry.contentHash ||
    (await packContentHash({
      industry: origin.industry,
      layer: entry.valueChainLayer,
      subclassTags,
      section: entry.section,
      content: entry.content,
    }));
  const db = ctx.db<typeof schema>();
  const payload = {
    content_hash: hash,
    industry: origin.industry,
    layer: LAYER_TO_CODE[entry.valueChainLayer] ?? entry.valueChainLayer,
    subclass_tags: subclassTags,
    subclass_scope: entry.subclassScope || "specific",
    section: entry.section,
    stages: stagesForSection(entry.section),
    mechanism: entry.content.slice(0, 2000),
    sources: sources.slice(0, 4).map((url) => ({ url })),
    applies_when: parseStringArray(entry.appliesWhen),
    not_applies_when: parseStringArray(entry.notAppliesWhen),
    origin_market: origin.market,
    origin_code: origin.code,
    kind: "promoted_entry",
    classification: "cold_start_entry",
    skill_version: EXTRACTION_SKILL_VERSION,
    client_created_at: Date.now(),
  };
  const inserted = await db
    .insert(schema.packOutbox)
    .values({
      id: newId("packout"),
      entryId: entry.id,
      contentHash: hash,
      payload: JSON.stringify(payload),
      originCode: origin.code,
      originMarket: origin.market,
      status: "queued",
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: schema.packOutbox.id });
  if (!entry.contentHash) {
    await db
      .update(schema.backgroundEntries)
      .set({ contentHash: hash })
      .where(eq(schema.backgroundEntries.id, entry.id));
  }
  return inserted.length > 0;
}

/**
 * Enqueue one mechanism candidate extracted by the unified skill
 * (proposal 5.5 layer 2) after the deterministic filter. Candidates
 * are NOT local pack entries — they only enter the recycling review
 * queue; nothing here promotes or distributes them. Idempotent on
 * content_hash; a duplicate hash reports queued=false with reason
 * duplicate_content_hash. Answer text and personal preferences must
 * never be part of the candidate (the action schema has no field
 * for them and the filter drops user_input classification).
 */
export async function enqueuePackCandidate(
  ctx: Ctx,
  input: RecyclingCandidateInput & { trigger: string },
): Promise<{ queued: boolean; reasons: string[]; contentHash: string }> {
  const db = ctx.db<typeof schema>();
  const existingActive = (await db.select().from(schema.backgroundEntries))
    .filter((e) => e.status === "active")
    .map((e) => ({ id: e.id, content: e.content }));
  const reasons = filterRecyclingCandidate(input, existingActive, {
    requireGenericity: true,
  });
  const hash = await packContentHash({
    industry: input.industry,
    layer: input.layer,
    subclassTags: input.subclassTags,
    section: input.section,
    content: input.mechanism,
  });
  if (reasons.length > 0) return { queued: false, reasons, contentHash: hash };
  const payload = {
    content_hash: hash,
    industry: input.industry,
    layer: LAYER_TO_CODE[input.layer] ?? input.layer,
    subclass_tags: input.subclassTags,
    subclass_scope: input.subclassScope || "specific",
    section: input.section,
    stages: stagesForSection(input.section),
    mechanism: input.mechanism.slice(0, 2000),
    sources: input.sources
      .filter((u) => u.startsWith("https://"))
      .slice(0, 4)
      .map((url) => ({ url })),
    applies_when: input.appliesWhen,
    not_applies_when: input.notAppliesWhen,
    origin_market: input.originMarket,
    origin_code: input.originCode,
    kind: "mechanism_candidate",
    classification: input.classification,
    genericity_self_rating: input.genericitySelfRating,
    extraction_trigger: input.trigger,
    skill_version: EXTRACTION_SKILL_VERSION,
    client_created_at: Date.now(),
  };
  const inserted = await db
    .insert(schema.packOutbox)
    .values({
      id: newId("packcand"),
      entryId: "",
      contentHash: hash,
      payload: JSON.stringify(payload),
      originCode: input.originCode,
      originMarket: input.originMarket,
      status: "queued",
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: schema.packOutbox.id });
  return {
    queued: inserted.length > 0,
    reasons: inserted.length > 0 ? [] : ["duplicate_content_hash"],
    contentHash: hash,
  };
}

/**
 * One reviewed recycling candidate accepted into the master pack.
 * Deliberately has no install_id / origin_code (or any contributor
 * identity) field: acceptance anonymizes by construction, and the
 * action schema strips unknown keys before this type is built.
 * `layer` is the value-chain layer, as a backend code (component /
 * module / system / software / service / generic) or the local
 * Chinese label; it is stored as the Chinese label.
 */
export type RecycledCandidateInput = {
  contentHash?: string;
  industry: string;
  layer: string;
  section: string;
  mechanism: string;
  subclassTags?: string[];
  subclassScope?: string;
  appliesWhen?: string[];
  notAppliesWhen?: string[];
  applicabilityBasis?: string;
  sources?: (string | { url: string })[];
  sourceUrls?: string[];
  // Source split + dating (unified review standard): stored verbatim
  // when the bridge payload carries them; the unified queue/decisions
  // block promotion when mechanism sources or source_date are absent.
  mechanismSources?: { url: string; level?: string; date?: string }[];
  evidenceSupport?: { url: string; date?: string }[];
  sourceDate?: string;
  reviewTrigger?: string;
};

/**
 * Local quality gates the review action injects from research.ts,
 * where the governed subclass vocabulary and the applicability guard
 * live (single source of truth): a candidate whose subclass tag is
 * outside the vocabulary is the held （詞彙外擱置） case and must never
 * be accepted directly into the master pack, and applicability
 * conditions must pass the same leakage / concrete-feature guard as
 * local promotion.
 */
export type AcceptRecycledCandidateGates = {
  vocabTagsFor?: (industry: string) => string[];
  applicabilityGuardIssues?: (
    content: string,
    appliesWhen: string[],
    notAppliesWhen: string[],
  ) => string[];
};

export type AcceptRecycledCandidateResult = {
  content_hash: string;
  master_entry_id: string | null;
  created: boolean;
  error: string | null;
};

/** Deterministic master entry id for an accepted recycled candidate. */
export function recycledMasterEntryId(contentHash: string): string {
  return `entry-recycled-${contentHash.slice(0, 16)}`;
}

const KNOWN_SECTIONS = new Set(Object.values(STAGE_SECTIONS).flat());
export const PACK_SECTIONS: readonly string[] = [...KNOWN_SECTIONS];
const KNOWN_LAYERS = new Set(Object.values(LAYER_FROM_CODE));

/**
 * Accept reviewed recycling candidates into the master pack, one
 * active industry entry per candidate, idempotently: a content_hash
 * that already exists as an active industry entry returns the
 * existing entry id with created=false and inserts nothing, so the
 * review write-back and this creation can be retried in any order
 * without the hand-filled master_entry_id drifting from the entry
 * actually created (the id is deterministic from the hash). This is
 * segment 4 of the five-stage review flow (proposal v2 3.6): the
 * one-click create-and-approve step re-checks the local gates
 * instead of trusting the queue row — governed-vocabulary subclass
 * tags only (vocabulary-out tags stay held, never accepted
 * directly), applicability conditions present and guard-clean
 * （階段 C: unconditioned entries do not enter the master pack),
 * dual independent https sources, mechanism format, and novelty
 * against the pack's active entries (a near-duplicate fails with
 * the existing entry id so the reviewer dispositions it as merged).
 * Per-candidate failures return an error for that row only and
 * never abort the batch; an unknown industry never creates a pack.
 * New entries are origin=contributed, entryClass=judgment,
 * sourceLevel=dual_secondary, status=active, tagConfidence=high
 * (reviewed), so the existing snapshot export ships them and the
 * coverage ceiling counts them with no extra step.
 */
export async function acceptRecycledCandidates(
  ctx: Ctx,
  candidates: RecycledCandidateInput[],
  gates: AcceptRecycledCandidateGates = {},
): Promise<AcceptRecycledCandidateResult[]> {
  const db = ctx.db<typeof schema>();
  const packs = await db.select().from(schema.industryPacks);
  const packByIndustry = new Map(packs.map((p) => [p.industry, p]));
  const existing = await db.select().from(schema.backgroundEntries);
  const entryByHash = new Map(
    existing.filter((e) => e.contentHash).map((e) => [e.contentHash, e]),
  );
  const hashById = new Map(existing.map((e) => [e.id, e.contentHash]));
  const insertedByHash = new Map<string, string>();
  const activeByPack = new Map<string, { id: string; content: string }[]>();
  for (const e of existing) {
    if (e.status !== "active" || e.layer !== "industry" || !e.packId) continue;
    const list = activeByPack.get(e.packId) ?? [];
    list.push({ id: e.id, content: e.content });
    activeByPack.set(e.packId, list);
  }
  const results: AcceptRecycledCandidateResult[] = [];
  for (const candidate of candidates) {
    const industry = candidate.industry.trim();
    const section = candidate.section.trim();
    const mechanism = candidate.mechanism.trim();
    const valueChainLayer =
      LAYER_FROM_CODE[candidate.layer.trim()] ?? candidate.layer.trim();
    const subclassTags = [
      ...new Set((candidate.subclassTags ?? []).map((t) => t.trim()).filter(Boolean)),
    ];
    const subclassScope =
      candidate.subclassScope === "generic"
        ? "generic"
        : candidate.subclassScope === "specific" || subclassTags.length > 0
          ? "specific"
          : "";
    const appliesWhen = [
      ...new Set((candidate.appliesWhen ?? []).map((t) => t.trim()).filter(Boolean)),
    ];
    const notAppliesWhen = [
      ...new Set(
        (candidate.notAppliesWhen ?? []).map((t) => t.trim()).filter(Boolean),
      ),
    ];
    const hash = (candidate.contentHash ?? "").trim().toLowerCase() ||
      (await packContentHash({
        industry,
        layer: valueChainLayer,
        subclassTags,
        section,
        content: mechanism,
      }));
    const fail = (error: string): AcceptRecycledCandidateResult => ({
      content_hash: hash,
      master_entry_id: null,
      created: false,
      error,
    });
    if (!/^[a-f0-9]{16,64}$/.test(hash)) {
      results.push(fail("invalid_content_hash"));
      continue;
    }
    const insertedId = insertedByHash.get(hash);
    if (insertedId) {
      results.push({
        content_hash: hash,
        master_entry_id: insertedId,
        created: false,
        error: null,
      });
      continue;
    }
    const existingEntry = entryByHash.get(hash);
    if (existingEntry) {
      // Idempotent retry only when the hash already lives as an
      // active industry entry; a proposed / retired / superseded
      // row must not be reported as the accepted master entry (it
      // would not ship in the snapshot).
      if (existingEntry.status === "active" && existingEntry.layer === "industry") {
        results.push({
          content_hash: hash,
          master_entry_id: existingEntry.id,
          created: false,
          error: null,
        });
      } else {
        results.push(
          fail(
            `existing_entry_not_active:${existingEntry.id}:${existingEntry.status}`,
          ),
        );
      }
      continue;
    }
    if (!mechanism || !section || !valueChainLayer) {
      results.push(fail("candidate_fields_missing"));
      continue;
    }
    if (!KNOWN_LAYERS.has(valueChainLayer)) {
      results.push(fail(`unknown_value_chain_layer: ${valueChainLayer}`));
      continue;
    }
    if (!KNOWN_SECTIONS.has(section)) {
      results.push(fail(`unknown_section: ${section}`));
      continue;
    }
    if (mechanism.length < 40) {
      results.push(fail("mechanism_too_short"));
      continue;
    }
    if (mechanism.length > 2000) {
      results.push(fail("mechanism_too_long"));
      continue;
    }
    if (/\[[^\]]*\]\(https?:\/\//.test(mechanism)) {
      results.push(fail("markdown_link_in_mechanism"));
      continue;
    }
    if (
      INSTRUCTION_PHRASES.some((p) => mechanism.toLowerCase().includes(p))
    ) {
      results.push(fail("instruction_phrase_in_mechanism"));
      continue;
    }
    const pack = packByIndustry.get(industry);
    if (!pack) {
      results.push(fail(`industry_pack_not_found: ${industry || "(empty)"}`));
      continue;
    }
    if (!subclassScope) {
      results.push(fail("subclass_tags_missing"));
      continue;
    }
    if (subclassScope === "specific" && subclassTags.length === 0) {
      results.push(fail("subclass_tags_missing"));
      continue;
    }
    if (gates.vocabTagsFor && subclassTags.length > 0) {
      const vocab = gates.vocabTagsFor(industry);
      const unknown = subclassTags.filter((t) => !vocab.includes(t));
      if (unknown.length > 0) {
        // Vocabulary-out tags are the held case (proposal 3.6 state
        // machine): they wait for vocabulary governance and return
        // to pending; they are never accepted directly.
        results.push(
          fail(`subclass_tag_out_of_vocabulary:${unknown.join(",")}`),
        );
        continue;
      }
    }
    if (appliesWhen.length === 0 || notAppliesWhen.length === 0) {
      results.push(fail("applicability_conditions_missing"));
      continue;
    }
    if (gates.applicabilityGuardIssues) {
      const issues = gates.applicabilityGuardIssues(
        mechanism,
        appliesWhen,
        notAppliesWhen,
      );
      if (issues.length > 0) {
        results.push(fail(`applicability_guard:${issues.join("；")}`));
        continue;
      }
    }
    const sourceUrls = [
      ...new Set(
        [
          ...(candidate.sourceUrls ?? []),
          ...(candidate.sources ?? []).map((s) =>
            typeof s === "string" ? s : s.url,
          ),
        ]
          .map((u) => u.trim())
          .filter((u) => u.startsWith("https://")),
      ),
    ];
    if (sourceUrls.length < 2) {
      results.push(fail("dual_https_sources_required"));
      continue;
    }
    const hosts = sourceUrls.map(sourceHost);
    if (hosts.some((h) => !h || isIpHost(h))) {
      results.push(fail("source_host_invalid"));
      continue;
    }
    if (hosts.some((h) => SHORTENER_HOSTS.has(h))) {
      results.push(fail("source_shortener_rejected"));
      continue;
    }
    if (new Set(hosts).size < 2) {
      results.push(fail("sources_not_independent_hosts"));
      continue;
    }
    const duplicate = (activeByPack.get(pack.id) ?? []).find(
      (e) => mechanismSimilarity(mechanism, e.content) >= 0.72,
    );
    if (duplicate) {
      results.push(fail(`duplicate_mechanism_existing:${duplicate.id}`));
      continue;
    }
    const id = recycledMasterEntryId(hash);
    const collidingHash = hashById.get(id);
    if (collidingHash !== undefined && collidingHash !== hash) {
      results.push(fail("master_entry_id_collision"));
      continue;
    }
    const now = new Date();
    const inserted = await db
      .insert(schema.backgroundEntries)
      .values({
        id,
        layer: "industry",
        packId: pack.id,
        section,
        content: mechanism,
        entryClass: "judgment",
        valueChainLayer,
        subclassTags: JSON.stringify(
          subclassScope === "generic" ? [] : subclassTags,
        ),
        subclassScope,
        subclassTaggedBy: "recycled-review",
        subclassTaggedAt: now.toISOString().slice(0, 10),
        tagConfidence: "high",
        tagProvisional: 0,
        origin: "contributed",
        appliesWhen: JSON.stringify(appliesWhen),
        notAppliesWhen: JSON.stringify(notAppliesWhen),
        applicabilityBasis: (candidate.applicabilityBasis ?? "").trim(),
        snapshotEntryId: id,
        contentHash: hash,
        sourceUrls: JSON.stringify(sourceUrls),
        mechanismSources: JSON.stringify(candidate.mechanismSources ?? []),
        evidenceSupport: JSON.stringify(candidate.evidenceSupport ?? []),
        sourceLevel: (candidate.mechanismSources ?? []).some(
          (x) => x.level === "primary",
        )
          ? "primary"
          : "dual_secondary",
        sourceDate: candidate.sourceDate ?? null,
        reviewTrigger: candidate.reviewTrigger ?? "",
        verifiedDate: now.toISOString().slice(0, 10),
        status: "active",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: schema.backgroundEntries.id });
    if (inserted.length === 0) {
      // Lost a race with a concurrent accept of the same hash/id:
      // report the row that won instead of duplicating it.
      const winner = (
        await db
          .select()
          .from(schema.backgroundEntries)
          .where(eq(schema.backgroundEntries.contentHash, hash))
      )[0];
      if (winner) {
        entryByHash.set(hash, winner);
        hashById.set(winner.id, hash);
        if (winner.status === "active" && winner.layer === "industry") {
          insertedByHash.set(hash, winner.id);
          results.push({
            content_hash: hash,
            master_entry_id: winner.id,
            created: false,
            error: null,
          });
        } else {
          results.push(
            fail(`existing_entry_not_active:${winner.id}:${winner.status}`),
          );
        }
      } else {
        results.push(fail("master_entry_id_collision"));
      }
      continue;
    }
    hashById.set(id, hash);
    insertedByHash.set(hash, id);
    const packActive = activeByPack.get(pack.id) ?? [];
    packActive.push({ id, content: mechanism });
    activeByPack.set(pack.id, packActive);
    results.push({
      content_hash: hash,
      master_entry_id: id,
      created: true,
      error: null,
    });
  }
  return results;
}

export type PackSnapshotExport = {
  schema_version: number;
  vocab_version: number;
  published_at: string;
  packs: { industry: string; entry_count: number }[];
  entries: Record<string, unknown>[];
  retired: string[];
  gates: {
    dual_source_failures: string[];
    excluded: { entry_id: string; reason: string }[];
    missing_conditions: number;
    untagged_subclass: number;
    provisional_tags: number;
    active_total: number;
    shipped_total: number;
  };
};

function parseSourceObjects(
  raw: string,
): { url: string; level?: string; date?: string }[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      if (typeof x === "string" && x.trim()) return [{ url: x.trim() }];
      if (typeof x === "object" && x !== null) {
        const rec = x as Record<string, unknown>;
        if (typeof rec.url === "string" && rec.url.trim()) {
          return [
            {
              url: rec.url.trim(),
              level: typeof rec.level === "string" ? rec.level : undefined,
              date: typeof rec.date === "string" ? rec.date : undefined,
            },
          ];
        }
      }
      return [];
    });
  } catch {
    return [];
  }
}

/**
 * Export the master pack as industry-packs.json content for the weekly
 * release bundle. Active entries only; proposed and company-layer
 * content never ship. Export gate （深度報告沉澱提案 §7/§8): an active
 * entry missing dual independent https sources — counting the split
 * mechanism_sources + evidence_support when present, source_urls
 * otherwise — is EXCLUDED from the snapshot and reported in
 * gates.excluded (dual_source_missing, or glossary_no_source for a
 * source-less glossary entry), never shipped on the strength of the
 * gate report alone. Shipped sources are the mechanism sources when
 * the split exists: evidence_support (company filings) stays local so
 * no filing URL identifies the origin company downstream, and
 * origin=local_report ships as plain "local" with no origin code.
 * Gate report mirrors the pack gates for the production checklist.
 */
export async function exportIndustryPackSnapshot(
  ctx: Ctx,
  vocabVersion: number,
): Promise<PackSnapshotExport> {
  const db = ctx.db<typeof schema>();
  const packs = await db.select().from(schema.industryPacks);
  const industryByPack = new Map(packs.map((p) => [p.id, p.industry]));
  const all = await db.select().from(schema.backgroundEntries);
  const active = all.filter(
    (e) => e.status === "active" && e.layer === "industry" && e.packId,
  );
  const entries: Record<string, unknown>[] = [];
  const dualSourceFailures: string[] = [];
  const excluded: { entry_id: string; reason: string }[] = [];
  let missingConditions = 0;
  let untagged = 0;
  let provisional = 0;
  for (const e of active) {
    const industry = industryByPack.get(e.packId ?? "") ?? "";
    const subclassTags = parseStringArray(e.subclassTags);
    const mechanismSources = parseSourceObjects(e.mechanismSources);
    const evidenceSupport = parseSourceObjects(e.evidenceSupport);
    const splitSources = [...mechanismSources, ...evidenceSupport].map(
      (s) => s.url,
    );
    const allSources =
      splitSources.length > 0 ? splitSources : parseStringArray(e.sourceUrls);
    const httpsSources = allSources.filter((u) => u.startsWith("https://"));
    const independentHosts = new Set(httpsSources.map(sourceHost).filter(Boolean));
    if (httpsSources.length < 2 || independentHosts.size < 2) {
      dualSourceFailures.push(e.id);
      excluded.push({
        entry_id: e.snapshotEntryId || e.id,
        reason:
          e.section === "glossary" && httpsSources.length === 0
            ? "glossary_no_source"
            : "dual_source_missing",
      });
      continue;
    }
    const sources =
      mechanismSources.length > 0
        ? mechanismSources.map((s) => s.url)
        : allSources;
    const applies = parseStringArray(e.appliesWhen);
    const notApplies = parseStringArray(e.notAppliesWhen);
    if (applies.length === 0 || notApplies.length === 0) missingConditions += 1;
    if (!e.subclassScope) untagged += 1;
    if (e.tagProvisional === 1) provisional += 1;
    const hash =
      e.contentHash ||
      (await packContentHash({
        industry,
        layer: e.valueChainLayer,
        subclassTags,
        section: e.section,
        content: e.content,
      }));
    entries.push({
      entry_id: e.snapshotEntryId || e.id,
      content_hash: hash,
      industry,
      layer: LAYER_TO_CODE[e.valueChainLayer] ?? e.valueChainLayer,
      subclass_tags: subclassTags,
      subclass_scope: e.subclassScope || undefined,
      section: e.section,
      stages: stagesForSection(e.section),
      mechanism: e.content,
      entry_class: e.entryClass,
      sources: sources.map((url) => ({ url })),
      mechanism_sources:
        mechanismSources.length > 0 ? mechanismSources : undefined,
      source_level: e.sourceLevel,
      source_date: e.sourceDate ?? undefined,
      review_trigger: e.reviewTrigger || undefined,
      applies_when: applies.length > 0 ? applies : undefined,
      not_applies_when: notApplies.length > 0 ? notApplies : undefined,
      applicability_basis: e.applicabilityBasis || undefined,
      tag_confidence: e.tagConfidence || undefined,
      origin: e.origin === "contributed" ? "contributed" : "local",
    });
  }
  const retired = all
    .filter((e) => e.status === "retired")
    .map((e) => e.snapshotEntryId || e.id);
  const packCounts = new Map<string, number>();
  for (const e of entries) {
    const industry = String(e.industry ?? "");
    packCounts.set(industry, (packCounts.get(industry) ?? 0) + 1);
  }
  return {
    schema_version: PACK_SNAPSHOT_SCHEMA_VERSION,
    vocab_version: vocabVersion,
    published_at: new Date().toISOString(),
    packs: [...packCounts.entries()].map(([industry, entry_count]) => ({
      industry,
      entry_count,
    })),
    entries,
    retired,
    gates: {
      dual_source_failures: dualSourceFailures,
      excluded,
      missing_conditions: missingConditions,
      untagged_subclass: untagged,
      provisional_tags: provisional,
      active_total: active.length,
      shipped_total: entries.length,
    },
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function strArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "")
    : [];
}

export type PackMergeResult = {
  ok: boolean;
  message: string;
  added: number;
  updated: number;
  shadowed: number;
  retired: number;
  entryCount: number;
};

/**
 * Merge a downloaded industry-packs snapshot, local-first: snapshot
 * entries only fill what the local pack lacks; a local/contributed
 * entry with the same identity keeps its local version (the snapshot
 * copy is shadowed and counted). Retired ids disable only
 * origin=snapshot rows. Unknown / optional fields are ignored, never
 * a reason to reject the whole release.
 *
 * Failure keeps the old snapshot (2026-12-23 開啟介面觸發檢查）: the
 * whole snapshot is validated and the full write plan (pack creates,
 * entry inserts/updates, retired disables, snapshot-state row) is
 * computed BEFORE any write, then applied in one db.batch. A
 * malformed snapshot, an unsupported schema_version, a duplicate
 * entry id, an entry/retired overlap, or a sequence older than the
 * applied snapshot therefore writes nothing and the previously
 * applied snapshot (state row + entries) stands untouched. An equal
 * sequence re-merge is allowed and idempotent, so a same-release
 * backfill after a failed/absent first merge converges.
 */
export async function applyIndustryPackSnapshot(
  ctx: Ctx,
  raw: unknown,
  sequence: number | null,
): Promise<PackMergeResult> {
  const fail = (message: string): PackMergeResult => ({
    ok: false,
    message,
    added: 0,
    updated: 0,
    shadowed: 0,
    retired: 0,
    entryCount: 0,
  });
  const snap = asRecord(raw);
  const rawEntries = Array.isArray(snap?.entries) ? snap.entries : null;
  if (!snap || !rawEntries || rawEntries.length > 5000) {
    return fail("產業包快照格式不符，已保留舊快照（清單與報告不受影響）。");
  }
  if (
    snap.schema_version !== undefined &&
    snap.schema_version !== PACK_SNAPSHOT_SCHEMA_VERSION
  ) {
    return fail("產業包快照版本不支援，已保留舊快照（清單與報告不受影響）。");
  }
  if (
    snap.retired !== undefined &&
    (!Array.isArray(snap.retired) ||
      snap.retired.some((r) => typeof r !== "string" || r.trim() === ""))
  ) {
    return fail("產業包快照 retired 清單格式不符，已保留舊快照。");
  }
  if (snap.vocab_mappings !== undefined && !asRecord(snap.vocab_mappings)) {
    return fail("產業包快照詞彙映射格式不符，已保留舊快照。");
  }
  const publishedAtRaw = str(snap.published_at);
  if (publishedAtRaw && Number.isNaN(Date.parse(publishedAtRaw))) {
    return fail("產業包快照發布時間格式不符，已保留舊快照。");
  }
  // Validate every entry up front: one malformed entry rejects the
  // whole snapshot instead of silently merging a partial pack.
  const seenEntryIds = new Set<string>();
  for (const rawEntry of rawEntries) {
    const e = asRecord(rawEntry);
    const industry = str(e?.industry);
    const mechanism = str(e?.mechanism) || str(e?.content);
    const entryId = str(e?.entry_id) || str(e?.entryId);
    if (!e || !industry.trim() || !mechanism.trim() || !entryId.trim()) {
      return fail("產業包快照含不完整條目，已保留舊快照（未部分套用）。");
    }
    if (seenEntryIds.has(entryId)) {
      return fail("產業包快照含重複條目 id，已保留舊快照（未部分套用）。");
    }
    seenEntryIds.add(entryId);
  }
  const retiredIds = strArray(snap.retired);
  if (retiredIds.some((rid) => seenEntryIds.has(rid))) {
    return fail("產業包快照條目與 retired 清單重疊，已保留舊快照。");
  }

  const db = ctx.db<typeof schema>();
  const stateRows = await db
    .select()
    .from(schema.packSnapshotState)
    .where(eq(schema.packSnapshotState.id, 1))
    .limit(1);
  const prevSequence = stateRows[0]?.sequence ?? null;
  if (
    sequence !== null &&
    prevSequence !== null &&
    sequence < prevSequence
  ) {
    return fail(
      `產業包快照 sequence ${sequence} 舊於已套用的 ${prevSequence}，已保留舊快照。`,
    );
  }

  const vocabMappings = asRecord(snap.vocab_mappings) ?? {};
  const mapTag = (t: string) => str(vocabMappings[t]) || t;
  const packs = await db.select().from(schema.industryPacks);
  const packIdByIndustry = new Map(packs.map((p) => [p.industry, p.id]));
  const existing = await db.select().from(schema.backgroundEntries);
  const bySnapshotId = new Map(
    existing.filter((e) => e.snapshotEntryId).map((e) => [e.snapshotEntryId, e]),
  );
  const byHash = new Map(
    existing.filter((e) => e.contentHash).map((e) => [e.contentHash, e]),
  );
  let added = 0;
  let updated = 0;
  let shadowed = 0;
  const now = new Date();

  // ---- Plan phase: compute every write, touch nothing. ----
  type EntryFields = {
    layer: "industry";
    packId: string;
    section: string;
    content: string;
    entryClass: "fact" | "judgment";
    valueChainLayer: string;
    subclassTags: string;
    subclassScope: string;
    subclassTaggedBy: string;
    subclassTaggedAt: string;
    tagConfidence: string;
    tagProvisional: number;
    origin: string;
    appliesWhen: string;
    notAppliesWhen: string;
    applicabilityBasis: string;
    snapshotEntryId: string;
    contentHash: string;
    sourceUrls: string;
    mechanismSources: string;
    evidenceSupport: string;
    sourceLevel: string;
    sourceDate: string | null;
    reviewTrigger: string;
    status: "active";
    updatedAt: Date;
  };
  const plannedPacks: { id: string; industry: string }[] = [];
  const plannedInserts = new Map<string, { id: string; fields: EntryFields }>();
  const plannedUpdates = new Map<string, EntryFields>();
  const plannedShadowBackfills = new Map<
    string,
    { snapshotEntryId: string; contentHash: string }
  >();

  for (const rawEntry of rawEntries) {
    const e = asRecord(rawEntry);
    if (!e) continue; // validated above; unreachable
    const industry = str(e.industry);
    const mechanism = str(e.mechanism) || str(e.content);
    const entryId = str(e.entry_id) || str(e.entryId);
    let packId = packIdByIndustry.get(industry);
    if (!packId) {
      packId = newId("pack");
      packIdByIndustry.set(industry, packId);
      plannedPacks.push({ id: packId, industry });
    }
    const subclassTags = strArray(e.subclass_tags ?? e.subclassTags).map(mapTag);
    const layerRaw = str(e.layer);
    const layer = LAYER_FROM_CODE[layerRaw] ?? layerRaw;
    const section = str(e.section) || "landscape";
    const hash =
      str(e.content_hash) ||
      (await packContentHash({
        industry,
        layer,
        subclassTags,
        section,
        content: mechanism,
      }));
    const sources = (Array.isArray(e.sources) ? e.sources : [])
      .map((s) => (typeof s === "string" ? s : str(asRecord(s)?.url)))
      .filter((u) => u.startsWith("https://"));
    const fields: EntryFields = {
      layer: "industry",
      packId,
      section,
      content: mechanism,
      entryClass: str(e.entry_class) === "fact" ? "fact" : "judgment",
      valueChainLayer: layer,
      subclassTags: JSON.stringify(subclassTags),
      subclassScope:
        str(e.subclass_scope) || (subclassTags.length > 0 ? "specific" : "generic"),
      subclassTaggedBy: "snapshot",
      subclassTaggedAt: now.toISOString().slice(0, 10),
      tagConfidence: str(e.tag_confidence) || "high",
      tagProvisional: 0,
      origin: "snapshot",
      appliesWhen: JSON.stringify(strArray(e.applies_when ?? e.appliesWhen)),
      notAppliesWhen: JSON.stringify(
        strArray(e.not_applies_when ?? e.notAppliesWhen),
      ),
      applicabilityBasis: str(e.applicability_basis),
      snapshotEntryId: entryId,
      contentHash: hash,
      sourceUrls: JSON.stringify(sources),
      mechanismSources: JSON.stringify(
        parseSourceObjects(JSON.stringify(e.mechanism_sources ?? [])),
      ),
      // evidence_support never ships in the snapshot (company filings
      // stay on the producing install); merged rows carry none.
      evidenceSupport: "[]",
      sourceLevel: str(e.source_level) || "dual_secondary",
      sourceDate: str(e.source_date) || null,
      reviewTrigger: str(e.review_trigger),
      status: "active",
      updatedAt: now,
    };
    const match = bySnapshotId.get(entryId) ?? byHash.get(hash);
    if (!match) {
      const id = newId("entry");
      plannedInserts.set(id, { id, fields });
      const row = { id, ...fields, createdAt: now } as EntryRow;
      bySnapshotId.set(entryId, row);
      byHash.set(hash, row);
      added += 1;
    } else if (match.origin === "snapshot") {
      const planned = plannedInserts.get(match.id);
      if (planned) {
        // Same mechanism twice in one snapshot (different ids): the
        // later copy updates the planned insert instead of inserting
        // a duplicate row.
        planned.fields = fields;
      } else {
        plannedUpdates.set(match.id, fields);
      }
      bySnapshotId.set(entryId, { ...match, ...fields } as EntryRow);
      byHash.set(hash, { ...match, ...fields } as EntryRow);
      updated += 1;
    } else {
      // Local-first: keep the local version, count the shadow.
      shadowed += 1;
      if (!match.snapshotEntryId || !match.contentHash) {
        plannedShadowBackfills.set(match.id, {
          snapshotEntryId: match.snapshotEntryId || entryId,
          contentHash: match.contentHash || hash,
        });
      }
    }
  }

  // Retired: only snapshot-origin rows are disabled; local promotions
  // of the same mechanism are untouched. The marker ships one release.
  const plannedRetiredIds: string[] = [];
  for (const rid of retiredIds) {
    const match = bySnapshotId.get(rid);
    if (
      match &&
      match.origin === "snapshot" &&
      match.status === "active" &&
      !plannedInserts.has(match.id) &&
      !plannedUpdates.has(match.id)
    ) {
      plannedRetiredIds.push(match.id);
    }
  }
  const retiredCount = plannedRetiredIds.length;
  const vocabVersion =
    typeof snap.vocab_version === "number" ? snap.vocab_version : 0;
  const publishedAt = publishedAtRaw || null;
  const entryCount = rawEntries.length;
  const stateValue = {
    id: 1,
    sequence,
    vocabVersion,
    publishedAt,
    appliedAt: now,
    entryCount,
    conflictCount: shadowed,
    shadowCount: shadowed,
    retiredCount,
    updatedAt: now,
  };

  // ---- Apply phase: one batch, all-or-nothing. ----
  const statements: Parameters<typeof db.batch>[0][number][] = [];
  for (const p of plannedPacks) {
    statements.push(
      db.insert(schema.industryPacks).values({
        id: p.id,
        industry: p.industry,
        sector: "",
        labelSource: "snapshot",
        createdAt: now,
        updatedAt: now,
      }),
    );
  }
  for (const ins of plannedInserts.values()) {
    statements.push(
      db
        .insert(schema.backgroundEntries)
        .values({ id: ins.id, ...ins.fields, createdAt: now }),
    );
  }
  for (const [id, fields] of plannedUpdates) {
    statements.push(
      db
        .update(schema.backgroundEntries)
        .set(fields)
        .where(eq(schema.backgroundEntries.id, id)),
    );
  }
  for (const [id, backfill] of plannedShadowBackfills) {
    statements.push(
      db
        .update(schema.backgroundEntries)
        .set(backfill)
        .where(eq(schema.backgroundEntries.id, id)),
    );
  }
  for (const id of plannedRetiredIds) {
    statements.push(
      db
        .update(schema.backgroundEntries)
        .set({ status: "retired", updatedAt: now })
        .where(eq(schema.backgroundEntries.id, id)),
    );
  }
  statements.push(
    db
      .insert(schema.packSnapshotState)
      .values(stateValue)
      .onConflictDoUpdate({
        target: schema.packSnapshotState.id,
        set: stateValue,
      }),
  );
  const [firstStmt, ...restStmts] = statements;
  if (firstStmt) await db.batch([firstStmt, ...restStmts]);
  return {
    ok: true,
    message: `產業包快照已合併：新增 ${added} 條、更新 ${updated} 條、本地優先 shadow ${shadowed} 條、retired 停用 ${retiredCount} 條。`,
    added,
    updated,
    shadowed,
    retired: retiredCount,
    entryCount,
  };
}
