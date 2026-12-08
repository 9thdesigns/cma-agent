// An order a plan is asking about reaches the server early (keeper.js): the
// keeper looks at the proposals folder between its minute ticks and asks
// for a heartbeat when a proposal turns up that it has not asked for yet.
// Once per proposal, and never two early heartbeats within the gap.
//
// Nothing here starts Wine or MetaTrader, and no order exists anywhere.
//
// Run with: node --test test/mt_early_beat.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { startBridgeKeeper, EARLY_BEAT_GAP_MS } = await import("../src/mt/keeper.js")

const T0 = 1_796_500_000_000
const S0 = T0 / 1000
const DEPLOY = {
  magic: 70500, name: "ICT OTE", expert: "ICT_OTE_EA", symbols: ["EURUSD"], period: "M15",
  source: "#property strict\n#include <cma_guard.mqh>\nint OnInit() { CmaInit(70500); return(INIT_SUCCEEDED); }\nvoid OnTick() { CmaHeartbeat(); }\n",
  inputs: {},
  limits: { max_lots_per_order: 0.5, max_open_positions: 2, max_orders_per_day: 3, max_daily_loss_pct: 3, max_slippage_points: 10 },
  account_limits: { max_lots_open_total: 1, max_daily_loss_pct_total: 5 }
}

// The file CmaPropose writes.
function proposal(seq) {
  return {
    schema: "cma.proposal/1", id: `70500_${S0}_${seq}`, magic: 70500, symbol: "EURUSD", side: "buy", type: "buy",
    lots: 0.2, digits: 5, entry: 1.08503, sl: 1.08201, tp: 1.09102, rules: "entry-1", comment: "", bid: 1.08493,
    ask: 1.08503, expiration: 0, server_time: S0, created_epoch: S0, deadline_epoch: S0 + 600, default: "skip",
    max_slippage_points: 10
  }
}

// A mock terminal with one plan deployed, and a keeper whose timers never
// fire by themselves: the test calls tick() and watch().
async function terminal(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `cma-mt-${name}-`))
  const state = { clock: T0 }
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => state.clock }
  await MT_COMMANDS["mt.install"]({}, overrides)
  await MT_COMMANDS["mt.deploy"](DEPLOY, overrides)
  const ask = (data) => {
    const file = path.join(root, "mock", "trade", "MQL4/Files/cma/proposals", `${data.id}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(data)}\r\n`)
  }
  const beats = []
  const keeper = startBridgeKeeper({
    overrides, everyMs: 3_600_000, watchMs: 0, awake: null,
    onProposal: () => beats.push(keeper.report().proposals.map((row) => row.id))
  })
  await keeper.tick()
  // onProposal runs on the next turn of the loop.
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  return { state, ask, beats, keeper, settle }
}

test("a new proposal asks for a heartbeat at once, and the same one never asks again", async () => {
  const { state, ask, beats, keeper, settle } = await terminal("early")
  assert.equal(await keeper.watch(), false, "nothing waiting, nothing asked")

  ask(proposal(1))
  assert.equal(await keeper.watch(), true)
  await settle()
  assert.deepEqual(beats, [[`70500_${S0}_1`]], "the early heartbeat carries the proposal")

  // Still waiting for its answer: looked at again and again, on the minute
  // tick too, and no second heartbeat is asked for.
  state.clock += EARLY_BEAT_GAP_MS * 3
  assert.equal(await keeper.watch(), false)
  await keeper.tick()
  state.clock += EARLY_BEAT_GAP_MS * 3
  assert.equal(await keeper.watch(), false)
  await settle()
  assert.equal(beats.length, 1)
  keeper.stop()
})

test("proposals arriving close together cannot ask for heartbeats faster than the gap", async () => {
  const { state, ask, beats, keeper, settle } = await terminal("gap")
  ask(proposal(1))
  assert.equal(await keeper.watch(), true)

  state.clock += 1_000
  ask(proposal(2))
  assert.equal(await keeper.watch(), false, "inside the gap: not yet")
  await settle()
  assert.equal(beats.length, 1)

  state.clock += EARLY_BEAT_GAP_MS
  assert.equal(await keeper.watch(), true, "after the gap the second one is asked for")
  await settle()
  assert.deepEqual(beats[1], [`70500_${S0}_1`, `70500_${S0}_2`])
  assert.equal(await keeper.watch(), false)
  keeper.stop()
})

test("a keeper with no hook reports proposals as before and asks for nothing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-nohook-"))
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => T0 }
  await MT_COMMANDS["mt.install"]({}, overrides)
  await MT_COMMANDS["mt.deploy"](DEPLOY, overrides)
  const keeper = startBridgeKeeper({ overrides, everyMs: 3_600_000, awake: null })
  await keeper.tick()
  assert.equal(await keeper.watch(), false)
  assert.deepEqual(keeper.report().proposals, [])
  keeper.stop()
})
