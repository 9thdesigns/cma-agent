// Each plan's own figures on the companion's heartbeat (keeper.js
// planStates, MT4 PR 27): read from state.txt, numbers and the open orders
// as the guard needs them, nothing about the account's login.
//
// Run with: node --test test/mt_plan_states.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { startBridgeKeeper, planStates, MAX_PLAN_STATES } = await import("../src/mt/keeper.js")
const { parseState } = await import("../src/mt/bridge.js")

const T0 = 1_796_500_000_000
const LIMITS = { max_lots_per_order: 0.5, max_open_positions: 2, max_orders_per_day: 3, max_daily_loss_pct: 3, max_slippage_points: 10 }
const plan = (magic, name) => ({
  magic, name, expert: `${name}_EA`, symbols: ["EURUSD"], period: "M15", inputs: {}, limits: LIMITS,
  account_limits: { max_lots_open_total: 1, max_daily_loss_pct_total: 5 },
  source: `#property strict\n#include <cma_guard.mqh>\nint OnInit() { CmaInit(${magic}); return(INIT_SUCCEEDED); }\nvoid OnTick() { CmaHeartbeat(); }\n`
})

test("two plans on one terminal each go out on the heartbeat with their own figures", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-states-"))
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => T0 }
  await MT_COMMANDS["mt.install"]({}, overrides)
  await MT_COMMANDS["mt.deploy"](plan(70500, "ICT"), overrides)
  await MT_COMMANDS["mt.deploy"](plan(940001, "Breakout"), overrides)

  const keeper = startBridgeKeeper({ overrides, everyMs: 3_600_000, awake: null })
  await keeper.tick()
  const report = keeper.report()
  keeper.stop()

  assert.deepEqual(report.plan_states.map((row) => row.magic).sort(), [70500, 940001])
  const ict = report.plan_states.find((row) => row.magic === 70500)
  assert.deepEqual([ict.open_positions, ict.closed_pnl_today, ict.floating_pnl, ict.orders], [0, 0, 0, []])
  assert.match(ict.last_action, /Mock: running/)
  assert.equal(report.account_state.currency, "USD")
  assert.equal(JSON.stringify(report).includes("login"), false, "no login goes out")
})

test("open orders are carried as the guard reads them, and the list is bounded", () => {
  const text = [
    "schema=cma.state/1", "[account]", "heartbeat_epoch=1", "server_time=1", "connected=1", "account_mode=demo",
    "currency=USD", "balance=2000", "[plan:70500]", "heartbeat_epoch=1", "open_positions=1", "floating_pnl=-3.5",
    "closed_pnl_today=12", "orders_today=2", "last_action=Sent: buy 0.10 EURUSD #55",
    "position=55|EURUSD|buy|0.10|1.085|1.082|1.091|-3.5"
  ].join("\r\n")
  const state = parseState(text)
  assert.ok(state, "a state file")
  const [row] = planStates(state).plan_states
  assert.deepEqual(row.orders, [{ ticket: 55, symbol: "EURUSD", type: "buy", lots: 0.1, sl: 1.082 }])
  assert.deepEqual([row.floating_pnl, row.closed_pnl_today, row.orders_today], [-3.5, 12, 2])

  const many = { account: {}, plans: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [String(i + 1), { magic: i + 1 }])) }
  assert.equal(planStates(many).plan_states.length, MAX_PLAN_STATES)
  assert.deepEqual(planStates(null), { plan_states: [] })
})
