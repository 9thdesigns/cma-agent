import fs from "node:fs"

import { HOME } from "./config.js"

// ---------------------------------------------------------------------------
// The disk guard, for a machine Configure My AI runs.
//
// A cloud machine's volume is a gigabyte or two and holds everything that
// makes it somebody's machine: the vendor's login, the CLI, the companion.
// When it fills, nothing says so — the next job dies halfway through a clone
// or an install with ENOSPC, in the vendor's words, and the one after it does
// the same. So the companion looks at the disk itself, at three marks:
//
//   80%   warn. A line here, and the number rides the heartbeat so the
//         machine's page can say "Disk 83% full".
//   90%   tidy now — the same pass the daily sweep runs (tidy.js), with the
//         same proofs. Nothing is deleted at 90% that would not have been
//         deleted tomorrow; it just is not left until tomorrow.
//   95%   refuse. A new job is turned away with one plain sentence instead
//         of being started and failing where nobody can read why.
//
// Looked at on the tidy schedule, on every heartbeat (one statfs call), and
// before each job starts. A disk that cannot be measured is never a reason
// to refuse work: unknown reads as fine.
//
// A laptop gets none of this. Its disk is its owner's, most of them run
// fuller than 95% for years, and a companion that stopped taking work over
// it would be the surprise.
// ---------------------------------------------------------------------------

export const DISK_WARN_PCT = 80
export const DISK_TIDY_PCT = 90
export const DISK_FULL_PCT = 95

// A tidy pass that freed too little is not run again for this long. Without
// it a machine sitting at 91% would walk every working tree before every job.
export const TIDY_AGAIN_AFTER_MS = 10 * 60 * 1000
// The warning is repeated this often while it stays true, and at once when
// the level changes.
const WARN_AGAIN_AFTER_MS = 60 * 60 * 1000

// How full a filesystem is, as `df` says it: blocks in use over the blocks
// this process could ever use (in use + available to us), rounded up. Not
// used/total — the root-reserved blocks would make a disk we cannot write to
// read as having room.
export function usedPercent(stats) {
  const blocks = Number(stats?.blocks)
  const free = Number(stats?.bfree)
  const available = Number(stats?.bavail)
  if (![blocks, free, available].every(Number.isFinite) || blocks <= 0) return null

  const used = blocks - free
  const reachable = used + available
  if (reachable <= 0) return null
  // Multiplied before dividing: 0.07 * 100 is 7.000000000000001, and rounding
  // that up would read a disk one percent fuller than it is.
  return Math.min(100, Math.max(0, Math.ceil((used * 100) / reachable)))
}

// The volume the companion's own directory is on (/data on a cloud machine),
// or null when it cannot be measured.
export function diskUsedPct(dir = HOME, statfs = fs.statfsSync) {
  try {
    return usedPercent(statfs(dir))
  } catch {
    return null
  }
}

export function diskLevel(pct) {
  if (!Number.isFinite(pct)) return "ok"
  if (pct >= DISK_FULL_PCT) return "full"
  if (pct >= DISK_TIDY_PCT) return "tidy"
  if (pct >= DISK_WARN_PCT) return "warn"
  return "ok"
}

// What a job is refused with. It lands in the chat that sent the job, so it
// says what happened and the one thing that fixes it. (Old files keep ageing
// out, so the next pass may free room by itself — hence "if it stays full".)
export function diskFullMessage(pct) {
  return `This computer's disk is almost full (${pct}% used), so it can't start new work. ` +
         "It cleaned up what it safely could. If it stays full, remove this computer on the Devices page and create a new one."
}

// `measure()` is the percentage (or null), `tidy()` the cleanup pass. Both
// are passed in so the tests can drive the three marks without a disk.
export function createDiskGuard({ measure = diskUsedPct, tidy = async () => {}, log = () => {}, now = Date.now } = {}) {
  let tidying = null
  let lastTidyAt = null
  let said = { level: "ok", at: 0 }

  const say = (pct) => {
    const level = diskLevel(pct)
    const at = now()
    if (level === "ok") {
      said = { level, at }
      return
    }
    if (level === said.level && at - said.at < WARN_AGAIN_AFTER_MS) return
    said = { level, at }
    log(level === "full"
      ? `! This machine's disk is ${pct}% full — new work is refused until there is room.`
      : `! This machine's disk is ${pct}% full. It cleans up at ${DISK_TIDY_PCT}% and refuses new work at ${DISK_FULL_PCT}%.`)
  }

  // One pass at a time: three jobs arriving together share it.
  const tidyNow = () => {
    if (!tidying) {
      tidying = Promise.resolve()
        .then(() => tidy())
        .catch(() => {})
        .finally(() => {
          lastTidyAt = now()
          tidying = null
        })
    }
    return tidying
  }

  return {
    // For the heartbeat: how full the disk is right now.
    usedPct() {
      const pct = measure()
      say(pct)
      return pct
    },

    // The scheduled pass: tidy, then look.
    async sweep() {
      await tidyNow()
      return this.usedPct()
    },

    // Before a job starts. Null when it may; otherwise the sentence it is
    // refused with. At 90% and over the tidy pass runs first — at most once
    // per TIDY_AGAIN_AFTER_MS — and the disk is measured again after it.
    async check() {
      let pct = measure()
      if (diskLevel(pct) === "tidy" || diskLevel(pct) === "full") {
        const due = lastTidyAt === null || now() - lastTidyAt >= TIDY_AGAIN_AFTER_MS
        if (tidying || due) {
          if (!tidying) log(`· This machine's disk is ${pct}% full — cleaning up now.`)
          await tidyNow()
          pct = measure()
        }
      }
      say(pct)
      return diskLevel(pct) === "full" ? diskFullMessage(pct) : null
    }
  }
}
