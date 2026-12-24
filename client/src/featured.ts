// v19 精選 snapshot + live tracking overlay.
//
// The snapshot (bundled baseline, or a newer computation saved through
// saveFeaturedSnapshot) is the source for grades and degraded
// four-dimension scores only. Its is_tracking / risk_reward /
// next_verification fields are frozen at computation time, so they go
// stale the moment the tracking list changes between computations
// (e.g. 群創 3481 joined tracking on 2026-12-18, after that morning's
// computation: the snapshot still ranked it TW A #18 with 風報比
// 未估值， and the tracked section missed it entirely).
//
// mergeFeaturedWithTracking therefore overlays the live tracking list
// on every render:
// - a stock currently on the tracking list moves into the tracked
//   section (never ranked, even when graded A/B), and its 風報比 and
//   next verification point come from its tracking record;
// - a stock that was tracked at computation time but has since been
//   removed returns to the ranking (when graded A/B) and its 風報比
//   reverts to 未估值 — the orphaned model is no longer maintained;
// - a tracked stock absent from the snapshot (joined after the
//   computation, outside the computed universe) still appears in the
//   tracked section, graded 待計算 until the next computation, with
//   風報比 / verification from its tracking record.
// Tracking add/remove/restore/re-analyze all invalidate the shared
// ["tracking"] query, so the 精選 page reflects changes immediately,
// without waiting for the weekly v19 recomputation.

import type { ApiResponse } from "./api";

export type FeaturedSnapshot = NonNullable<
  ApiResponse<typeof import("./api").api, "getFeatured">["snapshot"]
>;
export type FeaturedStock = FeaturedSnapshot["stocks"][number];

/** A featured row after the live tracking overlay. `grade` is null and
 *  `grade_pending` true only for a tracked stock the snapshot does not
 *  contain yet (no v19 grade/score until the next computation). */
export type FeaturedStockView = Omit<FeaturedStock, "grade"> & {
  grade: FeaturedStock["grade"] | null;
  grade_pending: boolean;
  /** True when price/price_date came from the tracked stock's daily
   *  latest close overlay (newer than, or same date as, the snapshot
   *  price) rather than the snapshot itself. */
  price_from_latest_close?: boolean;
};

export type FeaturedSnapshotView = Omit<FeaturedSnapshot, "stocks"> & {
  stocks: FeaturedStockView[];
};

/** The tracking-record fields the overlay needs (structural subset of
 *  the getTracking rows). */
export interface TrackedForFeatured {
  code: string;
  name: string;
  market: "US" | "TW";
  status: "queued" | "analyzing" | "done" | "failed";
  /** Daily latest close overlay (migration 0029); null/"" until the
   *  first refresh. Display only — 風報比 stays on detail.basePrice. */
  latestPrice?: number | null;
  latestPriceDate?: string;
  latestPriceSource?: string;
  detail: {
    basePrice: number | null;
    baseDate: string;
    expectedValue: number | null;
    scenarios: { value: number; probability: number }[];
    nextVerification: string;
  };
}

/** Screening-universe fields used to fill a synthesized tracked row. */
export interface UniverseForFeatured {
  code: string;
  name: string;
  market: "US" | "TW";
  industry: string;
  price: number;
  price_date: string;
  max_drawdown_3m_pct: number;
}

export const featuredKey = (market: "US" | "TW", code: string): string =>
  `${market}:${market === "US" ? code.toUpperCase() : code}`;

/** 風報比 from a tracking record's three-scenario model:
 *  （情境機率加權預期價值 − 基準價） ÷ （基準價 − 悲觀情境價值）.
 *  The probability-weighted scenario value (not the record's rounded
 *  expectedValue) is what the v19 computation used, so overlaying it
 *  reproduces the snapshot's labels for stocks tracked at computation
 *  time （鴻海 1.85:1、UiPath 0.87:1、今國光 0.29:1) and gives 群創
 *  0.21:1 from its 50/25%・33.5/45%・22/30% model at base 32.05.
 *  A negative ratio keeps the snapshot's convention (label 負， no
 *  numeric value). Null when the record has no usable model yet
 *  (analysis queued/analyzing/failed). */
export function riskRewardFromTracking(
  detail: TrackedForFeatured["detail"],
): { value: number | null; label: string } | null {
  const base = detail.basePrice;
  if (base === null || base <= 0) return null;
  if (detail.scenarios.length === 0) return null;
  const totalProb = detail.scenarios.reduce((sum, s) => sum + s.probability, 0);
  const expected =
    totalProb > 0
      ? detail.scenarios.reduce(
          (sum, s) => sum + (s.probability / totalProb) * s.value,
          0,
        )
      : detail.expectedValue;
  if (expected === null) return null;
  const bear = Math.min(...detail.scenarios.map((s) => s.value));
  if (base <= bear) return null;
  const ratio = (expected - base) / (base - bear);
  if (ratio < 0) return { value: null, label: "負" };
  return { value: ratio, label: `${ratio.toFixed(2)}:1` };
}

/** Pick the newer-dated close for a tracked row: the daily latest
 *  close wins on a tie (same date = the fresher write), otherwise
 *  the snapshot/universe/base fallback keeps its own date. */
function newerClose(
  fallbackPrice: number,
  fallbackDate: string,
  tracked: TrackedForFeatured,
): { price: number; price_date: string; fromLatest: boolean } {
  const latest = tracked.latestPrice;
  const latestDate = tracked.latestPriceDate ?? "";
  if (
    latest !== null &&
    latest !== undefined &&
    Number.isFinite(latest) &&
    latest > 0 &&
    /^\d{4}-\d{2}-\d{2}$/.test(latestDate) &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(fallbackDate) || latestDate >= fallbackDate)
  ) {
    return { price: latest, price_date: latestDate, fromLatest: true };
  }
  return { price: fallbackPrice, price_date: fallbackDate, fromLatest: false };
}

function overlayTracked(
  stock: FeaturedStockView,
  tracked: TrackedForFeatured,
): FeaturedStockView {
  const rr = riskRewardFromTracking(tracked.detail);
  const next = tracked.detail.nextVerification.trim();
  const close = newerClose(stock.price, stock.price_date, tracked);
  return {
    ...stock,
    price: close.price,
    price_date: close.price_date,
    price_from_latest_close: close.fromLatest,
    is_tracking: true,
    rank_in_market_ab: null,
    // Only override when the tracking record actually has a model;
    // otherwise keep the snapshot value （未估值 for a fresh add).
    ...(rr
      ? { risk_reward: rr.value, risk_reward_label: rr.label }
      : {}),
    ...(next
      ? { next_verification: { date: null, label: next } }
      : {}),
  };
}

function synthesizedTrackedRow(
  tracked: TrackedForFeatured,
  universeStock: UniverseForFeatured | undefined,
): FeaturedStockView {
  const rr = riskRewardFromTracking(tracked.detail);
  const next = tracked.detail.nextVerification.trim();
  return {
    code: tracked.market === "US" ? tracked.code.toUpperCase() : tracked.code,
    name: tracked.name,
    market: tracked.market,
    industry: universeStock?.industry ?? "產業待同步",
    grade: null,
    grade_pending: true,
    score_total: null,
    score_components: {
      relative_drawdown: null,
      valuation: null,
      quality: null,
      risk: null,
    },
    score_missing: ["relative_drawdown", "valuation", "quality", "risk"],
    risk_label:
      "尚無 v19 分級與評分：此檔於精選計算後加入追蹤，待下次精選計算補齊；風報比與下一驗證點由追蹤紀錄帶入。",
    major_flags: [],
    risk_reward: rr ? rr.value : null,
    risk_reward_label: rr ? rr.label : "未估值",
    next_verification: next ? { date: null, label: next } : null,
    is_tracking: true,
    ...(() => {
      const close = newerClose(
        universeStock?.price ?? tracked.detail.basePrice ?? 0,
        universeStock?.price_date ?? tracked.detail.baseDate,
        tracked,
      );
      return {
        price: close.price,
        price_date: close.price_date,
        price_from_latest_close: close.fromLatest,
      };
    })(),
    max_drawdown_3m_pct: universeStock?.max_drawdown_3m_pct ?? 0,
    rel_weakness_pp: null,
    industry_rel_pp: null,
    quality_gate: { pass: false, status: "pending" },
    valuation_metric: null,
    valuation_multiple: null,
    rank_in_market_ab: null,
  };
}

/**
 * Overlay the live tracking list on a featured snapshot. Pass
 * `tracked = null` while the tracking list has not loaded yet: the
 * snapshot is then shown as computed, rather than flickering the
 * tracked section empty.
 */
export function mergeFeaturedWithTracking(
  snapshot: FeaturedSnapshot,
  tracked: TrackedForFeatured[] | null,
  universe: UniverseForFeatured[],
): FeaturedSnapshotView {
  if (tracked === null) {
    return {
      ...snapshot,
      stocks: snapshot.stocks.map((s) => ({ ...s, grade_pending: false })),
    };
  }
  const trackedByKey = new Map(
    tracked.map((t) => [featuredKey(t.market, t.code), t]),
  );
  const universeByKey = new Map(
    universe.map((s) => [featuredKey(s.market, s.code), s]),
  );
  const seen = new Set<string>();
  const stocks: FeaturedStockView[] = snapshot.stocks.map((s) => {
    const key = featuredKey(s.market, s.code);
    seen.add(key);
    const t = trackedByKey.get(key);
    if (t) return overlayTracked({ ...s, grade_pending: false }, t);
    if (s.is_tracking) {
      // Tracked at computation time, removed since: back to the
      // ranking, and the no-longer-maintained model's 風報比 /
      // verification point no longer show.
      return {
        ...s,
        grade_pending: false,
        is_tracking: false,
        risk_reward: null,
        risk_reward_label: "未估值",
        next_verification: null,
      };
    }
    return { ...s, grade_pending: false };
  });
  for (const t of tracked) {
    const key = featuredKey(t.market, t.code);
    if (!seen.has(key)) {
      stocks.push(synthesizedTrackedRow(t, universeByKey.get(key)));
    }
  }
  // Recompute the A/B score rank over the currently-ranked stocks
  // (tracked stocks never rank), so a tracked A/B stock leaving the
  // ranking — or a removed one returning — shifts the ranks below it.
  // Ties keep the snapshot's order (its ranks came from unrounded
  // scores); a returning stock with no snapshot rank sorts by code.
  for (const market of ["US", "TW"] as const) {
    const ranked = stocks
      .filter(
        (s) =>
          s.market === market &&
          !s.is_tracking &&
          (s.grade === "A" || s.grade === "B") &&
          s.score_total !== null,
      )
      .sort(
        (a, b) =>
          (b.score_total ?? 0) - (a.score_total ?? 0) ||
          (a.rank_in_market_ab ?? Number.POSITIVE_INFINITY) -
            (b.rank_in_market_ab ?? Number.POSITIVE_INFINITY) ||
          a.code.localeCompare(b.code),
      );
    ranked.forEach((s, i) => {
      s.rank_in_market_ab = i + 1;
    });
  }
  return { ...snapshot, stocks };
}
