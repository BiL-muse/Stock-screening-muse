#!/usr/bin/env python3
"""Deterministic installer/updater for stock-screening-analysis.

Replaces prose-interpreted installation steps with one auditable script.
The agent's job shrinks to: obtain the user's explicit confirmation,
run this script, relay its JSON report, and handle permission cards /
space creation / schedules (platform actions a script cannot perform).

Modes:
  plan      Read-only: resolve source (including its commit SHA when
            resolvable), hash-compare every program file in target
            against source, and report changed/added/removed/
            unchanged counts and lists plus has_update. Default when
            no mode is given. Never writes target.
  install   Fresh install into --target (must be empty or absent,
            unless --force). Requires --i-confirm-install.
  update    Update an existing --target in place: program only
            (stale program files absent from the new version are
            removed; see protection rules below), personal/local
            data preserved. Screening lists and
            reports are NOT in this repo; after sync consent the
            interface pulls them from the backend release service.
            Requires --i-confirm-install.
  verify    Health check of an existing --target. Read-only.

Safety properties:
  - Mutating modes refuse to run without --i-confirm-install, so a
    script invocation can never substitute for user confirmation.
    Sync-reporting consent is separate and is never touched here.
  - No list/report data ships in the repo or is placed by this
    script; install/update apply program files only, never a
    paired list+report bundle. List/report releases are pulled by
    the interface from the backend after consent, separately.
  - Download integrity here is exactly: GitHub host allowlist
    (github.com / api.github.com / codeload.github.com), the
    tarball sha256 recorded in the report and install state, and
    a staged health check before anything is applied. This script
    performs no cryptographic signature verification of the
    tarball; do not describe it as doing so.
  - Tar members are path-checked; absolute/parent-escaping members
    abort the run.
  - Placement is staged: files land in a temp dir, are
    health-checked there, then moved into place. Verification or
    staged-health failure changes nothing. There is no local backup
    or automatic restore; version rollback is done from GitHub
    (re-run update with --ref <previous branch/tag/commit>).
  - Personal/local state is never copied from source, never
    overwritten, and never deleted by stale-file cleanup:
    .sync/, app.db*, .install-state.json (rewritten only on
    success), node_modules/, .git/.
  - Protection rule for cleanup: only paths inside the program
    scope (PROGRAM_DIRS trees + PROGRAM_FILES) are ever removed,
    and only when absent from the new source. Anything outside
    the program scope is treated as a user custom file and is
    never touched. Conversely, unknown files placed inside a
    program tree are treated as stale program files: plan lists
    them under "removed" before any update is confirmed.

Source resolution (--source):
  - a local directory (already-downloaded repo checkout), or
  - an https://github.com/<owner>/<repo> URL: the --ref (branch/
    tag/commit, default main) is first resolved to a full commit
    SHA via api.github.com when possible, then downloaded as a
    tarball from codeload.github.com only (host allowlist),
    pinned to that SHA. If SHA resolution fails, commit_sha is
    reported as null with commit_sha_error giving the reason --
    never guessed -- and the tarball is fetched by ref as before.
    No other hosts are fetched.

Exit codes: 0 ok, 2 usage/confirmation, 3 verification failed,
4 health check failed, 6 other error.
Every run prints one JSON report to stdout.
"""
import argparse
import fnmatch
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import re
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

INSTALLER_VERSION = "1.2.0"
ALLOWED_DOWNLOAD_HOSTS = {"codeload.github.com", "api.github.com"}
# Protection list: paths (relative, posix) never copied from source,
# never overwritten, and never deleted by stale-file cleanup.
PRESERVE_PREFIXES = (".sync/", "node_modules/", ".git/")
PRESERVE_FILES = {".install-state.json"}
PRESERVE_GLOBS = ("app.db*",)  # database + -wal/-shm/journal sidecars
# Program trees replaced as a unit on update.
PROGRAM_DIRS = ("client", "server", "drizzle", "skill", "docs")
# Legacy trees shipped by older versions, removed from the repo in the
# slimming release. Never copied from source; included in target-side
# cleanup scope only so existing installs shed them on update.
LEGACY_PROGRAM_DIRS = ("data-pipeline",)
# DATA-PLAN.md is no longer shipped; it stays listed only so the
# cleanup scope removes it from existing installs on update.
PROGRAM_FILES = ("space.json", "package.json", "bun.lock", "bunfig.toml",
                 "tsconfig.base.json", "README.md", "IMPORT.md", "AGENTS.md",
                 "DATA-PLAN.md", "install.py")
REQUIRED_FILES = (
    "space.json", "package.json", "client/src/App.tsx",
    "server/src/actions.ts", "server/src/schema.ts",
    "skill/SKILL.md", "docs/pack-extraction-skill.md",
)
# Machine-readable protection rules, echoed in every plan/update report.
PROTECTION_RULES = {
    "never_overwritten_or_deleted": [
        ".sync/", "app.db*", ".install-state.json (rewritten only "
        "on success)", "node_modules/", ".git/",
    ],
    "cleanup_scope": (
        "stale-file removal only touches paths inside PROGRAM_DIRS "
        "trees or PROGRAM_FILES that are absent from the new source"),
    "user_custom_files": (
        "any path outside the program scope is a user custom file "
        "and is never touched; unknown files inside a program tree "
        "count as stale program files and are listed in plan "
        "'removed' before confirmation"),
    "program_dirs": list(PROGRAM_DIRS),
    "legacy_program_dirs_cleanup_only": list(LEGACY_PROGRAM_DIRS),
    "program_files": list(PROGRAM_FILES),
}


def now_taipei():
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def sha256_file(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class InstallError(Exception):
    def __init__(self, msg, code=6):
        super().__init__(msg)
        self.code = code


def is_preserved(rel):
    parts = rel.split("/")
    if any(part in (".sync", "node_modules", ".git") for part in parts):
        return True
    return rel in PRESERVE_FILES or any(
        fnmatch.fnmatch(rel, g) for g in PRESERVE_GLOBS) or any(
        rel == p.rstrip("/") or rel.startswith(p) for p in PRESERVE_PREFIXES)


def is_program_path(rel):
    """True if rel is inside the program scope cleanup may touch."""
    if rel in PROGRAM_FILES:
        return True
    return any(rel == d or rel.startswith(d + "/")
               for d in PROGRAM_DIRS + LEGACY_PROGRAM_DIRS)


def safe_rel(name):
    p = Path(name)
    if p.is_absolute() or ".." in p.parts or not p.parts:
        raise InstallError(f"unsafe path in archive: {name!r}", 3)
    return p.as_posix()


_SHA_RE = re.compile(r"^[0-9a-f]{40}$")


def _resolve_commit_sha(owner, repo, ref):
    """Resolve ref to a full commit SHA via the GitHub API.

    Returns (sha, None) on success, (None, reason) on any failure.
    Never guesses: a short SHA or branch name is not a commit SHA
    until the API (or a full 40-hex ref itself) says so.
    """
    if _SHA_RE.match(ref):
        return ref, None
    url = (f"https://api.github.com/repos/{owner}/{repo}/commits/"
           f"{urllib.parse.quote(ref, safe='')}")
    host = url.split("/")[2]
    if host not in ALLOWED_DOWNLOAD_HOSTS:
        return None, f"api host not allowlisted: {host}"
    req = urllib.request.Request(url, headers={
        "User-Agent": "install.py",
        "Accept": "application/vnd.github+json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        return None, f"github api resolution failed: {type(e).__name__}: {e}"
    sha = data.get("sha")
    if not (isinstance(sha, str) and _SHA_RE.match(sha)):
        return None, "github api response carried no valid commit sha"
    return sha, None


def resolve_source(source, ref, workdir):
    """Return (source_dir, source_desc). Downloads only from allowlist."""
    if source.startswith("https://"):
        parts = source.rstrip("/").removesuffix(".git").split("/")
        if len(parts) < 5 or parts[2] != "github.com":
            raise InstallError(
                "only https://github.com/<owner>/<repo> URLs are accepted", 2)
        owner, repo = parts[3], parts[4]
        commit_sha, commit_sha_error = _resolve_commit_sha(owner, repo, ref)
        # Pin the tarball to the resolved commit when we have one, so
        # the recorded SHA is the tree actually downloaded.
        fetch_ref = commit_sha or ref
        url = f"https://codeload.github.com/{owner}/{repo}/tar.gz/{fetch_ref}"
        host = url.split("/")[2]
        if host not in ALLOWED_DOWNLOAD_HOSTS:
            raise InstallError(f"download host not allowlisted: {host}", 2)
        req = urllib.request.Request(url, headers={"User-Agent": "install.py"})
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                raw = resp.read()
        except Exception as e:
            raise InstallError(f"download failed: {type(e).__name__}: {e}", 6)
        dest = Path(workdir) / "source"
        dest.mkdir(parents=True)
        tarball_top = None
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:
            for m in tar.getmembers():
                rel = safe_rel(m.name)
                # Strip the single top-level <repo>-<ref>/ prefix.
                if "/" in rel:
                    tarball_top, rel = rel.split("/", 1)
                else:
                    tarball_top, rel = rel, ""
                if not rel or not m.isfile():
                    continue
                out = dest / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(tar.extractfile(m).read())
        if commit_sha is None and tarball_top:
            # codeload names the top dir <repo>-<full-sha> for commit
            # fetches; accept it only as a full 40-hex suffix.
            suffix = tarball_top[len(repo) + 1:] \
                if tarball_top.startswith(repo + "-") else ""
            if _SHA_RE.match(suffix):
                commit_sha, commit_sha_error = suffix, None
        return dest, {"kind": "github-tarball", "repo": f"{owner}/{repo}",
                      "ref": ref, "commit_sha": commit_sha,
                      "commit_sha_error": commit_sha_error,
                      "tarball_sha256": sha256_bytes(raw)}
    src = Path(source).expanduser()
    if not src.is_dir():
        raise InstallError(f"source directory not found: {src}", 2)
    commit_sha, commit_sha_error = None, "local-dir source has no commit"
    if (src / ".git").exists():
        try:
            out = subprocess.run(
                ["git", "-C", str(src), "rev-parse", "HEAD"],
                capture_output=True, text=True, timeout=15)
            cand = out.stdout.strip()
            if out.returncode == 0 and _SHA_RE.match(cand):
                commit_sha, commit_sha_error = cand, None
            else:
                commit_sha_error = "git rev-parse HEAD failed in local source"
        except Exception as e:
            commit_sha_error = f"git rev-parse failed: {type(e).__name__}: {e}"
    return src, {"kind": "local-dir", "path": str(src),
                 "commit_sha": commit_sha,
                 "commit_sha_error": commit_sha_error}


def collect_program_files(source_dir):
    """Relative paths of program files present in source."""
    rels = []
    for d in PROGRAM_DIRS:
        base = source_dir / d
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*")):
            if p.is_file():
                rel = p.relative_to(source_dir).as_posix()
                if not is_preserved(rel) and "__pycache__" not in rel:
                    rels.append(rel)
    for f in PROGRAM_FILES:
        if (source_dir / f).is_file():
            rels.append(f)
    return sorted(set(rels))


def collect_target_program_files(target):
    """Program-scope files currently in target (cleanup candidates).

    Same scope as collect_program_files, but __pycache__ is included
    so generated bytecode absent from source is reported/removed as
    stale. Preserved paths are always excluded.
    """
    if not target.is_dir():
        return []
    rels = []
    for d in PROGRAM_DIRS + LEGACY_PROGRAM_DIRS:
        base = target / d
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*")):
            if p.is_file() and not p.is_symlink():
                rel = p.relative_to(target).as_posix()
                if not is_preserved(rel):
                    rels.append(rel)
    for f in PROGRAM_FILES:
        if (target / f).is_file():
            rels.append(f)
    return sorted(set(rels))


def diff_program_files(stage, target, source_rels):
    """Hash-compare staged source program files against target.

    Read-only with respect to target. Returns changed/added/removed/
    unchanged lists and counts; has_update is any non-unchanged file.
    """
    target_rels = collect_target_program_files(target)
    source_set, target_set = set(source_rels), set(target_rels)
    changed, unchanged = [], []
    for rel in sorted(source_set & target_set):
        if sha256_file(stage / rel) == sha256_file(target / rel):
            unchanged.append(rel)
        else:
            changed.append(rel)
    added = sorted(source_set - target_set)
    removed = sorted(target_set - source_set)
    return {
        "changed": changed,
        "added": added,
        "removed": removed,
        "unchanged": unchanged,
        "counts": {"changed": len(changed), "added": len(added),
                   "removed": len(removed), "unchanged": len(unchanged)},
        "has_update": bool(changed or added or removed),
    }


def remove_stale_program_files(target, removed):
    """Delete stale program files; protection list is never deleted.

    Every candidate is re-checked against the protection rules at
    deletion time, not just trusted from the diff. Empty directories
    left inside program trees are pruned (program roots are kept).
    """
    deleted, skipped_protected = [], []
    for rel in removed:
        if is_preserved(rel) or not is_program_path(rel):
            skipped_protected.append(rel)
            continue
        p = target / rel
        if p.is_file() and not p.is_symlink():
            p.unlink()
            deleted.append(rel)
            parent = p.parent
            while parent != target and parent.name not in PROGRAM_DIRS \
                    and is_program_path(
                        parent.relative_to(target).as_posix()):
                # legacy roots (e.g. data-pipeline/) are pruned too
                # once empty; program roots are kept
                try:
                    parent.rmdir()  # only succeeds when empty
                except OSError:
                    break
                parent = parent.parent
    return deleted, skipped_protected


def migration_check(root):
    """Migrations must be contiguous and journal-paired. The space
    runtime applies them; the installer only refuses to stage a
    broken set (missing file or journal entry = failed build later)."""
    mig_dir = root / "drizzle"
    files = sorted(p.name for p in mig_dir.glob("*.sql")) if mig_dir.is_dir() else []
    problems = []
    nums = []
    for name in files:
        head = name.split("_", 1)[0]
        if not head.isdigit():
            problems.append(f"migration without numeric prefix: {name}")
        else:
            nums.append(int(head))
    if nums and nums != list(range(min(nums), max(nums) + 1)):
        problems.append(f"migration numbering not contiguous: {nums}")
    journal = mig_dir / "meta" / "_journal.json"
    journal_entries = None
    if journal.exists():
        try:
            journal_entries = len(json.loads(
                journal.read_text(encoding="utf-8")).get("entries", []))
        except Exception:
            problems.append("drizzle/meta/_journal.json is not valid JSON")
    if journal_entries is not None and files and journal_entries != len(files):
        problems.append(
            f"journal entries ({journal_entries}) != migration files ({len(files)}); "
            "migration and journal must ship as a pair")
    return {"files": files, "count": len(files),
            "journal_entries": journal_entries, "problems": problems}


def health_check(root):
    checks = {}
    for rel in REQUIRED_FILES:
        checks[f"exists:{rel}"] = (root / rel).is_file()
    try:
        space = json.loads((root / "space.json").read_text(encoding="utf-8"))
        checks["space_json:slug"] = bool(space.get("slug"))
        checks["space_json:name"] = bool(space.get("name"))
    except Exception:
        checks["space_json:parse"] = False
    # No list/report data may ship in the program tree.
    checks["no_repo_bundle"] = not list(root.glob("data-bundle.tar.gz.b64.part*"))
    mig = migration_check(root)
    checks["migrations:paired"] = not mig["problems"]
    # Personal state must never arrive from the source tree.
    checks["no_sync_state_shipped"] = not (root / ".sync").exists() or \
        (root / ".install-state.json").exists()
    failed = [k for k, v in checks.items() if not v]
    return {"ok": not failed, "checks": checks, "failed": failed,
            "migrations": mig}


def read_state(target):
    p = target / ".install-state.json"
    if p.exists():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            raise InstallError(
                ".install-state.json unreadable; refusing to guess state", 6)
    return None


def apply_staged(target, stage_dir, rels):
    for rel in rels:
        src = stage_dir / rel
        dest = target / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(dest.suffix + ".install-tmp")
        shutil.copyfile(src, tmp)
        os.replace(tmp, dest)


def run(args):
    report = {"installer_version": INSTALLER_VERSION, "mode": args.mode,
              "started_at_taipei": now_taipei()}
    target = Path(args.target).expanduser()
    if args.mode in ("install", "update") and not args.i_confirm_install:
        raise InstallError(
            f"mode {args.mode} mutates the target and requires "
            "--i-confirm-install (explicit user confirmation first; "
            "sync consent remains a separate decision)", 2)

    if args.mode == "verify":
        if not target.is_dir():
            raise InstallError(f"target not found: {target}", 2)
        report["health"] = health_check(target)
        report["state"] = read_state(target)
        report["result"] = "OK" if report["health"]["ok"] else "FAIL"
        return report, 0 if report["health"]["ok"] else 4

    # Stage next to the target for mutating modes (same filesystem,
    # not size-capped tmpfs); plan mode stages in the system temp dir
    # program files only.
    stage_parent = None
    if args.mode in ("install", "update") and target.parent.is_dir():
        stage_parent = str(target.parent)
    with tempfile.TemporaryDirectory(prefix=".stock-install-",
                                     dir=stage_parent) as td:
        source_dir, source_desc = resolve_source(args.source, args.ref, td)
        report["source"] = source_desc
        report["bundle"] = None
        report["data_source"] = "backend release after sync consent; repo ships no list/report data"
        program_rels = collect_program_files(source_dir)
        stage = Path(td) / "stage"
        stage.mkdir()
        for rel in program_rels:
            out = stage / rel
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source_dir / rel, out)
        bundle_rels = []
        all_rels = sorted(set(program_rels))
        report["files"] = {"program": len(program_rels),
                           "bundle_data": bundle_rels,
                           "total": len(all_rels)}
        staged_health = health_check(stage)
        report["staged_health"] = staged_health
        if not staged_health["ok"]:
            raise InstallError(
                f"staged tree failed health check: {staged_health['failed']}", 4)

        # Hash diff is computed for plan and for install/update
        # (pre-apply), so the report always shows the real delta.
        diff = diff_program_files(stage, target, all_rels)
        report["diff"] = diff
        report["has_update"] = diff["has_update"]
        report["protection"] = PROTECTION_RULES

        if args.mode == "plan":
            report["target"] = str(target)
            report["target_exists"] = target.is_dir()
            report["state"] = read_state(target) if target.is_dir() else None
            report["installed_commit_sha"] = (
                (report["state"] or {}).get("applied_commit_sha")
                or ((report["state"] or {}).get("source") or {})
                .get("commit_sha"))
            report["source_commit_sha"] = source_desc.get("commit_sha")
            # Back-compat aliases, now hash-based (not mere existence).
            report["would_replace"] = diff["changed"]
            report["would_add"] = diff["added"]
            report["would_remove"] = diff["removed"]
            report["preserved"] = (
                sorted(PRESERVE_FILES) + list(PRESERVE_GLOBS)
                + list(PRESERVE_PREFIXES))
            report["result"] = "OK"
            report["note"] = ("plan only; nothing written to target. "
                              "Agent still handles permission cards, "
                              "space creation, schedules, and separate "
                              "sync consent.")
            return report, 0

        # install / update
        if args.mode == "install" and target.is_dir() and any(target.iterdir()) \
                and not args.force:
            raise InstallError(
                "install target is not empty; use update mode or --force", 2)
        if args.mode == "update" and not target.is_dir():
            raise InstallError("update target does not exist; use install", 2)
        target.mkdir(parents=True, exist_ok=True)
        prev_state = read_state(target)
        apply_staged(target, stage, all_rels)
        removed_files, skipped_protected = remove_stale_program_files(
            target, diff["removed"])
        report["removed_files"] = removed_files
        report["removed_skipped_protected"] = skipped_protected
        health = health_check(target)
        report["health"] = health
        if not health["ok"]:
            raise InstallError(
                f"post-apply health check failed: {health['failed']}; "
                "no automatic restore - roll back by re-running update "
                "with --ref <previous GitHub branch/tag/commit>", 4)
        state = {
            "installer_version": INSTALLER_VERSION,
            "installed_at_taipei": now_taipei(),
            "mode": args.mode,
            "source": source_desc,
            "applied_commit_sha": source_desc.get("commit_sha"),
            "applied_commit_sha_error":
                source_desc.get("commit_sha_error"),
            "previous_commit_sha":
                (prev_state or {}).get("applied_commit_sha")
                or ((prev_state or {}).get("source") or {})
                .get("commit_sha")
                or (prev_state or {}).get("previous_commit_sha"),
            "release_sequence": (prev_state or {}).get("release_sequence"),
            "base_dates": (prev_state or {}).get("base_dates"),
            "previous_release_sequence":
                (prev_state or {}).get("release_sequence"),
            "files_applied": len(all_rels),
            "migrations": health["migrations"]["files"],
        }
        (target / ".install-state.json").write_text(
            json.dumps(state, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8")
        report["state"] = state
        report["result"] = "OK"
        report["next_steps_agent"] = [
            "create/edit the space from target client/server/drizzle "
            "(runtime applies migrations)",
            "permission cards approved by the user one by one",
            "probeSyncPermission once before first open (no data sent)",
            "create pull schedules Mon 06:00/06:30/07:00 Asia/Taipei "
            "and tracking-schedule-outbox-patrol every 10 minutes",
            "sync-reporting consent decided by the user on first open, "
            "separately from install confirmation",
        ]
        return report, 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("mode", nargs="?", default="plan",
                    choices=("plan", "install", "update", "verify"))
    ap.add_argument("--source", default=".",
                    help="local repo dir or https://github.com/<owner>/<repo>")
    ap.add_argument("--ref", default="main", help="git ref for URL source")
    ap.add_argument("--target", required=True, help="install target directory")
    ap.add_argument("--i-confirm-install", action="store_true",
                    help="explicit user confirmation for mutating modes")
    ap.add_argument("--force", action="store_true",
                    help="install into a non-empty target")
    ap.add_argument("--skip-bundle-data", action="store_true",
                    help="deprecated no-op kept for compatibility; "
                         "install/update are always program-only")
    args = ap.parse_args()
    try:
        report, code = run(args)
    except InstallError as e:
        report = {"installer_version": INSTALLER_VERSION, "mode": args.mode,
                  "result": "FAIL", "error": str(e)}
        code = e.code
    except Exception as e:  # never traceback-only; always JSON
        report = {"installer_version": INSTALLER_VERSION, "mode": args.mode,
                  "result": "FAIL", "error": f"{type(e).__name__}: {e}"}
        code = 6
    print(json.dumps(report, ensure_ascii=False, indent=2))
    sys.exit(code)


if __name__ == "__main__":
    main()
