// The news calendar for a plan's EA (MT4 PR 30a): mt.news writes this
// week's high-impact news times, in server time, for one plan; the
// generated EA reads the file once a bar (ReadNewsFile). It refuses
// anything that is not a plain list of times.
//
// Run with: node --test test/mt_news.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { COMMANDS } = await import("../src/repos.js")
const { needsDisk } = await import("../src/runner.js")

test("news times are written for the EA, a newer list replaces the old one, and nothing else is accepted", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-news-"))
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => 1_796_500_000_000 }
  await MT_COMMANDS["mt.install"]({}, overrides)

  const written = await MT_COMMANDS["mt.news"]({ magic: 940001, times: ["2026.12.03 15:45", "2026.12.04 15:30"] }, overrides)
  assert.deepEqual([written.ok, written.mock, written.count, written.path], [true, true, 2, "MQL4/Files/cma/news/940001.txt"])
  const file = path.join(root, "mock", "trade", written.path)
  assert.equal(fs.readFileSync(file, "latin1"), "2026.12.03 15:45, 2026.12.04 15:30\r\n")

  await MT_COMMANDS["mt.news"]({ magic: 940001, times: [] }, overrides)
  assert.equal(fs.readFileSync(file, "latin1"), "\r\n", "an empty week clears the old times")

  await assert.rejects(MT_COMMANDS["mt.news"]({ magic: 940001, times: ["Friday 3pm"] }, overrides), /2026\.12\.04 15:30/)
  await assert.rejects(MT_COMMANDS["mt.news"]({ magic: 940001, times: "2026.12.04 15:30" }, overrides), /list/)
  await assert.rejects(MT_COMMANDS["mt.news"]({ magic: 0, times: [] }, overrides), /magic/)
  const many = Array.from({ length: 201 }, () => "2026.12.04 15:30")
  await assert.rejects(MT_COMMANDS["mt.news"]({ magic: 940001, times: many }, overrides), /At most 200/)

  assert.equal(typeof COMMANDS["mt.news"], "function")
  assert.equal(needsDisk("mt.news"), false, "news times never wait on disk space")
})
