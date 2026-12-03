// What the janitor clears on a machine Configure My AI runs — and, more to
// the point, what it never does.
//
// A cloud machine's volume holds the three things that make it somebody's
// machine: the vendor's login (HOME), the installed CLI (the npm prefix) and
// the companion's own state. Losing any of them is a machine that has to be
// signed into or rebuilt by a person who cannot open a terminal on it. So
// the sweep of /tmp, the npm cache and the crash dumps is pinned here from
// the other side: every one of those is staged old, and has to still be
// there afterwards.
//
// The whole machine is a sandbox directory: nothing here looks at the real
// /tmp or the real home directory.
//
// Run with: node --test "agent/test/*.test.js"

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const MACHINE = fs.mkdtempSync(path.join(os.tmpdir(), "cma-cloud-tidy-"))
const DATA = path.join(MACHINE, "data")
const TMP = path.join(MACHINE, "tmp")
const CRASH = path.join(MACHINE, "var-crash")

// The environment boot.sh exports, pointed into the sandbox. Set before the
// imports: config.js and hosted_status.js read theirs once.
process.env.HOME = path.join(DATA, "home")
process.env.NPM_CONFIG_PREFIX = path.join(DATA, "npm")
process.env.NPM_CONFIG_CACHE = path.join(TMP, "npm-cache")
process.env.CMA_AGENT_HOME = path.join(DATA, "cma")
process.env.CMA_BOOT_STAGES_PATH = path.join(TMP, "cma-boot-stages")
process.env.CMA_HOSTED = "1"

const { WORKSPACES_DIR } = await import("../src/repos.js")
const { holdWorkdirs, tidyCloudCaches, tidyCompanionFiles, tidyWorkspaces } = await import("../src/tidy.js")

const DAY_MS = 24 * 60 * 60 * 1000
// A file's change time cannot be set, so the sweep is run three days from
// now instead: everything staged here is three days old to it, except what
// is stamped `fresh`.
const LATER = Date.now() + 3 * DAY_MS

function put(file, body = "x\n") {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  return file
}

function fresh(file) {
  const recent = new Date(LATER - 60 * 60 * 1000)
  fs.utimesSync(file, recent, recent)
  return file
}

test("a cloud machine's old temp files, npm cache and crash dumps go; its logins, tools, state and running job stay", async () => {
  // To clear.
  const oldTemp = put(path.join(TMP, "claude-1000", "scratch.json"))
  const oldCache = put(path.join(TMP, "npm-cache", "_cacache", "content-v2", "ab", "cdef"), "a tarball\n")
  const dump = fresh(put(path.join(CRASH, "core.4242"), "ELF\n"))

  // In /tmp, and kept.
  const recentTemp = fresh(put(path.join(TMP, "claude-1000", "in-use.json")))
  const stages = put(path.join(TMP, "cma-boot-stages"), "boot_script_began 2026-11-14T00:00:00.000Z\n")
  const reported = put(path.join(TMP, "cma-boot-stages.reported"), "")
  const jobDir = path.join(TMP, "job-workdir")
  const jobFile = put(path.join(jobDir, "notes.md"), "a run is writing this\n")

  // The volume: none of it is the janitor's.
  const login = put(path.join(DATA, "home", ".claude", ".credentials.json"), "{}\n")
  const tool = put(path.join(DATA, "npm", "lib", "node_modules", "@anthropic-ai", "claude-code", "cli.js"))
  const state = [
    put(path.join(DATA, "cma", "config.json"), "{}\n"),
    put(path.join(DATA, "cma", "hosted-auth.json"), "{}\n"),
    put(path.join(DATA, "cma", "boot.sh"), "#!/bin/bash\n")
  ]
  const scratch = path.join(WORKSPACES_DIR, "scratch__running")
  const scratchFile = put(path.join(scratch, "index.html"), "<h1>hi</h1>\n")

  const lines = []
  const release = holdWorkdirs([jobDir, scratch])
  let cleared
  try {
    cleared = tidyCloudCaches({ now: LATER, tmpDir: TMP, crashDirs: [CRASH], log: (line) => lines.push(line) })
    tidyCompanionFiles({ now: LATER })
    assert.equal((await tidyWorkspaces({ now: LATER + 30 * DAY_MS })).scratch, 0)
  } finally {
    release()
  }

  assert.equal(cleared.files, 3)
  for (const gone of [oldTemp, oldCache, dump]) assert.ok(!fs.existsSync(gone), `${gone} should have been cleared`)
  assert.ok(!fs.existsSync(path.join(TMP, "npm-cache", "_cacache")), "directories the sweep emptied go with their files")
  assert.match(lines[0], /Cleared 3 old temporary files/)

  assert.ok(fs.existsSync(recentTemp), "a temp file touched in the last day may be in use")
  assert.ok(fs.existsSync(stages) && fs.existsSync(reported), "the boot-stage files are the companion's own")
  assert.ok(fs.existsSync(jobFile), "a running job's directory is never entered")
  assert.ok(fs.existsSync(scratchFile), "a running job's workspace outlives any clock")
  assert.ok(fs.existsSync(login), "the vendor's login")
  assert.ok(fs.existsSync(tool), "the installed CLI")
  for (const file of state) assert.ok(fs.existsSync(file), `${path.basename(file)} is the companion's state`)
})

test("a temp directory or npm cache pointed into the logins or the tools is not swept at all", () => {
  const login = put(path.join(DATA, "home", ".codex", "auth.json"), "{}\n")
  const homeCache = put(path.join(DATA, "home", ".npm", "_cacache", "index-v5", "aa"), "cache\n")
  const toolCache = put(path.join(DATA, "npm", "_cacache", "index-v5", "bb"), "cache\n")
  const tool = put(path.join(DATA, "npm", "bin", "cma-agent"), "#!/usr/bin/env node\n")
  const token = put(path.join(DATA, "cma", "hosted-auth.json"), "{}\n")

  const cleared = tidyCloudCaches({
    now: LATER,
    tmpDir: path.join(DATA, "home"),
    npmCache: path.join(DATA, "npm", "_cacache"),
    crashDirs: [path.join(DATA, "home", ".npm"), path.join(DATA, "cma")]
  })

  assert.deepEqual(cleared, { files: 0, bytes: 0 })
  for (const file of [login, homeCache, toolCache, tool, token]) assert.ok(fs.existsSync(file))
})
