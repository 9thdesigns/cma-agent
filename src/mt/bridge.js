// The bridge files: what the companion and the terminal say to each other
// through MQL4/Files/cma (docs/mt4/mt4-brief-v2.md 4.4, 4.5, 4.8).
//
//   limits.txt       ours to write. The in-terminal guard (cma_guard.mqh)
//                    reads it before every order and refuses when it is
//                    missing, expired or says kill.
//   state.txt        the terminal's to write (CmaBridge.mq4), ours to read.
//   commands/<id>.json   ours to write: "close this plan's orders".
//   deployed.json    our own record of the plans on this terminal and the
//                    last limits the server sent for each. limits.txt is
//                    rebuilt from it every minute with a new expires_epoch,
//                    so a companion that has died stops refreshing it and
//                    the guard stops taking new orders a few minutes later.
//   profiles/cma/chartNN.chr   one chart per pair of each plan, all of a
//                    plan's charts on the same magic number, plus one chart
//                    for the bridge EA.
//
// Everything here is plain text in and out, so the mock driver and the real
// ones write byte-for-byte the same files.
//
// UNVERIFIED on a real terminal (docs/mt4-spikes.md, question 1): the .chr
// layout and the expert `flags` value are the ones MT4 itself saves, not
// ones we have watched it load.

import fs from "node:fs"
import path from "node:path"

import { buildIni } from "./ini.js"
import { BRIDGE_DIR } from "./drivers/shared.js"

export const LIMITS_SCHEMA = "cma.limits/1"
export const STATE_SCHEMA = "cma.state/1"
export const COMMAND_SCHEMA = "cma.command/1"
export const LIMITS_FILE = `${BRIDGE_DIR}/limits.txt`
export const STATE_FILE = `${BRIDGE_DIR}/state.txt`
export const DEPLOYED_FILE = `${BRIDGE_DIR}/deployed.json`
export const COMMANDS_DIR = `${BRIDGE_DIR}/commands`
export const PROFILE = "cma"
export const PROFILE_DIR = `profiles/${PROFILE}`
export const START_INI = "config/cma_trade.ini"
export const BRIDGE_EXPERT = "CmaBridge"
export const MOCK_STATE_LABEL = "Mock terminal"

// The limits are rewritten every minute and are good for three: one missed
// tick (a busy machine, a file the terminal had open) does not stop a plan,
// a dead companion does.
export const LIMITS_REFRESH_MS = 60_000
export const LIMITS_TTL_S = 180
// The bridge writes state.txt every few seconds. Older than this and the
// terminal is taken to be down.
export const STATE_STALE_S = 120
const COMMAND_TTL_S = 300
// docs/mt4-spikes.md, question 3: an assumption until measured.
export const MAX_PLANS = 5
const MAX_SYMBOLS = 10
const MAX_INPUTS = 200

export const PERIOD_MINUTES = { M1: 1, M5: 5, M15: 15, M30: 30, H1: 60, H4: 240, D1: 1440, W1: 10080, MN: 43200 }
export const BRIDGE_ACTIONS = ["close_all", "delete_pending"]

const EXPERT = /^[A-Za-z0-9_-]{1,64}$/
// Brokers add suffixes and prefixes: EURUSD.r, EURUSDm, #EURUSD, EURUSD+.
const SYMBOL = /^[A-Za-z0-9._#+-]{1,32}$/
const INPUT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const COMMAND_ID = /^[A-Za-z0-9_-]{1,64}$/
const MAX_MAGIC = 2_147_483_647

function fileIn(dataDir, relative) {
  return path.join(dataDir, ...relative.split("/"))
}

// Beside the target and renamed over it: the terminal reads these files on
// its own clock and must never see half of one.
function writeText(dataDir, relative, text, encoding = "utf8") {
  const target = fileIn(dataDir, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const scratch = `${target}.cma-tmp`
  fs.writeFileSync(scratch, text, { encoding, mode: 0o600 })
  fs.renameSync(scratch, target)
  return relative
}

function readText(dataDir, relative) {
  try {
    return fs.readFileSync(fileIn(dataDir, relative), "utf8")
  } catch {
    return null
  }
}

export function magicNumber(value) {
  const magic = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (!Number.isInteger(magic) || magic < 1 || magic > MAX_MAGIC) {
    throw new Error("The plan's magic number is needed: a whole number above zero.")
  }
  return magic
}

function symbolList(value, what = "symbol") {
  const given = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value])
  const symbols = [...new Set(given.map((item) => String(item).trim()).filter(Boolean))]
  for (const symbol of symbols) {
    if (!SYMBOL.test(symbol)) throw new Error(`A ${what} may only have letters, digits and . _ # + - in its name.`)
  }
  return symbols
}

function flag(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  if (value === true || value === 1 || value === "1" || value === "true") return 1
  if (value === false || value === 0 || value === "0" || value === "false") return 0
  throw new Error("An on/off limit must be true or false.")
}

function positive(value, name, { whole = false } = {}) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0 || (whole && !Number.isInteger(number))) {
    throw new Error(`The limit ${name} is needed, as a ${whole ? "whole " : ""}number above zero. Without it the plan cannot be started.`)
  }
  return number
}

// The account's ceilings as the server sent them, checked. There is no
// default for a ceiling: a deploy that does not carry them is refused, so a
// plan never runs on limits somebody forgot to send.
export function accountLimits(raw = {}) {
  const given = raw && typeof raw === "object" ? raw : {}
  return {
    kill: flag(given.kill, 0),
    max_lots_open_total: positive(given.max_lots_open_total, "max_lots_open_total"),
    max_daily_loss_pct_total: positive(given.max_daily_loss_pct_total, "max_daily_loss_pct_total")
  }
}

// One plan's limits, checked. The four numbers must be there. The rest
// default to the careful side: a stop loss is required, every order is
// asked about first, ten minutes to answer, no answer means skip, and no
// slippage is allowed. The symbol list defaults to the plan's own charts.
export function planLimits(raw = {}, { symbols = [] } = {}) {
  const given = raw && typeof raw === "object" ? raw : {}
  const allowed = symbolList(given.symbols ?? given.symbol_allowlist ?? symbols, "symbol on the plan's list")
  if (allowed.length === 0) throw new Error("The plan's list of symbols it may trade is needed.")

  const timeout = given.confirm_timeout_s === undefined || given.confirm_timeout_s === null ? 600 : Number(given.confirm_timeout_s)
  if (!Number.isInteger(timeout) || timeout < 30 || timeout > 86_400) throw new Error("The time to answer must be between 30 seconds and a day.")
  const fallback = given.confirm_default === undefined || given.confirm_default === null ? "skip" : String(given.confirm_default)
  if (!["skip", "execute"].includes(fallback)) throw new Error("With no answer a plan can only skip or execute.")
  const slippage = given.max_slippage_points === undefined || given.max_slippage_points === null ? 0 : Number(given.max_slippage_points)
  if (!Number.isInteger(slippage) || slippage < 0 || slippage > 10_000) throw new Error("The slippage limit must be a whole number of points, zero or more.")

  return {
    kill: flag(given.kill, 0),
    max_lots_per_order: positive(given.max_lots_per_order, "max_lots_per_order"),
    max_open_positions: positive(given.max_open_positions, "max_open_positions", { whole: true }),
    max_orders_per_day: positive(given.max_orders_per_day, "max_orders_per_day", { whole: true }),
    max_daily_loss_pct: positive(given.max_daily_loss_pct, "max_daily_loss_pct"),
    require_stop_loss: flag(given.require_stop_loss, 1),
    symbols: allowed,
    allow_short: flag(given.allow_short, 1),
    confirm: flag(given.confirm, 1),
    confirm_timeout_s: timeout,
    confirm_default: fallback,
    max_slippage_points: slippage
  }
}

function nowSeconds(now) {
  return Math.floor((now ?? Date.now()) / 1000)
}

function number(value) {
  // Plain decimals, never 1e-7: the guard reads these with StringToDouble.
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(8)))
}

// limits.txt, from a record of deployed plans. `record` is
// { account: {...}, plans: { <magic>: { limits: {...}, stopped } } }.
// A stopped plan keeps its section with kill=1: a chart of it that is
// somehow still open is refused by name, not by a missing section.
export function limitsText(record, { now } = {}) {
  const epoch = nowSeconds(now)
  const lines = [`schema=${LIMITS_SCHEMA}`, `written_epoch=${epoch}`, "[account]"]
  const account = record.account
  lines.push(`kill=${account.kill}`)
  lines.push(`max_lots_open_total=${number(account.max_lots_open_total)}`)
  lines.push(`max_daily_loss_pct_total=${number(account.max_daily_loss_pct_total)}`)

  for (const magic of Object.keys(record.plans || {}).map(Number).sort((a, b) => a - b)) {
    const plan = record.plans[magic]
    const limits = plan.limits
    lines.push(`[plan:${magic}]`)
    lines.push(`kill=${plan.stopped ? 1 : limits.kill}`)
    lines.push(`expires_epoch=${epoch + LIMITS_TTL_S}`)
    lines.push(`max_lots_per_order=${number(limits.max_lots_per_order)}`)
    lines.push(`max_open_positions=${limits.max_open_positions}`)
    lines.push(`max_orders_per_day=${limits.max_orders_per_day}`)
    lines.push(`max_daily_loss_pct=${number(limits.max_daily_loss_pct)}`)
    lines.push(`require_stop_loss=${limits.require_stop_loss}`)
    lines.push(`symbols=${limits.symbols.join(",")}`)
    lines.push(`allow_short=${limits.allow_short}`)
    lines.push(`confirm=${limits.confirm}`)
    lines.push(`confirm_timeout_s=${limits.confirm_timeout_s}`)
    lines.push(`confirm_default=${limits.confirm_default}`)
    lines.push(`max_slippage_points=${limits.max_slippage_points}`)
  }
  return `${lines.join("\r\n")}\r\n`
}

// The shape limits.txt and state.txt share: key=value lines under
// [section] headers. A key that repeats (state.txt's `position=`) keeps
// every value. Returns { top: {...}, sections: { name: { key: [values] } } }.
export function parseSections(text) {
  const top = {}
  const sections = {}
  let current = top
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim()
    if (line === "" || line.startsWith(";") || line.startsWith("#")) continue
    if (line.startsWith("[")) {
      const end = line.indexOf("]")
      const name = end > 1 ? line.slice(1, end) : "?"
      current = sections[name] ||= {}
      continue
    }
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    ;(current[key] ||= []).push(line.slice(eq + 1).trim())
  }
  return { top, sections }
}

function last(values) {
  return values && values.length ? values[values.length - 1] : undefined
}

function numeric(values, fallback = 0) {
  const value = Number(last(values))
  return Number.isFinite(value) ? value : fallback
}

// limits.txt as the guard reads it: anything missing is read as the closed
// value (0, kill, ask first). Null when the file is not one the guard
// would trust at all.
export function parseLimits(text) {
  if (typeof text !== "string") return null
  const { top, sections } = parseSections(text)
  if (last(top.schema) !== LIMITS_SCHEMA || !sections.account) return null
  const account = sections.account
  const plans = {}
  for (const [name, plan] of Object.entries(sections)) {
    const match = /^plan:(\d+)$/.exec(name)
    if (!match) continue
    const symbols = String(last(plan.symbols) ?? "").split(",").filter(Boolean)
    plans[match[1]] = {
      kill: numeric(plan.kill, 1),
      expires_epoch: numeric(plan.expires_epoch),
      max_lots_per_order: numeric(plan.max_lots_per_order),
      max_open_positions: numeric(plan.max_open_positions),
      max_orders_per_day: numeric(plan.max_orders_per_day),
      max_daily_loss_pct: numeric(plan.max_daily_loss_pct),
      require_stop_loss: numeric(plan.require_stop_loss, 1),
      symbols,
      allow_short: numeric(plan.allow_short),
      confirm: numeric(plan.confirm, 1),
      confirm_timeout_s: numeric(plan.confirm_timeout_s, 600),
      confirm_default: last(plan.confirm_default) === "execute" ? "execute" : "skip",
      max_slippage_points: numeric(plan.max_slippage_points)
    }
  }
  return {
    written_epoch: numeric(top.written_epoch),
    account: {
      kill: numeric(account.kill, 1),
      max_lots_open_total: numeric(account.max_lots_open_total),
      max_daily_loss_pct_total: numeric(account.max_daily_loss_pct_total)
    },
    plans
  }
}

const SHORT_TYPES = new Set(["sell", "sell_limit", "sell_stop"])
const LOT_EPSILON = 1e-7

// The guard's decision on one new order, in the order cma_guard.mqh makes
// it (CmaHaltReason, then CmaOrderRefusal). The EA is what decides in the
// terminal; this is the same table for the companion's own checks and for
// the tests, since an .mqh cannot run here. Keep the two in step.
//
//   limitsFile  limits.txt's text, or null when there is none
//   order       { symbol, type | side, lots, sl }
//   counts      what the terminal knows: { open_positions, orders_today,
//               daily_loss_pct, account_lots_open, account_daily_loss_pct }
//
// Returns { allowed, pending, reason }: `pending` is confirm mode (asked,
// not sent).
export function orderDecision({ limitsFile, magic, now, order = {}, counts = {} }) {
  const refuse = (reason) => ({ allowed: false, pending: false, reason })
  const limits = parseLimits(limitsFile)
  if (limitsFile === null || limitsFile === undefined) return refuse("the limits file is missing or cannot be read")
  if (!limits) return refuse("the limits file is not one this guard understands")
  const plan = limits.plans[String(magic)]
  if (!plan) return refuse("the limits file has no section for this plan")

  const lots = Number(order.lots)
  if (!(lots > 0)) return refuse("the lot size must be above zero")

  if (limits.account.kill !== 0) return refuse("trading is stopped for this account")
  if (plan.kill !== 0) return refuse("this plan is stopped")
  if (plan.expires_epoch <= nowSeconds(now)) return refuse("the limits have expired (the companion on this machine is not refreshing them)")
  if (plan.max_daily_loss_pct <= 0 || (counts.daily_loss_pct || 0) >= plan.max_daily_loss_pct) return refuse("the plan's daily loss limit was reached")
  if (limits.account.max_daily_loss_pct_total <= 0 || (counts.account_daily_loss_pct || 0) >= limits.account.max_daily_loss_pct_total) {
    return refuse("the account's daily loss limit was reached")
  }

  if (!plan.symbols.includes(String(order.symbol))) return refuse("this symbol is not on the plan's list")
  const short = SHORT_TYPES.has(String(order.type ?? order.side))
  if (short && plan.allow_short === 0) return refuse("this plan may not sell short")
  if (plan.require_stop_loss !== 0 && !(Number(order.sl) > 0)) return refuse("a stop loss is required")
  if (lots > plan.max_lots_per_order + LOT_EPSILON) return refuse("the order is larger than the plan's lot limit")
  if ((counts.open_positions || 0) >= plan.max_open_positions) return refuse("the plan already has its limit of open positions")
  if ((counts.orders_today || 0) >= plan.max_orders_per_day) return refuse("the plan already placed its limit of orders today")
  if ((counts.account_lots_open || 0) + lots > limits.account.max_lots_open_total + LOT_EPSILON) {
    return refuse("the account's limit of open lots would be passed")
  }
  return { allowed: true, pending: plan.confirm !== 0, reason: null }
}

// state.txt as CmaBridge.mq4 writes it. Null when it is not a state file.
// `position=` is ticket|symbol|type|lots|open price|sl|tp|profit.
export function parseState(text) {
  if (typeof text !== "string") return null
  const { top, sections } = parseSections(text)
  if (last(top.schema) !== STATE_SCHEMA || !sections.account) return null
  const account = sections.account
  const plans = {}
  for (const [name, plan] of Object.entries(sections)) {
    const match = /^plan:(\d+)$/.exec(name)
    if (!match) continue
    const positions = (plan.position || []).map((line) => {
      const [ticket, symbol, type, lots, openPrice, sl, tp, profit] = line.split("|")
      return {
        ticket: Number(ticket), symbol, type, lots: Number(lots), open_price: Number(openPrice),
        sl: Number(sl), tp: Number(tp), profit: Number(profit)
      }
    }).filter((position) => position.symbol && Number.isFinite(position.lots))
    plans[match[1]] = {
      magic: Number(match[1]),
      heartbeat_epoch: numeric(plan.heartbeat_epoch),
      charts: String(last(plan.charts) ?? "").split(",").filter(Boolean),
      open_positions: numeric(plan.open_positions),
      pending_orders: numeric(plan.pending_orders),
      open_lots: numeric(plan.open_lots),
      floating_pnl: numeric(plan.floating_pnl),
      closed_pnl_today: numeric(plan.closed_pnl_today),
      orders_today: numeric(plan.orders_today),
      last_action_epoch: numeric(plan.last_action_epoch),
      last_action: last(plan.last_action) || null,
      positions
    }
  }
  const mode = last(account.account_mode)
  return {
    schema: STATE_SCHEMA,
    mock: last(top.mock) === "1",
    label: last(top.mock) === "1" ? MOCK_STATE_LABEL : null,
    account: {
      heartbeat_epoch: numeric(account.heartbeat_epoch),
      server_time: numeric(account.server_time),
      connected: numeric(account.connected) === 1,
      // Only the two words the bridge writes; anything else is "we do not
      // know", never a guess at demo.
      account_mode: mode === "demo" || mode === "real" ? mode : null,
      trade_allowed: numeric(account.trade_allowed) === 1,
      currency: last(account.currency) || null,
      balance: numeric(account.balance),
      equity: numeric(account.equity),
      closed_pnl_today: numeric(account.closed_pnl_today),
      last_action_epoch: numeric(account.last_action_epoch),
      last_action: last(account.last_action) || null
    },
    plans
  }
}

// The mock's state.txt: the same text a real bridge writes, with a fixed
// account, the heartbeat of the moment it was asked, and no positions.
//
// `account` is who the mock was last signed in as (mt.login): its login,
// server and demo-or-real, written as the real bridge writes them. Before
// any sign-in it is the fixed demo account with no login line.
export function mockStateText(record, { now, lastAction = null, account = null } = {}) {
  const epoch = nowSeconds(now)
  const mode = account?.account_mode === "real" ? "real" : "demo"
  const lines = [
    `schema=${STATE_SCHEMA}`, "mock=1", "[account]",
    `heartbeat_epoch=${epoch}`, `server_time=${epoch}`, "connected=1", `account_mode=${mode}`, "trade_allowed=1",
    ...(account ? [`login=${account.login}`, `server=${account.server}`] : []),
    "currency=USD", "balance=10000.00", "equity=10000.00", "closed_pnl_today=0.00",
    `last_action_epoch=${lastAction ? epoch : 0}`, `last_action=${lastAction ? `Mock: ${lastAction}` : ""}`
  ]
  for (const magic of Object.keys(record?.plans || {}).map(Number).sort((a, b) => a - b)) {
    const plan = record.plans[magic]
    lines.push(`[plan:${magic}]`)
    // A stopped plan's charts are gone, so it has no heartbeat of its own.
    lines.push(`heartbeat_epoch=${plan.stopped ? 0 : epoch}`)
    lines.push(`charts=${plan.stopped ? "" : plan.symbols.join(",")}`)
    lines.push("open_positions=0", "pending_orders=0", "open_lots=0.00", "floating_pnl=0.00", "closed_pnl_today=0.00", "orders_today=0")
    lines.push(`last_action_epoch=${epoch}`)
    lines.push(`last_action=Mock: ${plan.stopped ? "stopped" : "running, no orders (mock terminal)"}`)
  }
  return `${lines.join("\r\n")}\r\n`
}

function inputValue(value) {
  if (typeof value === "boolean") return value ? "true" : "false"
  return value
}

function planInputs(raw, magic, magicInput) {
  const given = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const names = Object.keys(given)
  if (names.length > MAX_INPUTS) throw new Error("That is more inputs than an EA takes.")
  const inputs = {}
  for (const name of names) {
    if (!INPUT_NAME.test(name)) throw new Error("An input name may only have letters, digits and underscores.")
    if (given[name] !== null && given[name] !== undefined) inputs[name] = inputValue(given[name])
  }
  // The magic input is ours to set: every chart of the plan gets the same
  // number, which is how its daily limit is shared across pairs.
  inputs[magicInput] = magic
  return inputs
}

// A deploy's arguments, checked: { magic, name, expert, symbols, period,
// inputs, magic_input, limits }.
export function deployPlan(params = {}) {
  const magic = magicNumber(params.magic)
  const expert = String(params.expert ?? "").trim().replace(/^MQL4[\\/]Experts[\\/]/i, "").replace(/\.(mq4|ex4)$/i, "")
  if (!EXPERT.test(expert)) throw new Error("The plan's EA is needed by name (letters, digits, dashes and underscores).")
  if (expert === BRIDGE_EXPERT) throw new Error("That name is the bridge's own.")
  const symbols = symbolList(params.symbols ?? params.symbol)
  if (symbols.length === 0) throw new Error("At least one symbol to run the plan on is needed.")
  if (symbols.length > MAX_SYMBOLS) throw new Error(`A plan runs on at most ${MAX_SYMBOLS} symbols.`)
  const period = String(params.period ?? "M15").trim().toUpperCase()
  if (!(period in PERIOD_MINUTES)) throw new Error(`The chart period must be one of: ${Object.keys(PERIOD_MINUTES).join(", ")}.`)
  const magicInput = String(params.magic_input ?? "MagicNumber")
  if (!INPUT_NAME.test(magicInput)) throw new Error("The name of the EA's magic number input is not a plain name.")
  const name = String(params.name ?? expert).replace(/[\r\n[\]]/g, " ").trim().slice(0, 80)

  const inputs = planInputs(params.inputs, magic, magicInput)
  // Built once here so an input a chart file cannot hold is refused before
  // anything is written, not halfway through a deploy.
  chartText({ id: 0, symbol: symbols[0], period, expert, inputs })
  return { magic, name, expert, symbols, period, magic_input: magicInput, inputs, limits: planLimits(params.limits, { symbols }) }
}

// One chart as MT4 saves it, with the EA and its inputs attached.
// flags=343 is what MT4 writes for an EA with live trading allowed and DLL
// imports off (unverified, see the top of this file).
export function chartText({ id, symbol, period, expert, inputs = {} }) {
  const lines = [
    "<chart>", `id=${id}`, `symbol=${symbol}`, `period=${PERIOD_MINUTES[period]}`,
    "leftpos=0", "digits=5", "scale=8", "graph=1", "fore=0", "grid=0", "volume=0", "scroll=1", "shift=1", "ohlc=1",
    "one_click=0", "window_left=0", "window_top=0", "window_right=800", "window_bottom=400", "window_type=1",
    "",
    "<window>", "height=100", "fixed_height=0", "<indicator>", "name=main", "</indicator>", "</window>",
    "",
    "<expert>", `name=${expert}`, "flags=343", "window_num=0", "<inputs>"
  ]
  // buildIni refuses a value with a line break or a non-ASCII character,
  // which is what keeps an input from smuggling in a second <expert>.
  const body = buildIni({ "": inputs }).split("\r\n").filter(Boolean)
  for (const line of body) {
    if (/[<>]/.test(line)) throw new Error("An EA input may not have < or > in it.")
    lines.push(line)
  }
  lines.push("</inputs>", "</expert>", "</chart>")
  return `${lines.join("\r\n")}\r\n`
}

// The whole `cma` profile for a record: chart01 is the bridge, then one
// chart per symbol of every plan that is not stopped. [{ path, content }].
export function profileFiles(record) {
  const active = Object.values(record.plans || {}).filter((plan) => !plan.stopped).sort((a, b) => a.magic - b.magic)
  const charts = []
  const add = (chart) => {
    const index = charts.length + 1
    charts.push({
      path: `${PROFILE_DIR}/chart${String(index).padStart(2, "0")}.chr`,
      content: chartText({ ...chart, id: 100000 + index })
    })
  }
  // The bridge runs on a timer, so its chart only has to exist: the first
  // plan's first pair is one the broker certainly has.
  add({ symbol: active[0]?.symbols[0] || record.bridge_symbol || "EURUSD", period: "H1", expert: BRIDGE_EXPERT, inputs: {} })
  for (const plan of active) {
    for (const symbol of plan.symbols) add({ symbol, period: plan.period, expert: plan.expert, inputs: plan.inputs })
  }
  return charts
}

// The terminal's start-up settings for the trading copy: the profile, and
// EAs switched on without DLL imports. Flat, like MT4's own start-up file
// (and the tester's, tester.js). No login here: the account is the one the
// terminal is already signed in to.
export function startIni() {
  return buildIni({
    "": { Profile: PROFILE, ExpertsEnable: true, ExpertsDllImport: false, ExpertsExpImport: false, ExpertsTrades: true }
  })
}

export function readDeployed(dataDir) {
  const text = readText(dataDir, DEPLOYED_FILE)
  if (!text) return null
  try {
    const record = JSON.parse(text)
    return record && typeof record === "object" && record.account && record.plans ? record : null
  } catch {
    // A record we cannot read is no record: nothing is refreshed, the
    // limits run out, and the guard closes.
    return null
  }
}

function writeDeployed(dataDir, record) {
  writeText(dataDir, DEPLOYED_FILE, `${JSON.stringify(record, null, 2)}\n`)
}

// Lays the profile down exactly: charts that are no longer wanted go.
export function writeProfile(dataDir, record) {
  const files = profileFiles(record)
  const dir = fileIn(dataDir, PROFILE_DIR)
  fs.mkdirSync(dir, { recursive: true })
  const wanted = new Set(files.map((file) => path.posix.basename(file.path)))
  for (const name of fs.readdirSync(dir)) {
    if (/\.chr$/i.test(name) && !wanted.has(name)) fs.rmSync(path.join(dir, name), { force: true })
  }
  for (const file of files) writeText(dataDir, file.path, file.content, "ascii")
  writeText(dataDir, START_INI, startIni(), "ascii")
  return files.map((file) => file.path)
}

// Rewrites limits.txt from the record with a fresh expires_epoch. Returns
// what it wrote, or null when nothing is deployed here (then there is no
// file to refresh, and no file is the guard's refusal).
export function refreshLimits(dataDir, { now } = {}) {
  const record = readDeployed(dataDir)
  if (!record) return null
  const epoch = nowSeconds(now)
  writeText(dataDir, LIMITS_FILE, limitsText(record, { now }), "ascii")
  return { path: LIMITS_FILE, written_epoch: epoch, expires_epoch: epoch + LIMITS_TTL_S, plans: Object.keys(record.plans).map(Number) }
}

// Everything a deploy writes besides the EA itself: the plan's inputs as a
// .set, the record, limits.txt and the profile. The same for every driver.
export function deployFiles(dataDir, params = {}, { now } = {}) {
  const plan = deployPlan(params)
  const account = accountLimits(params.account_limits ?? params.account)
  const record = readDeployed(dataDir) || { schema: "cma.deployed/1", account, plans: {} }
  const running = Object.values(record.plans).filter((other) => !other.stopped && other.magic !== plan.magic)
  if (running.length >= MAX_PLANS) throw new Error(`This machine already runs ${MAX_PLANS} plans, which is its limit. Stop one first.`)

  record.account = account
  record.plans[plan.magic] = { ...plan, stopped: false, deployed_epoch: nowSeconds(now) }
  const setFile = `MQL4/Presets/${plan.expert}_${plan.magic}.set`
  writeText(dataDir, setFile, buildIni({ "": plan.inputs }), "ascii")
  writeDeployed(dataDir, record)
  const limits = refreshLimits(dataDir, { now })
  const charts = writeProfile(dataDir, record)
  return {
    plan: { magic: plan.magic, name: plan.name, expert: plan.expert, symbols: plan.symbols, period: plan.period },
    inputs_file: setFile, profile: PROFILE, charts, limits, record
  }
}

// Stops one plan (`magic`) or every plan (`all: true`): kill=1 in its
// limits, its charts out of the profile. The record keeps it, stopped, so
// the kill stays written. Open trades are not closed here: they keep their
// stop and target, and closing them is the bridge command close_all.
export function stopFiles(dataDir, params = {}, { now } = {}) {
  const record = readDeployed(dataDir)
  const everything = params.all === true
  if (!everything && (params.magic === undefined || params.magic === null)) {
    throw new Error("Say which plan to stop (its magic number), or all of them.")
  }
  if (!record) {
    if (everything) return { stopped: [], charts: [], limits: null, record: null }
    throw new Error("No plan is deployed on this machine.")
  }
  const magics = everything ? Object.keys(record.plans).map(Number) : [magicNumber(params.magic)]
  if (!everything && !record.plans[magics[0]]) throw new Error("That plan is not deployed on this machine.")

  const stopped = []
  for (const magic of magics) {
    if (!record.plans[magic].stopped) stopped.push(magic)
    record.plans[magic].stopped = true
    record.plans[magic].stopped_epoch ||= nowSeconds(now)
  }
  writeDeployed(dataDir, record)
  // The kill first: it stands even if the profile write after it fails.
  const limits = refreshLimits(dataDir, { now })
  const charts = writeProfile(dataDir, record)
  return { stopped, charts, limits, record }
}

// mt.limits: the server's limits for this account, as they stand now,
// taken at once instead of at the next deploy. `params` is what the server
// builds for the whole account: { account: {...}, plans: { <magic>:
// {...} } }. This is how "ask me first again", a lowered ceiling or the
// owner's kill reaches a terminal that is already running.
//
// Only plans deployed here take a section: one for a plan this machine
// never deployed is left out and named in `ignored`, so limits alone can
// never put a plan on a chart. A deployed plan the server did not send
// keeps the limits it had (`kept`). A plan stopped here stays stopped,
// whatever its section says: only a deploy starts a plan again.
//
// Everything is checked before anything is written. Nothing restarts: the
// guard reads limits.txt on its own.
export function limitsFiles(dataDir, params = {}, { now } = {}) {
  const given = params && typeof params === "object" ? params : {}
  const account = accountLimits(given.account_limits ?? given.account)
  const sent = given.plans && typeof given.plans === "object" && !Array.isArray(given.plans) ? given.plans : {}
  const record = readDeployed(dataDir)
  if (!record) return { updated: [], ignored: Object.keys(sent), kept: [], limits: null, written: null }

  const fresh = {}
  const ignored = []
  for (const [key, raw] of Object.entries(sent)) {
    const plan = /^\d+$/.test(key) && Object.hasOwn(record.plans, key) ? record.plans[key] : null
    if (!plan) {
      ignored.push(/^\d+$/.test(key) ? Number(key) : key)
      continue
    }
    fresh[key] = planLimits(raw, { symbols: plan.symbols })
  }

  record.account = account
  for (const [key, limits] of Object.entries(fresh)) record.plans[key].limits = limits
  writeDeployed(dataDir, record)
  const limits = refreshLimits(dataDir, { now })
  const byNumber = (a, b) => a - b
  return {
    updated: Object.keys(fresh).map(Number).sort(byNumber),
    ignored,
    kept: Object.keys(record.plans).filter((key) => !fresh[key]).map(Number).sort(byNumber),
    limits,
    // What limits.txt now says, as parsed back from the file itself.
    written: parseLimits(readText(dataDir, LIMITS_FILE))
  }
}

// A command for the bridge EA, checked and written. Only the two fixed
// actions exist, both of which take risk away.
export function writeCommand(dataDir, params = {}, { now } = {}) {
  const action = String(params.action ?? "")
  if (!BRIDGE_ACTIONS.includes(action)) throw new Error(`The bridge only takes these commands: ${BRIDGE_ACTIONS.join(", ")}.`)
  const magic = magicNumber(params.magic)
  const epoch = nowSeconds(now)
  const id = params.id === undefined || params.id === null ? `${action}_${magic}_${epoch}` : String(params.id)
  if (!COMMAND_ID.test(id)) throw new Error("A command id may only have letters, digits, dashes and underscores.")
  const file = `${COMMANDS_DIR}/${id}.json`
  const command = { schema: COMMAND_SCHEMA, id, action, magic, created_epoch: epoch, expires_epoch: epoch + COMMAND_TTL_S }
  writeText(dataDir, file, `${JSON.stringify(command)}\r\n`, "ascii")
  return { id, action, magic, path: file, expires_epoch: command.expires_epoch }
}

// What the terminal last said, parsed, with how old it is. `alive` is the
// bridge's own heartbeat being recent; a plan's heartbeat only moves when
// its chart gets a tick, so it is reported and not judged.
export function readState(dataDir, { now } = {}) {
  const text = readText(dataDir, STATE_FILE)
  const state = parseState(text)
  const record = readDeployed(dataDir)
  const limits = parseLimits(readText(dataDir, LIMITS_FILE))
  const epoch = nowSeconds(now)
  const age = state ? epoch - state.account.heartbeat_epoch : null
  return {
    alive: state !== null && age <= STATE_STALE_S,
    age_seconds: age,
    state,
    deployed: record
      ? Object.values(record.plans).sort((a, b) => a.magic - b.magic).map((plan) => ({
          magic: plan.magic, name: plan.name, expert: plan.expert, symbols: plan.symbols, period: plan.period,
          stopped: Boolean(plan.stopped), confirm: plan.limits.confirm === 1,
          limits_expire_epoch: limits?.plans[String(plan.magic)]?.expires_epoch ?? null
        }))
      : [],
    // False when a new order would be refused right now for want of fresh
    // limits, whatever else is true.
    limits_fresh: Boolean(limits) && Object.values(limits.plans).some((plan) => plan.expires_epoch > epoch)
  }
}
