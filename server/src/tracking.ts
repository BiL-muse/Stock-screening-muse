// Tracked-stock snapshot schema. Tracking rows live only in the
// install's own database (added through the analysis flow, results
// written back by the spawned agent task); no tracked stock, snapshot
// or record directory is hardcoded in code (2026-12-21 audit), so a
// fresh install starts with an empty tracking list.

import { z } from "@hatch/space-sdk";

export const scenarioSchema = z.object({
  label: z.string().min(1).max(20),
  probability: z.number().min(0).max(100),
  value: z.number().finite(),
  note: z.string().max(600),
});

export const trackedDetailSchema = z.object({
  skillVersion: z.string().max(40),
  score: z.number().min(0).max(10).nullable(),
  basePrice: z.number().finite().nullable(),
  baseDate: z.string().max(40),
  expectedValue: z.number().finite().nullable(),
  // Bear-scenario value written by the analysis alongside expectedValue
  // and baseDate (2026-12-24 定案）: the tracking card derives the
  // 2:1 reward/risk threshold locally from these three fields and the
  // latest close. Local-only — never enters sync payloads, never
  // notifies. Null (legacy snapshots / no scenario model) hides the line.
  bearValue: z.number().finite().positive().nullable().default(null),
  scenarios: z.array(scenarioSchema).max(6),
  baseline: z.string().max(4000),
  critique: z.string().max(30000),
  articleTitle: z.string().max(300),
  articleText: z.string().max(60000),
  articleUrl: z.string().max(2000),
  // "video": source was audio/video; articleText holds the viewpoint article
  // reconstructed by the video_viewpoint_reconstruction skill (not a transcript).
  articleKind: z.enum(["none", "provided", "synthesized", "video"]),
  thresholds: z.object({
    positive: z.array(z.string().max(500)).max(12),
    warning: z.array(z.string().max(500)).max(12),
    exit: z.array(z.string().max(500)).max(12),
  }),
  narrative: z.object({
    strength: z.string().max(60),
    content: z.string().max(3000),
    support: z.array(z.string().max(800)).max(10),
    oppose: z.array(z.string().max(800)).max(10),
    updated: z.string().max(40),
  }),
  events: z
    .array(
      z.object({
        date: z.string().max(60),
        title: z.string().max(300),
        note: z.string().max(800),
      }),
    )
    .max(20),
  checks: z
    .array(
      z.object({
        date: z.string().max(60),
        summary: z.string().max(1500),
      }),
    )
    .max(20),
  sources: z
    .array(
      z.object({
        title: z.string().max(300),
        url: z.string().max(2000),
        date: z.string().max(40),
      }),
    )
    .max(30),
  nextVerification: z.string().max(800),
  trackingSetup: z.string().max(2000),
  // Structured schedule-verification state (2026-12-19, FTNT lesson:
  // the schedule creation was rejected in the spawned task's
  // environment and the failure survived only as free text inside
  // trackingSetup while the row showed done). The agent must report
  // verified (cron ids read back from the live cron list) or failed
  // (verbatim error) via reportTrackingScheduleOp / saveAnalysisResult;
  // the tracking page surfaces failed/unknown with a retry instead of
  // letting list and tasks desync silently. Default keeps legacy
  // snapshots parseable as "unknown" (never assumed verified).
  // Market task sets (2026-12-24 market dispatch, no customization,
  // no low-frequency exception): mode is tw/us by listing market,
  // cronIds are the market's fixed 4 jobs （錨點＋三查核，缺一不可）;
  // weekly/monthly stay in the enum only so
  // legacy snapshots parse — they never count as verified. cronIds
  // holds the full verified set,
  // cronId keeps the anchor/first id for backward compatibility.
  schedule: z
    .object({
      status: z.enum(["unknown", "pending", "verified", "failed"]),
      mode: z.enum(["", "tw", "us", "weekly", "monthly"]).default(""),
      cronId: z.string().max(120).default(""),
      cronIds: z.array(z.string().max(120)).max(12).default([]),
      checkedAt: z.string().max(40).default(""),
      error: z.string().max(2000).default(""),
    })
    .default({
      status: "unknown",
      mode: "",
      cronId: "",
      cronIds: [],
      checkedAt: "",
      error: "",
    }),
  error: z.string().max(2000),
  // Source submitted for an in-flight re-analysis of this tracked stock,
  // kept apart from articleText/articleUrl so the previous snapshot stays
  // intact until the new result lands; also lets a retry resend it.
  // Defaults keep pre-existing stored snapshots parseable.
  pendingSourceText: z.string().max(60000).default(""),
  pendingSourceUrl: z.string().max(2000).default(""),
  pendingSourceKind: z
    .enum(["none", "article", "video", "synthesized"])
    .default("none"),
});

export type TrackedDetail = z.infer<typeof trackedDetailSchema>;

export function emptyDetail(): TrackedDetail {
  return {
    skillVersion: "",
    score: null,
    basePrice: null,
    baseDate: "",
    expectedValue: null,
    bearValue: null,
    scenarios: [],
    baseline: "",
    critique: "",
    articleTitle: "",
    articleText: "",
    articleUrl: "",
    articleKind: "none",
    thresholds: { positive: [], warning: [], exit: [] },
    narrative: { strength: "", content: "", support: [], oppose: [], updated: "" },
    events: [],
    checks: [],
    sources: [],
    nextVerification: "",
    trackingSetup: "",
    schedule: {
      status: "unknown",
      mode: "",
      cronId: "",
      cronIds: [],
      checkedAt: "",
      error: "",
    },
    error: "",
    pendingSourceText: "",
    pendingSourceUrl: "",
    pendingSourceKind: "none",
  };
}
