// The disk guard on a machine Configure My AI runs: warn at 80%, tidy at
// 90%, refuse at 95% — and never refuse over a disk it could not measure.
//
// Driven with a fake statfs, so the three marks are exercised without a disk
// that is actually filling.
//
// Run with: node --test "agent/test/*.test.js"

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

// config.js reads CMA_AGENT_HOME when it is imported, so the sandbox exists
// first: nothing here may look at a real companion directory.
process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-disk-home-"))

const {
  createDiskGuard, diskLevel, diskUsedPct, TIDY_AGAIN_AFTER_MS, usedPercent
} = await import("../src/disk.js")
const { handleJob, needsDisk } = await import("../src/runner.js")

// A filesystem that is `pct` percent full, in statfs's own terms.
const statfsAt = (pct) => () => ({ blocks: 1000, bfree: 1000 - pct * 10, bavail: 1000 - pct * 10 })

// A guard over a disk whose fullness the test sets, recording every tidy.
function guardAt(pct, { frees = 0 } = {}) {
  const state = { pct, tidied: 0, lines: [], now: 1_000_000 }
  const guard = createDiskGuard({
    measure: () => diskUsedPct("/data", statfsAt(state.pct)),
    tidy: async () => {
      state.tidied += 1
      state.pct -= frees
    },
    log: (line) => state.lines.push(line),
    now: () => state.now
  })
  return { guard, state }
}

test("the disk reads the way df says it, and unreadable reads as unknown", () => {
  assert.equal(diskUsedPct("/data", statfsAt(83)), 83)
  // Blocks only root may use are not room: 900 used, 50 reachable.
  assert.equal(usedPercent({ blocks: 1000, bfree: 100, bavail: 50 }), 95)
  assert.equal(diskUsedPct("/data", () => { throw new Error("ENOENT") }), null)
  assert.equal(usedPercent({ blocks: 0, bfree: 0, bavail: 0 }), null)

  assert.deepEqual([79, 80, 89, 90, 94, 95, null].map(diskLevel), ["ok", "warn", "warn", "tidy", "tidy", "full", "ok"])
})

test("under 80% nothing is said or done", async () => {
  const { guard, state } = guardAt(79)

  assert.equal(guard.usedPct(), 79)
  assert.equal(await guard.check(), null)
  assert.equal(state.tidied, 0)
  assert.deepEqual(state.lines, [])
})

test("at 80% it warns once, reports the number, and still takes work", async () => {
  const { guard, state } = guardAt(83)

  // What the heartbeat sends.
  assert.equal(guard.usedPct(), 83)
  assert.equal(guard.usedPct(), 83)
  assert.equal(await guard.check(), null)

  assert.equal(state.lines.length, 1, "a heartbeat every 30 seconds must not repeat it")
  assert.match(state.lines[0], /disk is 83% full/)
  assert.equal(state.tidied, 0, "a warning is not a reason to tidy")
})

test("at 90% it tidies before the job, at most once per window, and the job starts", async () => {
  const { guard, state } = guardAt(92)

  assert.equal(await guard.check(), null)
  assert.equal(state.tidied, 1)

  // Still over 90%: the pass freed nothing, and running it again before
  // every job would only slow them all down.
  assert.equal(await guard.check(), null)
  assert.equal(state.tidied, 1)

  state.now += TIDY_AGAIN_AFTER_MS
  assert.equal(await guard.check(), null)
  assert.equal(state.tidied, 2)
})

test("at 95% a job is refused in plain words — after the tidy, and only if it did not help", async () => {
  const stuck = guardAt(97)
  const refusal = await stuck.guard.check()
  assert.equal(stuck.state.tidied, 1, "it tidies before it refuses")
  assert.match(refusal, /^This computer's disk is almost full \(97% used\), so it can't start new work\./)
  assert.doesNotMatch(refusal, /ENOSPC|Fly/)
  // Refused again at once, without walking the disk again.
  assert.match(await stuck.guard.check(), /almost full/)
  assert.equal(stuck.state.tidied, 1)

  // The same disk, where the tidy pass finds room: the job starts.
  const helped = guardAt(97, { frees: 30 })
  assert.equal(await helped.guard.check(), null)
  assert.equal(helped.state.tidied, 1)
})

test("only work that writes is asked about the disk — never a sign-in, never a look at a repository", () => {
  assert.equal(needsDisk("completion"), true)
  assert.equal(needsDisk("repo.ensure"), true)
  assert.equal(needsDisk("workspace.ensure"), true)

  // A machine that can do nothing else must still be signed into, and a
  // full disk is no reason to refuse someone their own branches.
  for (const kind of ["login.start", "login.code", "login.cancel", "repos.list", "git.summary", "git.log", "git.diff"]) {
    assert.equal(needsDisk(kind), false, kind)
  }
})

test("a job claimed on a full disk is answered with that sentence and never started", async () => {
  const posts = []
  const server = http.createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      posts.push({ url: request.url, body: JSON.parse(body || "{}") })
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  process.env.CMA_SERVER_URL = `http://127.0.0.1:${server.address().port}`
  process.env.CMA_DEVICE_TOKEN = "test-token"

  try {
    const lines = []
    await handleJob(
      { id: "job-full", kind: "completion", runtime: "claude_code", messages: [{ role: "user", content: "hi" }] },
      (line) => lines.push(line),
      { diskGuard: guardAt(97).guard }
    )

    assert.equal(posts.length, 1)
    assert.equal(posts[0].url, "/api/agent/v1/jobs/job-full/result")
    assert.match(posts[0].body.error, /^This computer's disk is almost full \(97% used\)/)
    assert.ok(!lines.some((line) => line.startsWith("→")), "the run was never started")
  } finally {
    delete process.env.CMA_SERVER_URL
    delete process.env.CMA_DEVICE_TOKEN
    await new Promise((resolve) => server.close(resolve))
  }
})

test("three jobs arriving at a full disk share one tidy pass", async () => {
  const { guard, state } = guardAt(96)

  const answers = await Promise.all([guard.check(), guard.check(), guard.check()])
  assert.equal(state.tidied, 1)
  assert.ok(answers.every((answer) => /almost full/.test(answer)))
})

test("a disk that cannot be measured never refuses work", async () => {
  let tidied = 0
  const guard = createDiskGuard({ measure: () => null, tidy: async () => { tidied += 1 } })

  assert.equal(guard.usedPct(), null)
  assert.equal(await guard.check(), null)
  assert.equal(tidied, 0)
})
