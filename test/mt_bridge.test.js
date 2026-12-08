// The bridge between the companion and the terminal: the limits file and
// its expiry, the charts a plan is deployed on, the state file the bridge
// EA reports, and deploy -> status -> stop on the mock terminal.
//
// cma_guard.mqh is what refuses an order inside MetaTrader, and it cannot
// run here. Its decision table is kept in step in bridge.js
// (orderDecision), and that is what the fail-closed tests drive.
//
// Nothing here starts Wine or MetaTrader, and no order exists anywhere.
//
// Run with: node --test test/mt_bridge.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// config.js reads CMA_AGENT_HOME when it is imported, so the sandbox exists
// first: nothing here may look at a real companion directory.
process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const bridge = await import("../src/mt/bridge.js")
const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { bridgeState } = await import("../src/mt/keeper.js")
const { getDriver } = await import("../src/mt/driver.js")
const { mockCompileErrors } = await import("../src/mt/drivers/mock.js")
const { MQL4_SOURCE_DIR } = await import("../src/mt/includes.js")
const { COMMANDS } = await import("../src/repos.js")
const { needsDisk } = await import("../src/runner.js")

const sandbox = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `cma-mt-${name}-`))
const T0 = 1_796_500_000_000 // a fixed clock, in ms
const S0 = T0 / 1000

const ACCOUNT = { max_lots_open_total: 1, max_daily_loss_pct_total: 5 }
const LIMITS = { max_lots_per_order: 0.1, max_open_positions: 2, max_orders_per_day: 3, max_daily_loss_pct: 3, max_slippage_points: 10 }
const EA = [
  "#property strict",
  "#include <cma_guard.mqh>",
  "extern int MagicNumber = 70500;",
  "int OnInit() { CmaInit(MagicNumber); return(INIT_SUCCEEDED); }",
  "void OnTick() { CmaHeartbeat(); if(CmaHalted()) return; }",
  ""
].join("\n")
const DEPLOY = {
  magic: 70500, name: "ICT OTE", expert: "ICT_OTE_EA", source: EA, symbols: ["EURUSD", "GBPUSD"], period: "M15",
  inputs: { RewardRisk: 3, FixedLots: 0.1, RequireFVG: false }, limits: LIMITS, account_limits: ACCOUNT
}

function record(plans) {
  return {
    account: bridge.accountLimits(ACCOUNT),
    plans: Object.fromEntries(plans.map((plan) => [plan.magic, { ...bridge.deployPlan(plan), stopped: Boolean(plan.stopped) }]))
  }
}

test("limits.txt has the account ceilings and one section per plan, careful defaults, and an expiry three minutes on", () => {
  const text = bridge.limitsText(record([DEPLOY]), { now: T0 })
  assert.equal(text, [
    "schema=cma.limits/1",
    `written_epoch=${S0}`,
    "[account]",
    "kill=0",
    "max_lots_open_total=1",
    "max_daily_loss_pct_total=5",
    "[plan:70500]",
    "kill=0",
    `expires_epoch=${S0 + 180}`,
    "max_lots_per_order=0.1",
    "max_open_positions=2",
    "max_orders_per_day=3",
    "max_daily_loss_pct=3",
    "require_stop_loss=1",
    "symbols=EURUSD,GBPUSD",
    "allow_short=1",
    // Not sent by the server here: a new plan asks first, for ten minutes,
    // and no answer means no order.
    "confirm=1",
    "confirm_timeout_s=600",
    "confirm_default=skip",
    "max_slippage_points=10",
    ""
  ].join("\r\n"))

  // A second plan gets its own section; a stopped one keeps its section, killed.
  const two = bridge.parseLimits(bridge.limitsText(record([DEPLOY, { ...DEPLOY, magic: 70600, expert: "Other", stopped: true, limits: { ...LIMITS, confirm: false } }]), { now: T0 }))
  assert.deepEqual(Object.keys(two.plans), ["70500", "70600"])
  assert.equal(two.plans["70600"].kill, 1)
  assert.equal(two.plans["70600"].confirm, 0)

  // No limits, no deploy: a ceiling nobody sent is not replaced by a guess.
  assert.throws(() => bridge.planLimits({ ...LIMITS, max_lots_per_order: undefined }, { symbols: ["EURUSD"] }), /max_lots_per_order is needed/)
  assert.throws(() => bridge.planLimits({ ...LIMITS, max_orders_per_day: 0 }, { symbols: ["EURUSD"] }), /max_orders_per_day/)
  assert.throws(() => bridge.accountLimits({}), /max_lots_open_total/)
  assert.throws(() => bridge.planLimits({ ...LIMITS, symbols: ["EURUSD\r\n[account]"] }), /symbol/)
})

test("the minute tick rewrites limits.txt with a new expiry, and only when something is deployed", () => {
  const dir = sandbox("refresh")
  assert.equal(bridge.refreshLimits(dir, { now: T0 }), null)
  assert.equal(fs.existsSync(path.join(dir, "MQL4/Files/cma/limits.txt")), false)

  bridge.deployFiles(dir, DEPLOY, { now: T0 })
  const first = bridge.parseLimits(fs.readFileSync(path.join(dir, "MQL4/Files/cma/limits.txt"), "utf8"))
  assert.equal(first.plans["70500"].expires_epoch, S0 + 180)

  const later = T0 + 60_000
  assert.deepEqual(bridge.refreshLimits(dir, { now: later }), {
    path: "MQL4/Files/cma/limits.txt", written_epoch: S0 + 60, expires_epoch: S0 + 240, plans: [70500]
  })
  const second = bridge.parseLimits(fs.readFileSync(path.join(dir, "MQL4/Files/cma/limits.txt"), "utf8"))
  assert.equal(second.plans["70500"].expires_epoch, S0 + 240)
  // The limits themselves are the ones the server last sent.
  assert.equal(second.plans["70500"].max_lots_per_order, 0.1)
  assert.equal(fs.existsSync(path.join(dir, "MQL4/Files/cma/limits.txt.cma-tmp")), false)
})

test("the guard's decision fails closed: no file, a bad file, no section, expired, killed, over a limit", () => {
  const limitsFile = bridge.limitsText(record([{ ...DEPLOY, limits: { ...LIMITS, confirm: false } }]), { now: T0 })
  const order = { symbol: "EURUSD", type: "buy_limit", lots: 0.1, sl: 1.082 }
  const decide = (over = {}) => bridge.orderDecision({ limitsFile, magic: 70500, now: T0, order, counts: {}, ...over })

  assert.deepEqual(decide(), { allowed: true, pending: false, reason: null })

  assert.match(decide({ limitsFile: null }).reason, /missing or cannot be read/)
  assert.match(decide({ limitsFile: "" }).reason, /not one this guard understands/)
  assert.match(decide({ limitsFile: "max_lots_per_order=5\r\n" }).reason, /not one this guard understands/)
  assert.match(decide({ magic: 999 }).reason, /no section for this plan/)

  // The companion stopped refreshing: three minutes later nothing is sent.
  assert.equal(decide({ now: T0 + 179_000 }).allowed, true)
  assert.match(decide({ now: T0 + 180_000 }).reason, /expired/)

  assert.match(decide({ limitsFile: limitsFile.replace("[plan:70500]\r\nkill=0", "[plan:70500]\r\nkill=1") }).reason, /plan is stopped/)
  assert.match(decide({ limitsFile: limitsFile.replace("[account]\r\nkill=0", "[account]\r\nkill=1") }).reason, /stopped for this account/)
  // A line that is missing is read as the closed value, never as "no limit".
  assert.match(decide({ limitsFile: limitsFile.replace("max_lots_per_order=0.1\r\n", "") }).reason, /lot limit/)
  assert.match(decide({ limitsFile: limitsFile.replace("max_daily_loss_pct=3\r\n", "") }).reason, /daily loss/)
  assert.match(decide({ limitsFile: limitsFile.replace("max_lots_open_total=1\r\n", "") }).reason, /account's limit of open lots/)

  assert.match(decide({ order: { ...order, lots: 0.11 } }).reason, /lot limit/)
  assert.match(decide({ order: { ...order, sl: 0 } }).reason, /stop loss is required/)
  assert.match(decide({ order: { ...order, symbol: "USDCHF" } }).reason, /not on the plan's list/)
  // Counted by magic across the plan's pairs, so the caller passes one number.
  assert.match(decide({ counts: { open_positions: 2 } }).reason, /open positions/)
  assert.match(decide({ counts: { orders_today: 3 } }).reason, /orders today/)
  assert.match(decide({ counts: { daily_loss_pct: 3 } }).reason, /plan's daily loss/)
  assert.match(decide({ counts: { account_daily_loss_pct: 5 } }).reason, /account's daily loss/)
  assert.match(decide({ counts: { account_lots_open: 0.95 } }).reason, /account's limit of open lots/)
  const noShort = bridge.limitsText(record([{ ...DEPLOY, limits: { ...LIMITS, confirm: false, allow_short: false } }]), { now: T0 })
  assert.match(decide({ limitsFile: noShort, order: { ...order, type: "sell_limit" } }).reason, /may not sell short/)

  // Confirm mode: allowed by the limits, but asked about, not sent.
  const asking = bridge.limitsText(record([DEPLOY]), { now: T0 })
  assert.deepEqual(decide({ limitsFile: asking }), { allowed: true, pending: true, reason: null })
})

test("a plan on two pairs gets one chart each on the same magic, after the bridge's own chart", () => {
  const files = bridge.profileFiles(record([DEPLOY]))
  assert.deepEqual(files.map((file) => file.path), ["profiles/cma/chart01.chr", "profiles/cma/chart02.chr", "profiles/cma/chart03.chr"])

  const [bridgeChart, eurusd, gbpusd] = files.map((file) => file.content)
  assert.match(bridgeChart, /<expert>\r\nname=CmaBridge\r\n/)
  assert.match(eurusd, /^<chart>\r\nid=100002\r\nsymbol=EURUSD\r\nperiod=15\r\n/)
  assert.match(gbpusd, /\r\nsymbol=GBPUSD\r\nperiod=15\r\n/)
  for (const chart of [eurusd, gbpusd]) {
    assert.ok(chart.includes([
      "<expert>", "name=ICT_OTE_EA", "flags=343", "window_num=0", "<inputs>",
      "RewardRisk=3", "FixedLots=0.1", "RequireFVG=false", "MagicNumber=70500",
      "</inputs>", "</expert>", "</chart>", ""
    ].join("\r\n")))
  }

  // The magic input is ours: whatever the caller put there, every chart of
  // the plan carries the plan's number, under the name the EA uses.
  const other = bridge.deployPlan({ ...DEPLOY, magic_input: "Magic", inputs: { Magic: 1 } })
  assert.equal(other.inputs.Magic, 70500)

  // A stopped plan has no charts; the bridge keeps its own.
  assert.equal(bridge.profileFiles(record([{ ...DEPLOY, stopped: true }])).length, 1)
  // An input cannot open a second <expert> block or a second line.
  assert.throws(() => bridge.chartText({ id: 1, symbol: "EURUSD", period: "M15", expert: "X", inputs: { Note: "</inputs><expert>" } }), /< or >/)
  assert.throws(() => bridge.deployPlan({ ...DEPLOY, inputs: { Note: "a\r\nname=Evil" } }), /line break/)
  assert.throws(() => bridge.deployPlan({ ...DEPLOY, period: "M2" }), /chart period/)
  assert.throws(() => bridge.deployPlan({ ...DEPLOY, magic: 0 }), /magic number/)
})

test("state.txt from the bridge EA is read per plan, and something else is not a state", () => {
  const text = [
    "schema=cma.state/1", "[account]", `heartbeat_epoch=${S0}`, `server_time=${S0 + 7200}`, "connected=1", "account_mode=real",
    "trade_allowed=1", "currency=USD", "balance=2000.00", "equity=2012.30", "closed_pnl_today=-4.10",
    "last_action_epoch=0", "last_action=",
    "[plan:70500]", `heartbeat_epoch=${S0 - 2}`, "charts=GBPUSD,EURUSD", "open_positions=1", "pending_orders=1", "open_lots=0.10",
    "floating_pnl=12.30", "closed_pnl_today=-4.10", "orders_today=2", `last_action_epoch=${S0 - 60}`,
    "last_action=sent: buy_limit 0.10 EURUSD #1234",
    "position=1234|EURUSD|buy|0.10|1.08500|1.08200|1.09400|12.30",
    "position=1240|GBPUSD|sell_limit|0.10|1.27000|1.27300|1.26100|0.00",
    ""
  ].join("\r\n")
  const state = bridge.parseState(text)

  assert.equal(state.mock, false)
  assert.equal(state.label, null)
  assert.deepEqual(state.account, {
    heartbeat_epoch: S0, server_time: S0 + 7200, connected: true, account_mode: "real", trade_allowed: true, currency: "USD",
    balance: 2000, equity: 2012.3, closed_pnl_today: -4.1, last_action_epoch: 0, last_action: null
  })
  const plan = state.plans["70500"]
  assert.equal(plan.magic, 70500)
  assert.deepEqual(plan.charts, ["GBPUSD", "EURUSD"])
  assert.equal(plan.open_positions, 1)
  assert.equal(plan.floating_pnl, 12.3)
  assert.equal(plan.closed_pnl_today, -4.1)
  assert.equal(plan.last_action, "sent: buy_limit 0.10 EURUSD #1234")
  assert.deepEqual(plan.positions[0], { ticket: 1234, symbol: "EURUSD", type: "buy", lots: 0.1, open_price: 1.085, sl: 1.082, tp: 1.094, profit: 12.3 })
  assert.equal(plan.positions[1].type, "sell_limit")

  assert.equal(bridge.parseState(null), null)
  assert.equal(bridge.parseState("hello"), null)
  // Demo or real is never guessed.
  assert.equal(bridge.parseState(text.replace("account_mode=real", "account_mode=")).account.account_mode, null)
})

test("deploy, status and stop on the mock terminal: same files, a mock state, and a kill that stays", async () => {
  const root = sandbox("cycle")
  let clock = T0
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => clock }
  const dir = path.join(root, "mock", "trade")
  const read = (relative) => fs.readFileSync(path.join(dir, relative), "utf8")

  await assert.rejects(MT_COMMANDS["mt.deploy"](DEPLOY, overrides), /not installed/)
  await MT_COMMANDS["mt.install"]({}, overrides)
  assert.equal(await bridgeState(overrides).then((tick) => tick.refreshed), null)

  // Refused before anything is written.
  await assert.rejects(MT_COMMANDS["mt.deploy"]({ ...DEPLOY, limits: {} }, overrides), /max_lots_per_order/)
  await assert.rejects(MT_COMMANDS["mt.deploy"]({ ...DEPLOY, source: undefined }, overrides), /has not been compiled in the trading copy/)
  assert.equal(fs.existsSync(path.join(dir, "MQL4/Files/cma/limits.txt")), false)
  // An EA that does not compile is an answer, and still nothing is deployed.
  const broken = await MT_COMMANDS["mt.deploy"]({ ...DEPLOY, source: "void OnTick() {" }, overrides)
  assert.equal(broken.ok, false)
  assert.equal(broken.deployed, false)
  assert.ok(broken.compile.errors > 0)
  assert.equal(fs.existsSync(path.join(dir, "MQL4/Files/cma/limits.txt")), false)

  const deployed = await MT_COMMANDS["mt.deploy"](DEPLOY, overrides)
  assert.equal(deployed.ok, true)
  assert.equal(deployed.mock, true)
  assert.deepEqual(deployed.plan, { magic: 70500, name: "ICT OTE", expert: "ICT_OTE_EA", symbols: ["EURUSD", "GBPUSD"], period: "M15" })
  assert.deepEqual(deployed.charts, ["profiles/cma/chart01.chr", "profiles/cma/chart02.chr", "profiles/cma/chart03.chr"])
  assert.equal(deployed.inputs_file, "MQL4/Presets/ICT_OTE_EA_70500.set")
  assert.equal(read("MQL4/Presets/ICT_OTE_EA_70500.set"), "RewardRisk=3\r\nFixedLots=0.1\r\nRequireFVG=false\r\nMagicNumber=70500\r\n")
  assert.equal(read("config/cma_trade.ini"), "Profile=cma\r\nExpertsEnable=true\r\nExpertsDllImport=false\r\nExpertsExpImport=false\r\nExpertsTrades=true\r\n")
  for (const file of ["MQL4/Experts/ICT_OTE_EA.ex4", "MQL4/Experts/CmaBridge.ex4", "MQL4/Include/cma_guard.mqh", "profiles/cma/chart03.chr"]) {
    assert.ok(fs.existsSync(path.join(dir, file)), file)
  }
  assert.equal(deployed.limits.expires_epoch, S0 + 180)
  assert.deepEqual(deployed.terminal, { restarted: true, mock: true })

  // The state is the mock's, says so, and holds no position.
  const status = await MT_COMMANDS["mt.status"]({}, overrides)
  assert.equal(status.mock, true)
  assert.equal(status.bridge.alive, true)
  assert.equal(status.bridge.limits_fresh, true)
  assert.equal(status.bridge.state.mock, true)
  assert.equal(status.bridge.state.label, "Mock terminal")
  assert.equal(status.bridge.state.account.account_mode, "demo")
  assert.equal(status.bridge.state.account.heartbeat_epoch, S0)
  assert.deepEqual(status.bridge.state.plans["70500"].positions, [])
  assert.equal(status.bridge.state.plans["70500"].open_positions, 0)
  assert.deepEqual(status.bridge.state.plans["70500"].charts, ["EURUSD", "GBPUSD"])
  assert.deepEqual(status.bridge.deployed, [{
    magic: 70500, name: "ICT OTE", expert: "ICT_OTE_EA", symbols: ["EURUSD", "GBPUSD"], period: "M15",
    stopped: false, confirm: true, limits_expire_epoch: S0 + 180
  }])
  assert.match(status.copies.trade.state, /^schema=cma\.state\/1\r\nmock=1\r\n/)

  // No tick for four minutes (a dead companion): the limits have run out.
  clock = T0 + 240_000
  const stale = await MT_COMMANDS["mt.status"]({}, overrides)
  assert.equal(stale.bridge.limits_fresh, false)
  assert.equal(stale.bridge.alive, false)
  assert.match(bridge.orderDecision({
    limitsFile: read("MQL4/Files/cma/limits.txt"), magic: 70500, now: clock, order: { symbol: "EURUSD", type: "buy", lots: 0.1, sl: 1 }
  }).reason, /expired/)
  // The tick brings them back, with the heartbeat of that moment.
  const tick = await bridgeState(overrides)
  assert.equal(tick.refreshed.expires_epoch, S0 + 240 + 180)
  assert.equal(tick.limits_fresh, true)
  assert.equal(tick.alive, true)
  assert.equal(tick.state.account.heartbeat_epoch, S0 + 240)

  // A bridge command: only the two fixed ones, written as a file the EA reads.
  await assert.rejects(MT_COMMANDS["mt.bridge.send"]({ action: "buy", magic: 70500 }, overrides), /only takes these commands/)
  await assert.rejects(MT_COMMANDS["mt.bridge.send"]({ action: "close_all", magic: 70500, id: "../x" }, overrides), /command id/)
  assert.deepEqual(bridge.writeCommand(sandbox("command"), { action: "delete_pending", magic: 70500, id: "c1" }, { now: T0 }), {
    id: "c1", action: "delete_pending", magic: 70500, path: "MQL4/Files/cma/commands/c1.json", expires_epoch: S0 + 300
  })
  const sent = await MT_COMMANDS["mt.bridge.send"]({ action: "close_all", magic: 70500, id: "close-1" }, overrides)
  assert.equal(sent.sent, true)
  assert.equal(sent.command.result.mock, true)
  assert.equal(JSON.parse(read("MQL4/Files/cma/results/close-1.json")).closed, 0)
  assert.equal(fs.existsSync(path.join(dir, "MQL4/Files/cma/commands/close-1.json")), false)
  assert.match((await bridgeState(overrides)).state.account.last_action, /^Mock: close_all for plan 70500/)

  // A second plan, then stop the first: its charts go, its kill is written
  // and stays written at every later tick.
  await MT_COMMANDS["mt.deploy"]({ ...DEPLOY, magic: 70600, name: "Second", expert: "Second_EA", symbols: ["USDJPY"], period: "H1" }, overrides)
  assert.equal(fs.existsSync(path.join(dir, "profiles/cma/chart04.chr")), true)
  await assert.rejects(MT_COMMANDS["mt.stop"]({}, overrides), /which plan to stop/)
  await assert.rejects(MT_COMMANDS["mt.stop"]({ magic: 1 }, overrides), /not deployed/)
  const stopped = await MT_COMMANDS["mt.stop"]({ magic: 70500 }, overrides)
  assert.deepEqual(stopped.stopped, [70500])
  assert.deepEqual(stopped.charts, ["profiles/cma/chart01.chr", "profiles/cma/chart02.chr"])
  assert.equal(fs.existsSync(path.join(dir, "profiles/cma/chart03.chr")), false)
  assert.match(read("profiles/cma/chart02.chr"), /symbol=USDJPY\r\nperiod=60\r\n[\s\S]*name=Second_EA\r\n[\s\S]*MagicNumber=70600\r\n/)
  clock += 60_000
  await bridgeState(overrides)
  const limits = bridge.parseLimits(read("MQL4/Files/cma/limits.txt"))
  assert.equal(limits.plans["70500"].kill, 1)
  assert.equal(limits.plans["70600"].kill, 0)
  assert.match(bridge.orderDecision({
    limitsFile: read("MQL4/Files/cma/limits.txt"), magic: 70500, now: clock, order: { symbol: "EURUSD", type: "buy", lots: 0.1, sl: 1 }
  }).reason, /plan is stopped/)

  // Stop everything: only the bridge's chart is left.
  const all = await MT_COMMANDS["mt.stop"]({ all: true }, overrides)
  assert.deepEqual(all.stopped, [70600])
  assert.deepEqual(all.charts, ["profiles/cma/chart01.chr"])
  assert.deepEqual(all.bridge.deployed.map((plan) => plan.stopped), [true, true])
  assert.equal(all.bridge.state.plans["70600"].last_action, "Mock: stopped")
})

test("mt.limits replaces a running plan's limits at once, for deployed plans only, and never restarts a stopped one", async () => {
  const root = sandbox("limits")
  let clock = T0
  const overrides = { env: { CMA_MT_DRIVER: "mock" }, root, hosted: false, now: () => clock }
  const read = () => fs.readFileSync(path.join(root, "mock", "trade", "MQL4/Files/cma/limits.txt"), "utf8")
  const order = { symbol: "EURUSD", type: "buy", lots: 0.1, sl: 1 }
  await MT_COMMANDS["mt.install"]({}, overrides)

  // Nothing deployed: nothing is written, and the sections are named.
  const early = await MT_COMMANDS["mt.limits"]({ account: ACCOUNT, plans: { 70500: LIMITS } }, overrides)
  assert.deepEqual([early.updated, early.ignored, early.limits], [[], ["70500"], null])

  await MT_COMMANDS["mt.deploy"]({ ...DEPLOY, limits: { ...LIMITS, confirm: 0 } }, overrides)
  await MT_COMMANDS["mt.deploy"]({ ...DEPLOY, magic: 70600, name: "Second", expert: "Second_EA", symbols: ["USDJPY"] }, overrides)
  assert.equal(bridge.parseLimits(read()).plans["70500"].confirm, 0)

  // Back to asking, a lower lot size and the owner's kill, a minute later:
  // in the file at once, with an expiry counted from now.
  clock += 60_000
  const pushed = await MT_COMMANDS["mt.limits"]({
    schema: "cma.limits/1", account: { ...ACCOUNT, kill: 1 },
    plans: { 70500: { ...LIMITS, confirm: 1, max_lots_per_order: 0.05, symbols: ["EURUSD"] }, 99999: LIMITS, constructor: LIMITS }
  }, overrides)
  assert.equal(pushed.mock, true)
  assert.deepEqual([pushed.updated, pushed.ignored, pushed.kept], [[70500], [99999, "constructor"], [70600]])
  assert.equal(pushed.limits.expires_epoch, S0 + 60 + 180)
  const now = bridge.parseLimits(read())
  assert.deepEqual(pushed.written, now)
  assert.equal(now.account.kill, 1)
  assert.equal(now.plans["70500"].confirm, 1)
  assert.equal(now.plans["70500"].max_lots_per_order, 0.05)
  assert.deepEqual(now.plans["70500"].symbols, ["EURUSD"])
  assert.equal(now.plans["70500"].expires_epoch, S0 + 60 + 180)
  assert.equal(now.plans["99999"], undefined)
  assert.equal(bridge.orderDecision({ limitsFile: read(), magic: 70600, now: clock, order: { ...order, symbol: "USDJPY" } }).allowed, false)

  // The minute tick keeps writing the new limits, not the deploy's.
  clock += 60_000
  await bridgeState(overrides)
  assert.equal(bridge.parseLimits(read()).plans["70500"].confirm, 1)
  assert.equal(bridge.parseLimits(read()).account.kill, 1)

  // A payload that does not check out changes nothing.
  await assert.rejects(MT_COMMANDS["mt.limits"]({ account: ACCOUNT, plans: { 70500: { ...LIMITS, max_lots_per_order: 0 } } }, overrides), /max_lots_per_order/)
  await assert.rejects(MT_COMMANDS["mt.limits"]({ plans: { 70500: LIMITS } }, overrides), /max_lots_open_total/)
  assert.equal(bridge.parseLimits(read()).account.kill, 1)

  // A stopped plan stays stopped whatever its section says.
  await MT_COMMANDS["mt.stop"]({ magic: 70500 }, overrides)
  const after = await MT_COMMANDS["mt.limits"]({ account: ACCOUNT, plans: { 70500: { ...LIMITS, kill: 0 } } }, overrides)
  assert.equal(after.written.account.kill, 0)
  assert.equal(after.written.plans["70500"].kill, 1)
  assert.equal(after.written.plans["70600"].kill, 0)
})

test("the shipped MQL4 passes the mock's own checks, and the new kinds are in the job dispatch", () => {
  for (const name of ["CmaBridge.mq4", "cma_guard.mqh"]) {
    const source = fs.readFileSync(path.join(MQL4_SOURCE_DIR, name), "utf8")
    assert.deepEqual(mockCompileErrors(source), [], name)
  }
  for (const kind of ["mt.deploy", "mt.stop", "mt.limits", "mt.bridge.send"]) assert.equal(typeof COMMANDS[kind], "function")
  assert.equal(needsDisk("mt.deploy"), true)
  // A full disk is never why a plan could not be stopped.
  assert.equal(needsDisk("mt.stop"), false)
  assert.equal(needsDisk("mt.limits"), false)
  assert.equal(needsDisk("mt.bridge.send"), false)
  // Every driver has the calls, not only the mock.
  const wine = getDriver({ env: { CMA_MT_DRIVER: "wine" }, platform: "linux", root: sandbox("wine"), hosted: true, home: sandbox("home") })
  for (const call of ["deploy", "stop", "limits", "bridgeSend", "bridgeTick"]) assert.equal(typeof wine[call], "function")
})
