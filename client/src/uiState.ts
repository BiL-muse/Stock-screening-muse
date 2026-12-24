// Last-screen persistence: which tab / stock detail / research workspace
// is open, the list filters, expanded sections, and each screen's scroll
// position. A reload — manual refresh, or the shell reloading the page
// after Muse updates the interface content — restores that screen in
// place instead of resetting to 精選 at the top.
//
// The authoritative copy lives server-side (getUiState/saveUiState):
// a new build may be served from a different origin, where
// browser-local storage starts empty. A localStorage mirror (when the
// origin allows it) makes same-origin refreshes restore instantly,
// without waiting for the server round-trip; the server copy wins when
// it is newer. Scroll positions update the blob without notifying
// subscribers, so scrolling never re-renders the page.

import {
useCallback,
useEffect,
useRef,
useSyncExternalStore,
type Dispatch,
type SetStateAction,
} from "react";
import { api } from "./api";

type UiStateBlob = {
  updatedAt: number;
  values: Record<string, unknown>;
};

const LS_KEY = "mei-gu-tai-gu-die-shen:ui-state:v1";
const SCROLL_KEY = "__scroll";

function readLocal(): UiStateBlob | null {
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UiStateBlob>;
    if (
      typeof parsed.updatedAt !== "number" ||
      typeof parsed.values !== "object" ||
      parsed.values === null
    ) {
      return null;
    }
    return { updatedAt: parsed.updatedAt, values: parsed.values };
  } catch {
    return null;
  }
}

let blob: UiStateBlob | null =
  typeof window === "undefined" ? null : readLocal();
// Ready to render the restored screen: immediately when a local mirror
// exists, otherwise once the server copy has been fetched (or failed).
let ready = blob !== null;
let loadStarted = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function writeLocal() {
  if (!blob) return;
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify(blob));
  } catch {
    // Storage unavailable (sandboxed origin / quota): the server copy
    // still restores the screen, just after one round-trip.
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleServerSave() {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (blob) void api.saveUiState({ state: blob }).catch(() => {});
  }, 500);
}

/** Flush a pending save now (page hiding / unloading). */
export function flushUiState() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  writeLocal();
  if (blob) void api.saveUiState({ state: blob }).catch(() => {});
}

function ensureLoaded() {
  if (loadStarted) return;
  loadStarted = true;
  api
    .getUiState({})
    .then((r) => {
      if (r.state && (!blob || r.state.updatedAt > blob.updatedAt)) {
        blob = r.state;
        writeLocal();
      }
      ready = true;
      emit();
    })
    .catch(() => {
      ready = true;
      emit();
    });
}

/**
 * Whether the restored screen is known. Until then the app shows a
 * brief loading placeholder instead of flashing the default 精選 tab
 * and then jumping to the restored screen.
 */
export function useUiStateReady(): boolean {
  useEffect(ensureLoaded, []);
  return useSyncExternalStore(
    subscribe,
    () => ready,
    () => ready,
  );
}

/**
 * useState whose value survives reloads: restored from the saved blob
 * when present, written back (local mirror immediately, server
 * debounced) on every change. For navigation/filter state only —
 * never for form drafts or server data.
 */
export function usePersistedState<T>(
  key: string,
  initial: T,
): [T, Dispatch<SetStateAction<T>>] {
  useSyncExternalStore(
    subscribe,
    () => blob,
    () => blob,
  );
  // Keep the default's identity stable (call sites pass [] literals):
  // a fresh array/object each render would retrigger effects keyed on
  // the value while the key is absent from the blob.
  const initialRef = useRef(initial);
  const value =
    blob && key in blob.values ? (blob.values[key] as T) : initialRef.current;
  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (action) => {
      const current =
        blob && key in blob.values ? (blob.values[key] as T) : initial;
      const next =
        typeof action === "function"
          ? (action as (prev: T) => T)(current)
          : action;
      if (Object.is(next, current) && blob && key in blob.values) return;
      blob = {
        updatedAt: Date.now(),
        values: { ...(blob?.values ?? {}), [key]: next },
      };
      writeLocal();
      scheduleServerSave();
      emit();
    },
    // `initial` is a constant default at every call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  return [value, setValue];
}

// --- Scroll positions, keyed by screen identity -----------------------
// (view:<tab> / detail:<stock key> / research:<session id>). Kept in
// the same blob under __scroll, updated silently: no emit, so saving
// while scrolling cannot re-render or shift the page.

function scrollMap(): Record<string, number> {
  const raw = blob?.values[SCROLL_KEY];
  return typeof raw === "object" && raw !== null
    ? (raw as Record<string, number>)
    : {};
}

export function getSavedScroll(screenKey: string): number {
  const top = scrollMap()[screenKey];
  return typeof top === "number" && top > 0 ? top : 0;
}

export function saveScroll(screenKey: string, top: number) {
  const map = scrollMap();
  if (Math.abs((map[screenKey] ?? 0) - top) < 4) return;
  blob = {
    updatedAt: Date.now(),
    values: {
      ...(blob?.values ?? {}),
      [SCROLL_KEY]: { ...map, [screenKey]: Math.round(top) },
    },
  };
  writeLocal();
  scheduleServerSave();
}
