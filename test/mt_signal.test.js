// A TradingView alert for a plan's EA (MT4 PR 30): mt.signal writes the
// newest alert for one plan and pair, the file CmaSignal in cma_guard.mqh
// reads. It refuses anything that is not a plain alert.
//
// Run with: node --test test/mt_signal.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { mockCompileErrors } = await import("../src/mt/drivers/mock.js")
const { MQL4_SOURCE_DIR } = await import("../src/mt/includes.js")
const { COMMANDS } = await import("../src/repos.js")
const { needsDisk } = await import("../src/runner.js")

const T0 = 1_796_500_000_000

test("an alert is written for the EA, a newer one replaces it, and nothing else is accepted", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-signal-"))
  const state = { clock: T0 }
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => state.clock }
  await MT_COMMANDS["mt.install"]({}, overrides)

  const written = await MT_COMMANDS["mt.signal"]({ magic: 940001, symbol: "EURUSDm", side: "buy", id: "a1b2c3" }, overrides)
  assert.deepEqual([written.ok, written.mock, written.path], [true, true, "MQL4/Files/cma/signals/940001_EURUSDm.txt"])
  const file = path.join(root, "mock", "trade", written.path)
  assert.equal(fs.readFileSync(file, "latin1"), `${T0 / 1000}|buy|a1b2c3\r\n`)

  state.clock += 60_000
  await MT_COMMANDS["mt.signal"]({ magic: 940001, symbol: "EURUSDm", side: "sell", id: "d4e5f6" }, overrides)
  assert.equal(fs.readFileSync(file, "latin1"), `${T0 / 1000 + 60}|sell|d4e5f6\r\n`)

  await assert.rejects(MT_COMMANDS["mt.signal"]({ magic: 940001, symbol: "../limits", side: "buy" }, overrides), /symbol/)
  await assert.rejects(MT_COMMANDS["mt.signal"]({ magic: 940001, symbol: "EURUSD", side: "close" }, overrides), /buy or sell/)
  await assert.rejects(MT_COMMANDS["mt.signal"]({ magic: 0, symbol: "EURUSD", side: "buy" }, overrides), /magic/)
  await assert.rejects(MT_COMMANDS["mt.signal"]({ magic: 1, symbol: "EURUSD", side: "buy", id: "x y" }, overrides), /alert id/)

  assert.equal(typeof COMMANDS["mt.signal"], "function")
  assert.equal(needsDisk("mt.signal"), false, "an alert never waits on disk space")
  const guard = fs.readFileSync(path.join(MQL4_SOURCE_DIR, "cma_guard.mqh"), "utf8")
  assert.match(guard, /bool CmaSignal\(const int dir, const int maxAgeSeconds\)/)
  assert.deepEqual(mockCompileErrors(guard), [])
})
