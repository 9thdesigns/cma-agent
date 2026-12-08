// mt.test: the tester's start-up settings, the Strategy Tester report
// reader, and a backtest over several symbols on the mock terminal — plus
// the one promise the real drivers make, that a test only ever starts in
// the `tester` copy.
//
// Nothing here starts Wine or MetaTrader. The report fixture is hand-made
// in the layout MT4 writes (no real terminal was available); its figures
// are the guide's EURUSD reference row and stand for nobody's results.
//
// Run with: node --test test/mt_tester.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

// config.js reads CMA_AGENT_HOME when it is imported, so the sandbox exists
// first: nothing here may look at a real companion directory.
process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { testPlan, depositIni, DISCLAIMER } = await import("../src/mt/tester.js")
const { parseReport, decodeReport } = await import("../src/mt/report.js")
const { getDriver } = await import("../src/mt/driver.js")
const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { COMMANDS } = await import("../src/repos.js")
const { needsDisk } = await import("../src/runner.js")

const sandbox = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `cma-mt-${name}-`))
const mock = (root) => ({ env: { CMA_MT_DRIVER: "mock" }, root, hosted: false })
const FIXTURE = fileURLToPath(new URL("./fixtures/mt4_tester_report.htm", import.meta.url))

const EA = [
  "#property strict",
  "#include <cma_stats.mqh>",
  "int OnInit() { CmaStatsInit(); return(INIT_SUCCEEDED); }",
  "void OnDeinit(const int reason) { CmaStatsWrite(); }",
  "void OnTick() {",
  "   // RULE entry_ote",
  '   CmaStatsHit("entry_ote", CMA_STATS_SIGNAL_SEEN);',
  "   // RULE filter_spread",
  '   CmaStatsHit("filter_spread", CMA_STATS_BLOCKED_BY);',
  "}",
  ""
].join("\n")

const TEST = {
  expert: "ICT_OTE_EA", symbols: ["EURUSD", "GBPUSD"], period: "m15", spread: 20,
  from: "2026-10-01", to: "2026-12-01", deposit: 2000,
  inputs: { RewardRisk: 3, FixedLots: 0.1, RequireFVG: false, NewsTimes: "2026.10.02 15:30" }
}

test("the tester settings name the EA, one symbol and the dates, close the terminal and never show a chart", () => {
  const plan = testPlan(TEST)
  assert.deepEqual(plan.runs.map((run) => run.symbol), ["EURUSD", "GBPUSD"])
  assert.equal(plan.runs[0].iniText, [
    "TestExpert=ICT_OTE_EA",
    "TestExpertParameters=ICT_OTE_EA.set",
    "TestSymbol=EURUSD",
    "TestPeriod=M15",
    "TestModel=0",
    "TestSpread=20",
    "TestOptimization=false",
    "TestDateEnable=true",
    "TestFromDate=2026.10.01",
    "TestToDate=2026.12.01",
    "TestReport=reports\\cma\\ICT_OTE_EA_EURUSD",
    "TestReplaceReport=true",
    "TestShutdownTerminal=true",
    "TestVisualEnable=false",
    ""
  ].join("\r\n"))
  assert.match(plan.runs[1].iniText, /TestSymbol=GBPUSD\r\n/)
  assert.match(plan.runs[1].iniText, /TestReport=reports\\cma\\ICT_OTE_EA_GBPUSD\r\n/)
  assert.equal(plan.setText, "RewardRisk=3\r\nFixedLots=0.1\r\nRequireFVG=false\r\nNewsTimes=2026.10.02 15:30\r\n")
  assert.equal(plan.timeoutMs, 600_000)

  // No dates, no inputs, no spread: those lines are left out, not guessed.
  const bare = testPlan({ expert: "MQL4/Experts/Plan12.mq4", symbol: "EURUSD.r", period: "H1", model: "open_prices", timeout_seconds: 60 })
  assert.match(bare.runs[0].iniText, /^TestExpert=Plan12\r\nTestSymbol=EURUSD\.r\r\nTestPeriod=H1\r\nTestModel=2\r\nTestOptimization=false\r\nTestDateEnable=false\r\nTestReport=reports\\cma\\Plan12_EURUSD_r\r\n/)
  assert.equal(bare.setFile, null)
  assert.equal(bare.timeoutMs, 60_000)

  // A backtest cannot be pointed at the copy that trades, and nothing can
  // smuggle a second setting in.
  assert.throws(() => testPlan({ ...TEST, copy: "trade" }), /never in the one that trades/)
  assert.throws(() => testPlan({ ...TEST, symbols: ["EURUSD\r\nTestShutdownTerminal=false"] }), /symbol may only have/)
  assert.throws(() => testPlan({ ...TEST, expert: "..\\..\\evil" }), /by name/)
  assert.throws(() => testPlan({ ...TEST, inputs: { Note: "x\nTestExpert=Other" } }), /line break/)
  assert.throws(() => testPlan({ ...TEST, period: "M2" }), /period must be one of/)
  assert.throws(() => testPlan({ ...TEST, from: "2026-02-30" }), /real date/)
  assert.throws(() => testPlan({ ...TEST, to: undefined }), /both a from and a to/)
  assert.throws(() => testPlan({ ...TEST, from: "2026-12-01", to: "2026-10-01" }), /before its to date/)
  assert.throws(() => testPlan({ ...TEST, model: 3 }), /test model/)
  assert.throws(() => testPlan({ ...TEST, spread: 2.5 }), /whole number/)
  assert.throws(() => testPlan({ ...TEST, timeout_seconds: 5 }), /timeout/)
  assert.throws(() => testPlan({ ...TEST, symbols: [] }), /At least one symbol/)

  // The starting balance goes in the tester's own file, the rest of it kept.
  assert.equal(depositIni("", { deposit: 2000, currency: "USD" }), "[common]\r\ncurrency=USD\r\ndeposit=2000\r\n")
  assert.equal(
    depositIni("[common]\r\npositions=2\r\ndeposit=10000\r\ncurrency=USD\r\n[limits]\r\nbalance_enable=0\r\n", { deposit: 2000, currency: null }),
    "[common]\r\npositions=2\r\ndeposit=2000\r\ncurrency=USD\r\n[limits]\r\nbalance_enable=0\r\n"
  )
})

test("the report reader takes the figures out of a Strategy Tester report", () => {
  const bytes = fs.readFileSync(FIXTURE)
  // The file is windows-1252, as MT4 writes it: not valid UTF-8.
  assert.ok(bytes.includes(0x96))
  assert.ok(decodeReport(bytes).includes("–"))

  assert.deepEqual(parseReport(bytes), {
    title: "Strategy Tester: ICT_OTE_EA",
    mock: false,
    expert: "ICT_OTE_EA",
    symbol: "EURUSD",
    period: "M15",
    from: "2026.10.01",
    to: "2026.12.05",
    model: "Every tick (the most precise method based on all available least timeframes)",
    parameters: "SwingStrength=3; LookbackBars=300; TrendEMAPeriod=50; EntryFib=0.62; OTEDeepFib=0.79; RequireFVG=false; MinLegPips=15; SLBufferPips=2; RewardRisk=3; FixedLots=0.1; MaxRiskPercent=15; MaxTradesPerDay=3; MaxSpreadPips=3; MagicNumber=70500;",
    bars_in_test: 5263,
    ticks_modelled: 2893546,
    modelling_quality_pct: 90,
    mismatched_charts_errors: 0,
    initial_deposit: 2000,
    spread: 20,
    net_profit: 430.12,
    gross_profit: 647.35,
    gross_loss: -217.23,
    profit_factor: 2.98,
    expected_payoff: 13.44,
    absolute_drawdown: 21.4,
    max_drawdown: 64.8,
    max_drawdown_pct: 2.9,
    relative_drawdown: 64.8,
    relative_drawdown_pct: 2.9,
    trades: 32,
    short_trades: 14,
    short_won_pct: 42.86,
    long_trades: 18,
    long_won_pct: 38.89,
    winning_trades: 13,
    win_rate_pct: 40.63,
    losing_trades: 19,
    loss_rate_pct: 59.38,
    largest_win: 60,
    largest_loss: -20.6,
    average_win: 49.8,
    average_loss: -11.43,
    max_consecutive_wins: 3,
    max_consecutive_losses: 4,
    equity_curve: [2000, 2036]
  })

  // No losing trade: MT4 leaves the profit factor blank, and so do we.
  const noLosses = decodeReport(bytes).replace("<td align=right>2.98</td>", "<td align=right></td>")
  assert.equal(parseReport(noLosses).profit_factor, null)
  // Some other page is not a report.
  assert.equal(parseReport("<html><body><table><tr><td>Hello</td><td>1</td></tr></table></body></html>"), null)
  assert.equal(parseReport(""), null)
})

test("a mock backtest over two symbols gives each its own figures, report and rule counters, and says it is a mock", async () => {
  const overrides = mock(sandbox("mock-test"))
  const tester = path.join(overrides.root, "mock", "tester")
  const trade = path.join(overrides.root, "mock", "trade")

  await assert.rejects(MT_COMMANDS["mt.test"](TEST, overrides), /not installed/)
  await MT_COMMANDS["mt.install"]({}, overrides)
  await assert.rejects(MT_COMMANDS["mt.test"](TEST, overrides), /not been compiled in the tester copy/)

  await MT_COMMANDS["mt.write"]({ copy: "tester", path: "MQL4/Experts/ICT_OTE_EA.mq4", content: EA }, overrides)
  const compiled = await MT_COMMANDS["mt.compile"]({ copy: "tester", path: "MQL4/Experts/ICT_OTE_EA.mq4" }, overrides)
  assert.equal(compiled.ok, true)
  // The compile put CMA's own header where `#include <cma_stats.mqh>` finds it.
  const header = fs.readFileSync(path.join(tester, "MQL4", "Include", "cma_stats.mqh"), "utf8")
  for (const name of ["CmaStatsInit", "CmaStatsHit", "CmaStatsWrite", "signal_seen", "blocked_by", "entered", "exited_by", "stats.json"]) {
    assert.ok(header.includes(name), name)
  }

  const tradeBefore = fs.readdirSync(trade, { recursive: true }).sort()
  const answer = await MT_COMMANDS["mt.test"](TEST, overrides)

  assert.deepEqual([answer.ok, answer.mock, answer.driver, answer.label, answer.copy], [true, true, "mock", "Mock backtest", "tester"])
  assert.equal(answer.disclaimer, DISCLAIMER)
  assert.equal(answer.inputs_file, "tester/ICT_OTE_EA.set")
  assert.equal(fs.readFileSync(path.join(tester, "tester", "ICT_OTE_EA.set"), "ascii"), "RewardRisk=3\r\nFixedLots=0.1\r\nRequireFVG=false\r\nNewsTimes=2026.10.02 15:30\r\n")
  assert.match(fs.readFileSync(path.join(tester, "config", "cma_test_GBPUSD.ini"), "ascii"), /TestSymbol=GBPUSD\r\n[\s\S]*TestShutdownTerminal=true\r\n/)
  assert.match(fs.readFileSync(path.join(tester, "tester", "ICT_OTE_EA.ini"), "ascii"), /deposit=2000/)

  assert.deepEqual(answer.results.map((result) => result.symbol), ["EURUSD", "GBPUSD"])
  for (const result of answer.results) {
    assert.deepEqual([result.ok, result.mock, result.label, result.timed_out, result.error], [true, true, "Mock backtest", false, null])
    assert.equal(result.report, `reports/cma/ICT_OTE_EA_${result.symbol}.htm`)

    // The headline figures are the ones read back out of the saved report.
    const saved = fs.readFileSync(path.join(tester, ...result.report.split("/")))
    assert.match(saved.toString("latin1"), /<title>Strategy Tester: Mock backtest - ICT_OTE_EA<\/title>/)
    const read = parseReport(saved)
    assert.deepEqual(read, result.metrics)
    assert.deepEqual([read.mock, read.symbol, read.period, read.expert, read.initial_deposit, read.spread], [true, result.symbol, "M15", "ICT_OTE_EA", 2000, 20])
    assert.deepEqual(
      [result.trades, result.profit_factor, result.net_profit, result.max_drawdown, result.max_drawdown_pct, result.win_rate_pct],
      [read.trades, read.profit_factor, read.net_profit, read.max_drawdown, read.max_drawdown_pct, read.win_rate_pct]
    )
    for (const figure of [result.trades, result.profit_factor, result.net_profit, result.max_drawdown, result.max_drawdown_pct, result.win_rate_pct]) {
      assert.equal(typeof figure, "number")
    }
    // The figures hang together like a real report's.
    assert.ok(result.trades > 0)
    assert.equal(read.winning_trades + read.losing_trades, read.trades)
    assert.equal(read.short_trades + read.long_trades, read.trades)
    assert.ok(Math.abs(read.gross_profit + read.gross_loss - read.net_profit) < 0.011)
    assert.ok(Math.abs(read.gross_profit / -read.gross_loss - read.profit_factor) < 0.006)

    // stats.json: a counter set for every rule the EA names.
    assert.deepEqual([result.stats.schema, result.stats.mock, result.stats.symbol], ["cma.stats/1", true, result.symbol])
    assert.deepEqual(Object.keys(result.stats.rules), ["entry_ote", "filter_spread"])
    for (const counters of Object.values(result.stats.rules)) {
      assert.deepEqual(Object.keys(counters), ["signal_seen", "blocked_by", "entered", "exited_by"])
      assert.equal(counters.entered, result.trades)
      assert.ok(counters.signal_seen >= counters.entered)
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tester, ...result.stats_path.split("/")), "utf8")), result.stats)
    assert.match(result.log, /Mock backtest: ICT_OTE_EA/)
  }
  // The last run's counters are where the EA writes them.
  assert.equal(JSON.parse(fs.readFileSync(path.join(tester, "MQL4", "Files", "cma", "stats.json"), "utf8")).symbol, "GBPUSD")

  // Seeded by symbol, dates and inputs: the same call gives the same
  // answer, and each of the three changes it.
  const [eurusd, gbpusd] = answer.results
  assert.notDeepEqual(eurusd.metrics.net_profit, gbpusd.metrics.net_profit)
  const figures = (result) => ({ ...result.metrics, stats: result.stats })
  const again = await MT_COMMANDS["mt.test"](TEST, overrides)
  assert.deepEqual(again.results.map(figures), answer.results.map(figures))
  const otherDates = await MT_COMMANDS["mt.test"]({ ...TEST, symbols: "EURUSD", from: "2026-08-01" }, overrides)
  const otherInputs = await MT_COMMANDS["mt.test"]({ ...TEST, symbols: "EURUSD", inputs: { ...TEST.inputs, RewardRisk: 2 } }, overrides)
  assert.notEqual(otherDates.results[0].trades, eurusd.trades)
  assert.notDeepEqual(figures(otherInputs.results[0]), figures(eurusd))

  // Nothing was written into the copy that trades.
  assert.deepEqual(fs.readdirSync(trade, { recursive: true }).sort(), tradeBefore)
  assert.ok(!fs.existsSync(path.join(trade, "reports")))
})

test("a real driver starts terminal.exe /portable in the tester copy only, on a clock, and reports a run that left no report", async () => {
  const root = sandbox("wine-root")
  const home = sandbox("wine-home")
  const calls = []
  let behave = () => {}
  const overrides = {
    env: { PATH: "", CMA_MT_WINE: "/opt/wine/bin/wine", DISPLAY: ":0" }, platform: "linux", home, root, hosted: true,
    run: async (command, args, options) => {
      calls.push({ command, args, options })
      return behave(args) || { code: 0, output: "", timedOut: false, spawnError: null }
    },
    fetchImpl: async () => { throw new Error("a test must never download") }
  }
  const driver = getDriver(overrides)
  const params = { ...TEST, timeout_seconds: 120 }

  // Only a trade copy on the machine: the test is refused, never run there.
  const trade = path.join(root, "trade")
  fs.mkdirSync(path.join(trade, "MQL4", "Experts"), { recursive: true })
  for (const exe of ["terminal.exe", "metaeditor.exe"]) fs.writeFileSync(path.join(trade, exe), "")
  fs.writeFileSync(path.join(trade, "MQL4", "Experts", "ICT_OTE_EA.ex4"), "ex4")
  await assert.rejects(driver.test(params), /backtest copy of MetaTrader is not on this machine/)
  await assert.rejects(driver.test({ ...params, copy: "trade" }), /backtest copy|never in the one that trades/)
  assert.equal(calls.length, 0)

  const tester = path.join(root, "tester")
  fs.mkdirSync(path.join(tester, "MQL4", "Experts"), { recursive: true })
  fs.mkdirSync(path.join(tester, "tester", "logs"), { recursive: true })
  for (const exe of ["terminal.exe", "metaeditor.exe"]) fs.writeFileSync(path.join(tester, exe), "")
  fs.writeFileSync(path.join(tester, "MQL4", "Experts", "ICT_OTE_EA.ex4"), "ex4")
  await assert.rejects(driver.test({ ...params, copy: "trade" }), /never in the one that trades/)

  // EURUSD: the terminal "runs", saves the fixture as its report, writes the
  // EA's counters under tester/files and a line in the tester log.
  // GBPUSD: it hangs and is stopped at the clock.
  behave = (args) => {
    if (!args.at(-1).includes("EURUSD")) return { code: null, output: "", timedOut: true, spawnError: null }
    fs.copyFileSync(FIXTURE, path.join(tester, "reports", "cma", "ICT_OTE_EA_EURUSD.htm"))
    fs.mkdirSync(path.join(tester, "tester", "files", "cma"), { recursive: true })
    fs.writeFileSync(path.join(tester, "tester", "files", "cma", "stats.json"), '{"schema":"cma.stats/1","rules":{"entry_ote":{"signal_seen":41,"entered":32}}}\r\n')
    fs.writeFileSync(path.join(tester, "tester", "logs", "20261206.log"), "0\t10:00:01.000\tICT_OTE_EA EURUSD,M15: removed\r\n", "ascii")
  }
  const answer = await driver.test(params)

  assert.equal(calls.length, 2)
  for (const [index, symbol] of ["EURUSD", "GBPUSD"].entries()) {
    assert.equal(calls[index].command, "/opt/wine/bin/wine")
    assert.deepEqual(calls[index].args, ["terminal.exe", "/portable", `config\\cma_test_${symbol}.ini`])
    assert.equal(calls[index].options.cwd, tester)
    assert.equal(calls[index].options.timeoutMs, 120_000)
  }
  assert.equal(answer.ok, false)
  const [eurusd, gbpusd] = answer.results
  assert.deepEqual([eurusd.ok, eurusd.mock, eurusd.label, eurusd.trades, eurusd.profit_factor, eurusd.net_profit, eurusd.max_drawdown, eurusd.max_drawdown_pct, eurusd.win_rate_pct],
    [true, false, null, 32, 2.98, 430.12, 64.8, 2.9, 40.63])
  assert.deepEqual(eurusd.stats.rules, { entry_ote: { signal_seen: 41, entered: 32 } })
  assert.match(eurusd.log, /ICT_OTE_EA EURUSD,M15/)
  // The hung run has no figures, and EURUSD's counters do not answer for it.
  assert.deepEqual([gbpusd.ok, gbpusd.timed_out, gbpusd.trades, gbpusd.metrics, gbpusd.report, gbpusd.stats], [false, true, null, null, null, null])
  assert.match(gbpusd.error, /did not finish in 120 seconds/)

  // The terminal closes without a report (unknown symbol, no history).
  behave = () => {}
  const empty = await driver.test({ ...params, symbols: ["EURUSD"] })
  assert.deepEqual([empty.ok, empty.results[0].ok, empty.results[0].timed_out, empty.results[0].metrics], [false, false, false, null])
  assert.match(empty.results[0].error, /without saving a report/)

  // Not one file landed in the copy that trades.
  assert.deepEqual(fs.readdirSync(trade, { recursive: true }).sort(), ["MQL4", "MQL4/Experts", "MQL4/Experts/ICT_OTE_EA.ex4", "metaeditor.exe", "terminal.exe"])
})

test("mt.test is in the job dispatch and waits for disk room", () => {
  assert.equal(typeof COMMANDS["mt.test"], "function")
  assert.equal(needsDisk("mt.test"), true)
})
