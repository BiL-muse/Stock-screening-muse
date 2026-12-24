// Host-side READ-ONLY file access for the opt-in sync module
// (2026-12-21 proposal; read-only since the EROFS consent fix).
//
// Sync state (consent, anonymous install id/key, queue, and the
// consent-flow lock record) lives in the space DB table
// `sync_client_state` — a fresh install's artifact directory can be a
// read-only filesystem, so writing sync files there made consent
// impossible to record (EROFS: read-only file system, mkdir '.sync').
// No code path in this artifact writes, creates, or deletes any sync
// file anymore; this handler deliberately offers no write operation.
//
// The files under <spaceDir>/.sync/ are only ever READ:
//   sync-lock.json   — hand-placed fail-closed kill switch. The developer's local
//                      install has lock:true (reason "developer-local"); it is
//                      re-read on every gate check and takes precedence
//                      over the DB state, so that install stays at zero
//                      requests no matter what the DB contains. A
//                      corrupt / unknown-version file also blocks
//                      (fail-closed). A legacy lock:false file (written
//                      by the old consent flow on installs where the
//                      filesystem was writable) is imported into the DB
//                      once by sync.ts; a missing file is a fresh
//                      install awaiting consent.
//   sync-state.json  — legacy client state from before the DB move;
//                      imported into the DB once by sync.ts when the DB
//                      has none and the install is not file-locked.
//                      Never written again.
//   sync-config.json — optional local endpoint override {version,
//                      endpoint} for testing / endpoint migration;
//                      absent = use the built-in endpoint in sync.ts.
// These files are listed in the artifact .gitignore and must never be
// copied into the GitHub repo or the data bundle.

import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, normalize } from "node:path";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const SYNC_FILES = [
  "sync-lock.json",
  "sync-state.json",
  "sync-config.json",
] as const;
type SyncFile = (typeof SYNC_FILES)[number];

export const privileged = definePrivilegedContracts({
  syncFiles: {
    request: z.object({
      spaceDir: z.string().min(1).max(512),
      // Read-only by design: sync state persists in the space DB, and
      // the hand-placed lock file must be impossible for code to alter.
      op: z.enum(["readAll"]),
    }),
    response: z.object({
      ok: z.boolean(),
      lock: z.string().nullable(),
      state: z.string().nullable(),
      config: z.string().nullable(),
      error: z.string(),
    }),
    timeoutMs: 15_000,
  },
});

function validSpaceDir(dir: string): boolean {
  if (!isAbsolute(dir) || dir.includes("\0")) return false;
  if (normalize(dir) !== dir.replace(/\/+$/, "")) return false;
  // The artifact directory itself (slug-shaped basename); never a system
  // or home directory. Our own actions pass ctx.spaceDir verbatim.
  return /^[a-z0-9][a-z0-9-]{0,127}$/.test(basename(dir));
}

/**
 * Sync directory inside the artifact data dir: <spaceDir>/.sync/.
 * Excluded from the repo via .gitignore and the code-only sync rule.
 */
function syncDir(spaceDir: string): string {
  return join(spaceDir.replace(/\/+$/, ""), ".sync");
}

async function readOne(dir: string, file: SyncFile): Promise<string | null> {
  try {
    return await readFile(join(dir, file), "utf-8");
  } catch (e) {
    // Missing directory/file = fresh install; anything else (permission,
    // I/O) propagates so the caller fails closed instead of treating an
    // unreadable lock file as "no lock".
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async syncFiles(args) {
    const empty = { lock: null, state: null, config: null };
    if (!validSpaceDir(args.spaceDir)) {
      return { ok: false, ...empty, error: "invalid space dir" };
    }
    const dir = syncDir(args.spaceDir);
    try {
      const [lock, state, config] = await Promise.all([
        readOne(dir, "sync-lock.json"),
        readOne(dir, "sync-state.json"),
        readOne(dir, "sync-config.json"),
      ]);
      return { ok: true, lock, state, config, error: "" };
    } catch (e) {
      return {
        ok: false,
        ...empty,
        error: e instanceof Error ? e.message : "sync file access failed",
      };
    }
  },
});
