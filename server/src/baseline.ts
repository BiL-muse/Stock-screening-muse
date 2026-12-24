// No list/report data ships in this repo. Screening/featured data
// arrives only from the backend release after sync consent; the
// baseline seed is intentionally empty.
// existing stocks are not all marked NEW when the feature is enabled.
export interface TrackingUniverseExtra {
  code: string;
  ticker: string;
  name: string;
  market: "US" | "TW";
  industry: string;
  listing?: string;
  source: "tracking";
  price: number;
  price_date: string;
  max_drawdown_3m_pct: number;
  dd_high_date: string;
  dd_high_price: number;
  dd_low_date: string;
  dd_low_price: number;
  low_6m: number;
  low_6m_date: string;
  dist_from_6m_low_pct: number;
}
export const BASELINE_DATA_DATE = "";
export const BASELINE_MATCHED_KEYS: string[] = [];
export const TRACKING_UNIVERSE_EXTRAS: TrackingUniverseExtra[] = [];
