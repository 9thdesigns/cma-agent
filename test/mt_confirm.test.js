// Asking before an order, the companion's part (confirm.js): the EA's
// proposal file goes out on the heartbeat, the owner's answer comes back as
// mt.answer and is written for the EA, and what came of it goes out again.
// The mock applies answers the way cma_guard.mqh does, price check included.
//
// Nothing here starts Wine or MetaTrader, and no order exists anywhere.
//
// Run with: node --test test/mt_confirm.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { bridgeState, startBridgeKeeper } = await import("../src/mt/keeper.js")
const confirm = await import("../src/mt/confirm.js")
const { mockCompileErrors } = await import("../src/mt/drivers/mock.js")
const { MQL4_SOURCE_DIR } = await import("../src/mt/includes.js")
const { COMMANDS } = await import("../src/repos.js")
const { needsDisk } = await import("../src/runner.js")

const T0 = 1_796_500_000_000
const S0 = T0 / 1000
const LIMITS = { max_lots_per_order: 0.5, max_open_positions: 2, max_orders_per_day: 3, max_daily_loss_pct: 3, max_slippage_points: 10 }
const DEPLOY = {
  magic: 70500, name: "ICT OTE", expert: "ICT_OTE_EA", symbols: ["EURUSD"], period: "M15",
  source: "#property strict\n#include <cma_guard.mqh>\nint OnInit() { CmaInit(70500); return(INIT_SUCCEEDED); }\nvoid OnTick() { CmaHeartbeat(); }\n",
  inputs: {}, limits: LIMITS, account_limits: { max_lots_open_total: 1, max_daily_loss_pct_total: 5 }
}

// The file CmaPropose writes, field for field.
function proposal(seq, changes = {}) {
  return {
    schema: "cma.proposal/1", id: `70500_${S0}_${seq}`, magic: 70500, symbol: "EURUSD", side: "buy", type: "buy",
    lots: 0.2, digits: 5, entry: 1.08503, sl: 1.08201, tp: 1.09102, rules: "entry-1", comment: "", bid: 1.08493,
    ask: 1.08503, expiration: 0, server_time: S0, created_epoch: S0, deadline_epoch: S0 + 600, default: "skip",
    max_slippage_points: 10, ...changes
  }
}

async function terminal(name, prices = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `cma-mt-${name}-`))
  const state = { clock: T0, prices }
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => state.clock, mockPrices: () => state.prices }
  await MT_COMMANDS["mt.install"]({}, overrides)
  await MT_COMMANDS["mt.deploy"](DEPLOY, overrides)
  const dir = path.join(root, "mock", "trade")
  const ask = (data) => {
    const file = path.join(dir, "MQL4/Files/cma/proposals", `${data.id}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(data)}\r\n`)
  }
  return { state, overrides, dir, ask }
}

test("a proposal goes out on the heartbeat, a yes comes back, and the result goes out once placed", async () => {
  const { state, overrides, dir, ask } = await terminal("yes")
  ask(proposal(1))

  const keeper = startBridgeKeeper({ overrides, everyMs: 3_600_000, awake: null })
  await keeper.tick()
  const report = keeper.report()
  keeper.stop()
  assert.deepEqual(report.proposals.map((row) => row.id), [`70500_${S0}_1`])
  assert.deepEqual(report.confirm_results, [])

  const written = await MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_1`, decision: "approve", size_factor: 0.5 }, overrides)
  assert.deepEqual([written.ok, written.waiting, written.mock], [true, true, true])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, written.path), "latin1")),
    { schema: "cma.answer/1", id: `70500_${S0}_1`, decision: "approve", written_epoch: S0, size_factor: 0.5 })

  state.clock += 30_000
  const tick = await bridgeState(overrides)
  assert.deepEqual(tick.proposals, [], "the proposal is gone once answered")
  const [result] = tick.confirm_results
  assert.deepEqual([result.id, result.decision, result.placed, result.lots, result.reason], [`70500_${S0}_1`, "approve", true, 0.1, ""])
  assert.equal(fs.existsSync(path.join(dir, written.path)), false, "the answer file is used up")

  // Results stay for a day, so a lost heartbeat loses nothing.
  state.clock += 60_000
  assert.equal((await bridgeState(overrides)).confirm_results.length, 1)
})

test("a yes after the price ran away is not placed, and says why; skip and no answer place nothing", async () => {
  const { state, overrides, ask } = await terminal("stale", { EURUSD: { bid: 1.08533, ask: 1.08543 } })
  ask(proposal(1))
  ask(proposal(2, { type: "buy_limit", entry: 1.08400, sl: 1.08100 }))
  ask(proposal(3))
  ask(proposal(4, { deadline_epoch: S0 + 10 }))

  await MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_1`, decision: "approve" }, overrides)
  await MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_2`, decision: "approve", lots: 0.05 }, overrides)
  await MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_3`, decision: "skip", lots: 0.3 }, overrides)
  state.clock += 20_000
  const results = Object.fromEntries((await bridgeState(overrides)).confirm_results.map((row) => [row.id.split("_").pop(), row]))

  assert.equal(results[1].placed, false)
  assert.match(results[1].reason, /moved 40 points since the question, more than the plan's 10/)
  assert.deepEqual([results[2].placed, results[2].lots], [true, 0.05], "a waiting limit order below the market still stands")
  assert.deepEqual([results[3].decision, results[3].placed, results[3].lots], ["skip", false, 0])
  assert.deepEqual([results[4].decision, results[4].placed, results[4].reason], ["timeout", false, "no answer in time"])
})

test("mt.answer refuses what is not an answer, and is a command that never needs disk", async () => {
  const { overrides } = await terminal("refuse")
  await assert.rejects(MT_COMMANDS["mt.answer"]({ id: "../limits", decision: "approve" }, overrides), /not the id/)
  await assert.rejects(MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_9`, decision: "maybe" }, overrides), /approve or skip/)
  await assert.rejects(MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_9`, decision: "approve", lots: 500 }, overrides), /lots/)
  const late = await MT_COMMANDS["mt.answer"]({ id: `70500_${S0}_9`, decision: "skip" }, overrides)
  assert.equal(late.waiting, false, "an answer for an order nobody is asking about any more is written, and said to be late")

  assert.equal(typeof COMMANDS["mt.answer"], "function")
  assert.equal(needsDisk("mt.answer"), false)
  for (const name of ["cma_guard.mqh", "CmaBridge.mq4", "ICT_OTE_EA.mq4"]) {
    assert.deepEqual(mockCompileErrors(fs.readFileSync(path.join(MQL4_SOURCE_DIR, name), "utf8")), [], name)
  }
  assert.equal(confirm.staleReason(proposal(1, { type: "sell", sl: 1.08493 }), { bid: 1.08493, ask: 1.08503, maxSlippagePoints: 10, point: 0.00001 }),
    "the price is already at the stop loss")
})
