import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { HOME, readConfig, writeConfig } from "./config.js"
import { BOOT_STAGES_PATH, isHosted } from "./hosted_status.js"
import { git, SCRATCH_PREFIX, withRepoLock, WORKSPACES_DIR } from "./repos.js"

// ---------------------------------------------------------------------------
// Housekeeping. Everything this companion ever deletes on its own is in this
// file.
//
// Every session linked to a GitHub repository gets its own working tree under
// ~/.configure-my-ai/workspaces, and nothing ever removed one. On a laptop
// that runs local sessions for months that is hundreds of full checkouts —
// gigabytes of files nobody will open again — and a disk filling up is
// exactly the "my machine got slower the longer I used this" that a
// background companion must never be the cause of.
//
// So old workspaces are tidied, on two rules that both have to hold:
//
//   OLD     the directory has not been used for the keep window (14 days on
//           a laptop unless its owner chose otherwise, 7 on a cloud machine
//           — see keepDays). "Used" is the directory's own mtime, which
//           repos.js bumps every time a job resolves or prepares it — see
//           markWorkspaceUsed. No marker files inside the tree (git add -A
//           would sweep those into a pull request), no registry to fall out
//           of step.
//
//   SAFE    removing it can be PROVEN to lose nothing. A working tree
//           with uncommitted or untracked files is never touched,
//           whatever its age. Neither is one whose HEAD sits on a commit
//           no branch holds — branches live in the shared clone and
//           survive the working tree, so a clean tree whose HEAD is on
//           any branch, local or remote, loses nothing but files git can
//           reproduce. When a check cannot run (an orphaned tree whose
//           clone was deleted by hand), the answer is "can't prove it",
//           and the directory stays.
//
// The shared clones are the cache every working tree hangs off, so they are
// kept far longer (4x) and only removed when no working tree references them,
// nothing is uncommitted, no local branch holds a commit the remote lacks,
// and the stash is empty. Scratch workspaces exist only on machines
// Configure My AI runs, where every turn's files are read back to the
// platform and re-seeded on the next one, so age alone decides for them.
//
// The same pass clears what else the companion itself leaves behind, and
// nothing it did not make:
//
//   ITS LOGS        the log files it writes itself, by name (COMPANION_LOGS),
//                   in its own directory. One not written for the keep
//                   window goes; one grown past a size limit keeps its last
//                   lines. Any other *.log there is somebody else's.
//   ITS TURN        browser-turns/<job>, the throwaway directory a browser
//   FOLDERS         turn with no repository runs in. Removed when old AND it
//                   holds nothing but the settings folder the companion
//                   wrote there. A file a run left in one is somebody's
//                   output, and the folder stays.
//   ON A CLOUD      files in /tmp nothing has touched for a day (the npm
//   MACHINE ONLY    cache lives there), and crash dumps. Never on a laptop,
//                   where /tmp and the npm cache are the owner's.
//
// Never touched, on any machine: the vendor's logins (the home directory,
// and the *-profiles directories here), the installed tools (the npm
// prefix), config.json and the rest of the companion's state, anything
// outside the directories named above, and the working directory of a run
// in flight (holdWorkdirs).
//
// Everything here is best-effort: housekeeping must never cost a run, so a
// failed check keeps the directory and a failed removal is left for the next
// pass.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000

const DEFAULT_KEEP_DAYS = 14
// A cloud machine's disk is a gigabyte or two, not a laptop's hundreds, and
// nobody keeps work on it: a session's files are read back to the platform
// and its branches are pushed. So its windows are shorter.
const CLOUD_KEEP_DAYS = 7
const CLOUD_SCRATCH_DAYS = 3
const CLOUD_TMP_DAYS = 1
// The shared clone is minutes of re-download on a big repository, while a
// working tree is seconds of re-checkout — so the cache earns a longer stay.
const CLONE_KEEP_MULTIPLIER = 4

// The logs the companion writes into its own directory: the browser tools'
// (runtimes/shared.js, envForBrowser) and, on a cloud machine, the one the
// install left behind. By name, not `*.log`: somebody who points their own
// service's output into this directory made that file, and it is theirs. A
// new log the companion starts writing is added here.
const COMPANION_LOGS = ["browser-mcp.log", "bootstrap.log"]

// A companion log past this size keeps only its last quarter. The browser
// tools append a few lines per call and nothing else ever shortened the file.
const LOG_MAX_BYTES = 5 * 1024 * 1024
const CLOUD_LOG_MAX_BYTES = 1024 * 1024

// Where a browser turn with no repository runs (runtimes/cursor.js,
// browserTurnWorkspace) — one directory per job, never used again.
const BROWSER_TURNS_DIR = path.join(HOME, "browser-turns")
// The one thing the companion writes into such a directory.
const TURN_SETTINGS_DIR = ".cursor"

// Where a Linux machine leaves crash dumps, when it leaves any.
const CRASH_DIRS = ["/var/crash", "/var/lib/systemd/coredump"]

// One sweep looks at no more than this many entries and goes no deeper than
// this. A pass that cannot finish is finished by the next one.
const SWEEP_BUDGET = 100000
const SWEEP_MAX_DEPTH = 32

// Once a day. The ages are measured in days, so running more often buys
// nothing; the first pass runs at startup for the machines that never stay
// up a whole day. (A cloud machine whose disk is filling does not wait for
// it — see disk.js.)
export const TIDY_EVERY_MS = DAY_MS

function envKeepDays() {
  const raw = process.env.CMA_TIDY_DAYS
  if (raw === undefined || raw === "") return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

// What "Clean up old files" on the Devices page was last set to, or null
// when it never arrived. Kept in config.json rather than in memory, so a
// companion that starts with no network still honours "Off".
export function deviceKeepDays() {
  const stored = readConfig().tidyDays
  return typeof stored === "number" && Number.isFinite(stored) && stored >= 0 ? stored : null
}

// Take the setting as it arrives on the heartbeat. True when it changed.
// Anything that is not a number of days is ignored: an older server sends no
// field at all, and a damaged value must never read as "keep nothing".
export function saveDeviceKeepDays(value) {
  if (value === null || value === undefined || value === "") return false
  const days = Number(value)
  if (!Number.isFinite(days) || days < 0) return false
  if (days === (deviceKeepDays() ?? DEFAULT_KEEP_DAYS)) return false

  writeConfig({ tidyDays: days })
  return true
}

// How long an unused working tree is kept. 0 disables tidying entirely.
// Three inputs, in this order:
//
//   CMA_TIDY_DAYS     in the environment. Wins outright, on any machine.
//   a cloud machine   7 days. The Devices page setting is a laptop's: a
//                     small disk nobody can log into is no place for "Off".
//   the Devices page  "Clean up old files" — off, or a number of days.
//
// and 14 days when none of them says anything. Read at call time, not import
// time, so the tests (and a long-running companion whose owner changes the
// setting) see the current value.
export function keepDays() {
  const fromEnv = envKeepDays()
  if (fromEnv !== null) return fromEnv
  if (isHosted()) return CLOUD_KEEP_DAYS
  return deviceKeepDays() ?? DEFAULT_KEEP_DAYS
}

// Scratch workspaces only exist on a cloud machine, where they are the first
// thing worth reclaiming: every file in one is already on the platform.
export function scratchKeepDays() {
  const fromEnv = envKeepDays()
  if (fromEnv !== null) return fromEnv
  return isHosted() ? CLOUD_SCRATCH_DAYS : keepDays()
}

// ---------------------------------------------------------------------------
// Directories in use.
//
// Age already protects a running job — every job bumps its workspace's clock
// on the way in — but "it was used recently" is an inference and "a run is
// in it right now" is a fact. The runner holds each run's working
// directories for as long as the run lasts, and nothing below removes a
// directory that is, contains, or sits inside one of them.
// ---------------------------------------------------------------------------

const held = new Map()

function real(target) {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(String(target))
  }
}

function within(target, root) {
  const rel = path.relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

// Returns the release. Counted, so two runs in one directory hold it until
// both are done.
export function holdWorkdirs(dirs) {
  const mine = [...new Set((dirs || []).filter(Boolean).map((dir) => path.resolve(String(dir))))]
  for (const dir of mine) held.set(dir, (held.get(dir) || 0) + 1)

  let released = false
  return () => {
    if (released) return
    released = true
    for (const dir of mine) {
      const count = (held.get(dir) || 1) - 1
      if (count > 0) held.set(dir, count)
      else held.delete(dir)
    }
  }
}

// Resolved when asked, not when held: a turn's directory may not exist yet
// at the moment its run is registered.
function heldDirs() {
  return [...held.keys()].map(real)
}

function inUse(dir) {
  if (held.size === 0) return false
  const target = real(dir)
  return heldDirs().some((active) => within(active, target) || within(target, active))
}

function olderThan(dir, ms, now) {
  try {
    return now - fs.statSync(dir).mtimeMs > ms
  } catch {
    // Already gone, or unreadable — either way not ours to age.
    return false
  }
}

// What one entry under WORKSPACES_DIR is. The names are a contract repos.js
// writes: a working tree is `<owner__repo>@<workspace>` (nothing else may
// contain "@" — slugs and workspace keys are both sanitised past it), a
// scratch workspace is `scratch__<key>` with no git in it, and a shared
// clone has a real .git DIRECTORY. Anything else — including a symlink,
// which is never followed — is not ours and is left alone.
function classify(name, dir) {
  if (name.startsWith(".")) return null

  let stat
  try {
    stat = fs.lstatSync(dir)
  } catch {
    return null
  }
  if (!stat.isDirectory()) return null

  if (name.includes("@")) return "worktree"

  try {
    if (fs.statSync(path.join(dir, ".git")).isDirectory()) return "clone"
  } catch {
    // No .git at all — the scratch check below decides.
  }

  if (name.startsWith(SCRATCH_PREFIX)) return "scratch"
  return null
}

// Remove one session working tree, or prove why not.
//
// Under the same per-repository lock repo.ensure takes, so a session
// resuming at the exact moment of a tidy pass queues rather than races —
// and the age is re-checked under the lock for the same reason.
async function removeWorktree(dir, name, cutoffMs, now) {
  const cloneDir = path.join(WORKSPACES_DIR, name.slice(0, name.indexOf("@")))
  // An orphan whose clone was deleted by hand cannot answer any git
  // question, so nothing about it can be proven. It stays.
  if (!fs.existsSync(path.join(cloneDir, ".git"))) return false

  return withRepoLock(path.basename(cloneDir), async () => {
    if (!olderThan(dir, cutoffMs, now) || inUse(dir)) return false

    // Uncommitted or untracked work is the user's, even in a directory we
    // created. The skills bundle repos.js writes is in info/exclude, so a
    // tree that only ever ran turns reads clean here.
    const status = await git(dir, ["status", "--porcelain"])
    if (!status.ok || status.stdout.trim() !== "") return false

    // Branches are shared refs and survive the working tree; a HEAD on any
    // of them loses nothing. A detached HEAD on a commit NO branch holds is
    // the one thing removal would orphan — `git branch --contains` can't
    // ask this (it prints a "(no branch)" row for every detached HEAD), so
    // the refs are asked directly.
    const anchored = await git(dir, [
      "for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)",
      "refs/heads", "refs/remotes"
    ])
    if (!anchored.ok || anchored.stdout.trim() === "") return false

    // No --force, deliberately: git re-checks for modified and untracked
    // files and refuses, which backstops every check above. Removing through
    // git also drops the administrative entry, so the same path can be
    // added again by a later session.
    const removed = await git(cloneDir, ["worktree", "remove", dir])
    return removed.ok
  })
}

// Remove one shared clone, or prove why not. Only reached when no working
// tree hangs off it any more; everything a clone could still be keeping safe
// is checked for directly.
async function removeClone(dir, name, cutoffMs, now) {
  return withRepoLock(name, async () => {
    if (!olderThan(dir, cutoffMs, now) || inUse(dir)) return false
    // Re-listed under the lock: a worktree added while we waited wins.
    if (listWorktreeNames(name).length > 0) return false

    const status = await git(dir, ["status", "--porcelain"])
    if (!status.ok || status.stdout.trim() !== "") return false

    // Any commit on a local branch that no remote has would be lost with
    // the clone — one question answers it for every branch at once.
    const unpushed = await git(dir, ["log", "--branches", "--not", "--remotes", "-1", "--format=%H"])
    if (!unpushed.ok || unpushed.stdout.trim() !== "") return false

    // Stashes live in the clone (shared across its worktrees), and push's
    // carry-the-work dance uses them — an entry a failed run left behind is
    // still somebody's work.
    const stash = await git(dir, ["stash", "list"])
    if (!stash.ok || stash.stdout.trim() !== "") return false

    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  })
}

function listWorktreeNames(cloneName) {
  try {
    return fs.readdirSync(WORKSPACES_DIR).filter((entry) => entry.startsWith(`${cloneName}@`))
  } catch {
    return []
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`

// One pass over WORKSPACES_DIR. Returns what it removed, and says so on the
// companion's log only when there was something to say — a quiet machine's
// terminal stays quiet.
export async function tidyWorkspaces({ log = () => {}, now = Date.now() } = {}) {
  const removed = { worktrees: 0, scratch: 0, clones: 0 }

  const days = keepDays()
  if (!days) return removed
  const scratchDays = scratchKeepDays()

  const keepMs = days * DAY_MS
  const scratchKeepMs = scratchDays * DAY_MS
  const cloneKeepMs = keepMs * CLONE_KEEP_MULTIPLIER

  let entries = []
  try {
    entries = fs.readdirSync(WORKSPACES_DIR)
  } catch {
    // No workspaces directory yet — nothing has ever been checked out here.
    return removed
  }

  const clones = []
  for (const name of entries) {
    const dir = path.join(WORKSPACES_DIR, name)
    try {
      // A run is in it right now. Whatever its clock says, it stays.
      if (inUse(dir)) continue

      switch (classify(name, dir)) {
        case "worktree":
          if (olderThan(dir, keepMs, now) && await removeWorktree(dir, name, keepMs, now)) removed.worktrees += 1
          break
        case "scratch":
          // Hosted-only (the server never makes one on a laptop), and every
          // turn's files are read back to the platform and re-seeded on the
          // next — so age is the whole question.
          if (olderThan(dir, scratchKeepMs, now)) {
            fs.rmSync(dir, { recursive: true, force: true })
            removed.scratch += 1
          }
          break
        case "clone":
          // After the working trees, so a repository whose last tree just
          // left still gets its own, longer clock.
          clones.push({ name, dir })
          break
      }
    } catch {
      // One directory that cannot be judged is not a reason to stop judging
      // the rest.
    }
  }

  for (const { name, dir } of clones) {
    try {
      if (!olderThan(dir, cloneKeepMs, now)) continue
      if (listWorktreeNames(name).length > 0) continue
      if (await removeClone(dir, name, cloneKeepMs, now)) removed.clones += 1
    } catch {
      // Same rule: skip it, next pass tries again.
    }
  }

  const parts = []
  if (removed.worktrees) parts.push(plural(removed.worktrees, "old session working tree"))
  if (removed.scratch) parts.push(plural(removed.scratch, "old scratch workspace"))
  if (removed.clones) parts.push(plural(removed.clones, "unused repository clone"))
  if (parts.length) {
    // One window on a laptop; two on a cloud machine, where naming either
    // would be wrong about the other.
    const window = scratchDays === days ? ` not used in ${days} days` : ""
    log(`· Tidied ${parts.join(", ")}${window} — nothing uncommitted or unpushed is ever removed.`)
  }

  return removed
}

// ---------------------------------------------------------------------------
// The companion's own logs and turn folders. On every machine, and only ever
// inside the companion's own directory.
// ---------------------------------------------------------------------------

// Keep the end of a log, starting on a whole line. In place: the writers
// open the file by name for each line, so nothing holds a handle we would
// leave pointing at a deleted file.
function trimLog(file, size, keepBytes) {
  const fd = fs.openSync(file, "r+")
  try {
    const buffer = Buffer.alloc(keepBytes)
    const read = fs.readSync(fd, buffer, 0, keepBytes, size - keepBytes)
    let tail = buffer.subarray(0, read)
    const newline = tail.indexOf(0x0a)
    if (newline !== -1 && newline < tail.length - 1) tail = tail.subarray(newline + 1)
    fs.ftruncateSync(fd, 0)
    fs.writeSync(fd, tail, 0, tail.length, 0)
  } finally {
    fs.closeSync(fd)
  }
}

// Nothing in it but the settings folder the companion wrote (or nothing at
// all). Anything else is a file a run left there, which cannot be proven
// unwanted.
function holdsOnlyTurnSettings(dir) {
  return fs.readdirSync(dir).every((entry) => entry === TURN_SETTINGS_DIR)
}

export function tidyCompanionFiles({ log = () => {}, now = Date.now() } = {}) {
  const removed = { logs: 0, trimmed: 0, turns: 0 }

  const days = keepDays()
  if (!days) return removed
  const keepMs = days * DAY_MS
  const maxBytes = isHosted() ? CLOUD_LOG_MAX_BYTES : LOG_MAX_BYTES

  for (const name of COMPANION_LOGS) {
    const file = path.join(HOME, name)
    try {
      const stat = fs.lstatSync(file)
      // A regular file only. A symlink named like a log points at something
      // that is not ours.
      if (!stat.isFile()) continue
      if (now - stat.mtimeMs > keepMs) {
        fs.unlinkSync(file)
        removed.logs += 1
      } else if (stat.size > maxBytes) {
        trimLog(file, stat.size, Math.floor(maxBytes / 4))
        removed.trimmed += 1
      }
    } catch {
      // Never written here, or left for the next pass.
    }
  }

  let turns = []
  try {
    turns = fs.readdirSync(BROWSER_TURNS_DIR)
  } catch {
    // No browser turn has ever run here.
  }
  for (const name of turns) {
    const dir = path.join(BROWSER_TURNS_DIR, name)
    try {
      const stat = fs.lstatSync(dir)
      if (!stat.isDirectory() || now - stat.mtimeMs <= keepMs) continue
      if (inUse(dir) || !holdsOnlyTurnSettings(dir)) continue
      fs.rmSync(dir, { recursive: true, force: true })
      removed.turns += 1
    } catch {
      // Could not be judged, so it stays.
    }
  }

  const parts = []
  if (removed.logs) parts.push(`removed ${plural(removed.logs, "old companion log")}`)
  if (removed.trimmed) parts.push(`shortened ${plural(removed.trimmed, "large companion log")}`)
  if (removed.turns) parts.push(`removed ${plural(removed.turns, "finished browser-turn folder")}`)
  if (parts.length) log(`· Tidied the companion's own files: ${parts.join(", ")}.`)

  return removed
}

// ---------------------------------------------------------------------------
// A cloud machine's temporary files.
// ---------------------------------------------------------------------------

// Remove the regular files and symlinks under `root` that nothing has
// touched for `olderThanMs`, and the directories that leaves empty.
//
// The rules that make this safe to point at /tmp:
//
//   * a symlink is removed, never followed; sockets, pipes and devices are
//     left alone — something may be listening on them;
//   * it never leaves the filesystem `root` is on;
//   * it never enters a protected directory, never removes a kept file, and
//     refuses outright when `root` itself is, or is inside, something
//     protected — so a temp directory or npm cache that has been pointed
//     into the home directory or the tools is simply not swept;
//   * "touched" is the newest of written, changed and read, so a file a
//     running process still reads keeps its place. Directories are judged
//     on written and changed only, because looking inside one is a read.
function sweepOld(root, { olderThanMs, now, protectedRoots, keep }) {
  const out = { files: 0, bytes: 0 }

  let top
  let device
  try {
    top = fs.realpathSync(root)
    device = fs.statSync(top).dev
  } catch {
    return out
  }
  if (top === path.parse(top).root) return out
  if (protectedRoots.some((dir) => within(top, dir))) return out

  let budget = SWEEP_BUDGET
  const visit = (dir, depth) => {
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (budget <= 0) return
      budget -= 1

      const full = path.join(dir, name)
      if (keep.has(full) || protectedRoots.some((p) => within(full, p))) continue

      let stat
      try {
        stat = fs.lstatSync(full)
      } catch {
        continue
      }

      if (stat.isDirectory()) {
        if (stat.dev !== device || depth >= SWEEP_MAX_DEPTH) continue
        visit(full, depth + 1)
        // Judged on how it looked before this pass emptied it. rmdir, not
        // rm: it only ever succeeds on a directory with nothing left in it.
        if (now - Math.max(stat.mtimeMs, stat.ctimeMs) > olderThanMs) {
          try { fs.rmdirSync(full) } catch { /* not empty, so it stays */ }
        }
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        if (now - Math.max(stat.mtimeMs, stat.ctimeMs, stat.atimeMs) <= olderThanMs) continue
        try {
          fs.unlinkSync(full)
          out.files += 1
          out.bytes += stat.size
        } catch {
          // In use or not ours to remove — the next pass looks again.
        }
      }
    }
  }
  visit(top, 0)
  return out
}

// A file's path with its directory resolved, to compare against paths the
// sweep builds from a resolved root.
function resolvedFile(file) {
  return path.join(real(path.dirname(file)), path.basename(file))
}

// Old files in /tmp, the npm cache, and crash dumps — on a machine Configure
// My AI runs, and nowhere else: on a laptop every one of these belongs to
// its owner, and this returns before looking at anything.
//
// The directories are parameters for the tests. What is protected is not:
// the home directory (the vendor's logins), the npm prefix (the installed
// tools), the companion's own directory, every working directory a run is
// in, and the two boot-stage files the companion keeps in /tmp.
export function tidyCloudCaches({
  log = () => {}, now = Date.now(),
  tmpDir = os.tmpdir(), npmCache = process.env.NPM_CONFIG_CACHE, crashDirs = CRASH_DIRS
} = {}) {
  const cleared = { files: 0, bytes: 0 }
  if (!isHosted() || !keepDays()) return cleared

  const protectedRoots = [os.homedir(), process.env.NPM_CONFIG_PREFIX, HOME]
    .filter(Boolean).map(real).concat(heldDirs())
  const keep = new Set([BOOT_STAGES_PATH, `${BOOT_STAGES_PATH}.reported`].map(resolvedFile))
  const add = (swept) => {
    cleared.files += swept.files
    cleared.bytes += swept.bytes
  }

  const tmpRoot = real(tmpDir)
  const old = { olderThanMs: CLOUD_TMP_DAYS * DAY_MS, now, protectedRoots, keep }
  add(sweepOld(tmpRoot, old))
  // The npm cache is under /tmp on these machines and was just swept with
  // it. Swept on its own only when it has been pointed somewhere else.
  if (npmCache && path.isAbsolute(npmCache) && !within(real(npmCache), tmpRoot)) add(sweepOld(npmCache, old))
  // A crash dump is of no use to anyone on a machine nobody can log into,
  // so its age is not asked.
  for (const dir of crashDirs) add(sweepOld(dir, { olderThanMs: 0, now, protectedRoots, keep }))

  if (cleared.files) {
    const megabytes = Math.max(1, Math.round(cleared.bytes / (1024 * 1024)))
    log(`· Cleared ${plural(cleared.files, "old temporary file")} (about ${megabytes} MB) from this cloud machine.`)
  }
  return cleared
}

// The whole pass, in the order that frees the most first. What the runner
// runs at startup and once a day, and what the disk guard runs when a cloud
// machine's disk passes 90%.
export async function tidyMachine({ log = () => {}, now = Date.now() } = {}) {
  const workspaces = await tidyWorkspaces({ log, now })
  const companion = tidyCompanionFiles({ log, now })
  const cloud = tidyCloudCaches({ log, now })
  return { workspaces, companion, cloud }
}
