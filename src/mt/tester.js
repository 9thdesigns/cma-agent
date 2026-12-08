// mt.test: one Strategy Tester run per symbol, one after the other.
//
// A plan spans pairs (the ICT OTE guide runs EURUSD and GBPUSD), and one
// terminal runs one test at a time, so a call names several symbols and
// gets one result for each.
//
// Every run happens in the `tester` copy of the terminal and nowhere else.
// A test ends with TestShutdownTerminal=true, which closes the terminal and
// stops every EA on it; started in the copy that trades, a backtest would
// take the person's live plans down with it. There is no parameter that
// points a test at another copy.
//
// What a run leaves in the tester copy's folder:
//   tester/<Expert>.set                    the inputs, as given
//   config/cma_test_<SYMBOL>.ini           the start-up settings of the run
//   reports/cma/<Expert>_<SYMBOL>.htm      the tester's own report
//   reports/cma/<Expert>_<SYMBOL>.stats.json   that run's per-rule counters
//
// UNVERIFIED on a real terminal (docs/mt4-spikes.md, question 6). The
// setting names are the documented ones; where the report and the counters
// land, and the deposit file, are MT4's usual behaviour and nothing more.

import fs from "node:fs"
import path from "node:path"

import { buildIni } from "./ini.js"
import { capText } from "./output.js"
import { MOCK_LABEL, parseReport } from "./report.js"

export const DEFAULT_TEST_TIMEOUT_S = 600
const MIN_TEST_TIMEOUT_S = 30
const MAX_TEST_TIMEOUT_S = 3600
const MAX_SYMBOLS = 10
const MAX_INPUTS = 200
const LOG_TAIL_CHARS = 4000

export const DISCLAIMER = "Not financial advice. Past results do not predict future results."
export const PERIODS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MN"]
// TestModel: 0 every tick, 1 control points, 2 open prices only.
const MODELS = { every_tick: 0, control_points: 1, open_prices: 2 }
const REPORT_DIR = "reports/cma"
// Where an EA's FileOpen lands: under tester/files in the tester, under
// MQL4/Files on a chart (and for the mock, which has no tester of its own).
const STATS_FILES = ["tester/files/cma/stats.json", "MQL4/Files/cma/stats.json"]

const EXPERT = /^[A-Za-z0-9_-]{1,64}$/
// Brokers add suffixes and prefixes: EURUSD.r, EURUSDm, #EURUSD, EURUSD+.
const SYMBOL = /^[A-Za-z0-9._#+-]{1,32}$/

function expertName(value) {
  const name = String(value ?? "").trim().replace(/^MQL4[\\/]Experts[\\/]/i, "").replace(/\.(mq4|ex4)$/i, "")
  if (!EXPERT.test(name)) throw new Error("The EA to test is needed by name (letters, digits, dashes and underscores), as it sits in MQL4/Experts.")
  return name
}

function symbolList(params) {
  const given = Array.isArray(params.symbols) ? params.symbols : [params.symbols ?? params.symbol]
  const symbols = [...new Set(given.filter((value) => value !== undefined && value !== null).map((value) => String(value).trim()))]
  if (symbols.length === 0) throw new Error("At least one symbol to test is needed.")
  if (symbols.length > MAX_SYMBOLS) throw new Error(`At most ${MAX_SYMBOLS} symbols can be tested in one go.`)
  for (const symbol of symbols) {
    if (!SYMBOL.test(symbol)) throw new Error("A symbol may only have letters, digits and . _ # + - in its name.")
  }
  return symbols
}

// "2026-10-01" or "2026.10.01" in, MT4's "2026.10.01" out.
function testDate(value, which) {
  const match = /^(\d{4})[-.](\d{2})[-.](\d{2})$/.exec(String(value).trim())
  const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]))
  if (!date || date.getUTCMonth() !== +match[2] - 1 || date.getUTCDate() !== +match[3]) {
    throw new Error(`The ${which} date of the test must be a real date written as 2026-10-01.`)
  }
  return `${match[1]}.${match[2]}.${match[3]}`
}

function testModel(value) {
  if (value === undefined || value === null || value === "") return 0
  const model = typeof value === "string" && value in MODELS ? MODELS[value] : Number(value)
  if (![0, 1, 2].includes(model)) throw new Error("The test model must be 0 (every tick), 1 (control points) or 2 (open prices).")
  return model
}

function numberIn(value, name, min, max, { whole = false } = {}) {
  if (value === undefined || value === null || value === "") return null
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max || (whole && !Number.isInteger(number))) {
    throw new Error(`The ${name} must be a ${whole ? "whole " : ""}number from ${min} to ${max}.`)
  }
  return number
}

// A file name for the symbol: "EURUSD.r" and "#EURUSD" both have characters
// that mean something on a command line or in a path.
function fileTags(symbols) {
  const used = new Set()
  return symbols.map((symbol, index) => {
    let tag = symbol.replace(/[^A-Za-z0-9_-]/g, "_")
    if (used.has(tag)) tag = `${tag}_${index + 1}`
    used.add(tag)
    return tag
  })
}

// Everything a call asked for, checked, with the files each run will use.
// Throws a plain sentence for anything that is not a test we can start.
export function testPlan(params = {}) {
  if (params.copy !== undefined && params.copy !== null && params.copy !== "" && params.copy !== "tester") {
    throw new Error("A backtest only ever runs in the tester copy of MetaTrader, never in the one that trades.")
  }
  const expert = expertName(params.expert)
  const symbols = symbolList(params)
  const period = String(params.period ?? "").trim().toUpperCase()
  if (!PERIODS.includes(period)) throw new Error(`The test period must be one of: ${PERIODS.join(", ")}.`)

  const hasFrom = params.from !== undefined && params.from !== null && params.from !== ""
  const hasTo = params.to !== undefined && params.to !== null && params.to !== ""
  if (hasFrom !== hasTo) throw new Error("A test over dates needs both a from and a to date.")
  const from = hasFrom ? testDate(params.from, "from") : null
  const to = hasTo ? testDate(params.to, "to") : null
  if (from && from >= to) throw new Error("The test's from date must be before its to date.")

  const inputs = params.inputs ?? {}
  if (typeof inputs !== "object" || Array.isArray(inputs)) throw new Error("The EA's inputs must be a list of names and values.")
  if (Object.keys(inputs).length > MAX_INPUTS) throw new Error(`At most ${MAX_INPUTS} inputs can be set.`)

  const deposit = numberIn(params.deposit, "deposit", 1, 1_000_000_000)
  const currency = params.currency === undefined || params.currency === null || params.currency === "" ? null : String(params.currency).trim().toUpperCase()
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new Error("The deposit currency must be three letters, like USD.")
  const seconds = numberIn(params.timeout_seconds, "timeout (in seconds)", MIN_TEST_TIMEOUT_S, MAX_TEST_TIMEOUT_S) ?? DEFAULT_TEST_TIMEOUT_S

  const tags = fileTags(symbols)
  const plan = {
    expert, symbols, period, from, to, inputs, deposit, currency,
    model: testModel(params.model),
    spread: numberIn(params.spread, "spread (in points)", 0, 10_000, { whole: true }),
    timeoutMs: Math.round(seconds * 1000),
    setFile: Object.keys(inputs).length ? `tester/${expert}.set` : null,
    runs: symbols.map((symbol, index) => ({
      symbol,
      ini: `config/cma_test_${tags[index]}.ini`,
      report: `${REPORT_DIR}/${expert}_${tags[index]}.htm`,
      stats: `${REPORT_DIR}/${expert}_${tags[index]}.stats.json`
    }))
  }
  // Built now so that a refused input stops the call before anything runs.
  plan.setText = buildIni({ "": inputs })
  for (const run of plan.runs) run.iniText = testerIni(plan, run)
  return plan
}

// The start-up settings of one run (brief, section 7). MT4 adds ".htm" to
// the report's name itself, and reads the inputs file from its tester
// folder by bare name.
export function testerIni(plan, run) {
  return buildIni({
    "": {
      TestExpert: plan.expert,
      TestExpertParameters: plan.setFile ? path.posix.basename(plan.setFile) : null,
      TestSymbol: run.symbol,
      TestPeriod: plan.period,
      TestModel: plan.model,
      TestSpread: plan.spread,
      TestOptimization: false,
      TestDateEnable: Boolean(plan.from),
      TestFromDate: plan.from,
      TestToDate: plan.to,
      TestReport: run.report.replace(/\.htm$/, "").split("/").join("\\"),
      TestReplaceReport: true,
      TestShutdownTerminal: true,
      TestVisualEnable: false
    }
  })
}

const inData = (dataDir, relative) => path.join(dataDir, ...relative.split("/"))

function writeText(dataDir, relative, text) {
  const target = inData(dataDir, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, "ascii")
}

// The starting balance is not a start-up setting: the tester keeps it in
// tester/<Expert>.ini, [common] deposit= and currency=. Those two lines are
// set and the rest of the file is left as the terminal wrote it.
export function depositIni(existing, { deposit, currency }) {
  const wanted = { deposit, currency }
  const lines = String(existing || "").split(/\r?\n/)
  while (lines.length && lines[lines.length - 1] === "") lines.pop()
  let start = lines.findIndex((line) => line.trim().toLowerCase() === "[common]")
  if (start === -1) {
    lines.unshift("[common]")
    start = 0
  }
  let end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line))
  if (end === -1) end = lines.length
  for (const [key, value] of Object.entries(wanted)) {
    if (value === null || value === undefined) continue
    const at = lines.findIndex((line, index) => index > start && index < end && line.toLowerCase().startsWith(`${key}=`))
    if (at === -1) {
      lines.splice(start + 1, 0, `${key}=${value}`)
      end += 1
    } else {
      lines[at] = `${key}=${value}`
    }
  }
  return `${lines.join("\r\n")}\r\n`
}

function readStats(dataDir) {
  for (const relative of STATS_FILES) {
    try {
      const parsed = JSON.parse(fs.readFileSync(inData(dataDir, relative), "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {
      // Not written, or cut short: the same thing to the caller.
    }
  }
  return null
}

// The end of the newest tester log. Plain ASCII, unlike the compile log.
function testerLogTail(dataDir, since) {
  const dir = inData(dataDir, "tester/logs")
  try {
    const newest = fs.readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".log"))
      .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
      .filter((file) => file.at >= since - 2000)
      .sort((a, b) => b.at - a.at)[0]
    if (!newest) return null
    const text = fs.readFileSync(path.join(dir, newest.name), "latin1")
    return capText(text.slice(-LOG_TAIL_CHARS), LOG_TAIL_CHARS)
  } catch {
    return null
  }
}

// What is left from an earlier run of the same test must not answer for
// this one.
function clearRun(dataDir, run) {
  const stale = [run.report, run.report.replace(/\.htm$/, ".gif"), run.stats, ...STATS_FILES]
  for (const relative of stale) fs.rmSync(inData(dataDir, relative), { force: true })
}

function readRun(dataDir, plan, run, { mock, startedAt, timedOut = false, detail = null }) {
  let metrics = null
  try {
    metrics = parseReport(fs.readFileSync(inData(dataDir, run.report)))
  } catch {
    // No report: the test did not finish.
  }
  const stats = readStats(dataDir)
  // Kept beside the report: the next symbol's run overwrites stats.json.
  if (stats) writeText(dataDir, run.stats, `${JSON.stringify(stats)}\n`)

  const ok = Boolean(metrics) && !timedOut
  let error = null
  if (timedOut) error = `The backtest did not finish in ${Math.round(plan.timeoutMs / 1000)} seconds and was stopped.`
  else if (!metrics) error = "MetaTrader closed without saving a report. The test did not run: check the tester log, the symbol's name and that there is price history for these dates."

  return {
    symbol: run.symbol,
    ok,
    mock,
    label: mock ? MOCK_LABEL : null,
    // The figures a backtest card leads with; everything read is in `metrics`.
    trades: metrics?.trades ?? null,
    profit_factor: metrics?.profit_factor ?? null,
    net_profit: metrics?.net_profit ?? null,
    max_drawdown: metrics?.max_drawdown ?? null,
    max_drawdown_pct: metrics?.max_drawdown_pct ?? null,
    win_rate_pct: metrics?.win_rate_pct ?? null,
    metrics,
    report: metrics ? run.report : null,
    stats,
    stats_path: stats ? run.stats : null,
    timed_out: timedOut,
    error,
    detail: detail ? capText(detail, 2000) : null,
    log: testerLogTail(dataDir, startedAt)
  }
}

// One test at a time per terminal folder: a second terminal.exe started in
// the same folder would hand over to the first and exit.
const running = new Set()

// Runs the plan in `dataDir` (the tester copy; the driver has already made
// sure of that). `runOne(run, plan)` starts one test and resolves when it is
// over, with { timedOut, detail } or nothing.
export async function runTests(dataDir, params, { mock, runOne }) {
  const plan = testPlan(params)
  const ex4 = `MQL4/Experts/${plan.expert}.ex4`
  if (!fs.existsSync(inData(dataDir, ex4))) {
    throw new Error(`${plan.expert} has not been compiled in the tester copy yet. Write it and compile it there first (copy: "tester").`)
  }
  if (running.has(dataDir)) throw new Error("A backtest is already running on this machine. Wait for it to finish.")
  running.add(dataDir)
  try {
    if (plan.setFile) writeText(dataDir, plan.setFile, plan.setText)
    if (plan.deposit !== null || plan.currency !== null) {
      const file = `tester/${plan.expert}.ini`
      let existing = ""
      try {
        existing = fs.readFileSync(inData(dataDir, file), "latin1")
      } catch {
        // The terminal has not tested this EA before.
      }
      writeText(dataDir, file, depositIni(existing, plan))
    }

    const results = []
    for (const run of plan.runs) {
      clearRun(dataDir, run)
      fs.mkdirSync(inData(dataDir, REPORT_DIR), { recursive: true })
      writeText(dataDir, run.ini, run.iniText)
      const startedAt = Date.now()
      const outcome = (await runOne(run, plan)) || {}
      results.push(readRun(dataDir, plan, run, { mock, startedAt, timedOut: Boolean(outcome.timedOut), detail: outcome.detail }))
    }

    return {
      ok: results.every((result) => result.ok),
      label: mock ? MOCK_LABEL : null,
      copy: "tester",
      expert: plan.expert,
      symbols: plan.symbols,
      period: plan.period,
      model: plan.model,
      spread: plan.spread,
      from: plan.from,
      to: plan.to,
      deposit: plan.deposit,
      inputs_file: plan.setFile,
      timeout_seconds: Math.round(plan.timeoutMs / 1000),
      results,
      disclaimer: DISCLAIMER
    }
  } finally {
    running.delete(dataDir)
  }
}

