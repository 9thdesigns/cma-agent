// ICT_OTE_EA.mq4 against its acceptance spec, the build guide's section 3
// (docs/mt4/ict-ote-build-guide.md). The file was rebuilt from the guide,
// so this checks what can be checked without a terminal: the mock compile,
// the guide's input table, the rule markers of the ICT OTE rule set, that
// no order call goes around the guard, and that both bugs the guide lists
// are avoided the way it says.
//
// It is a reading of the source text. Nothing here proves the EA trades
// correctly: that needs a real MetaEditor and Strategy Tester.
//
// Run with: node --test test/mt_ict_ote_ea.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

// config.js reads CMA_AGENT_HOME when it is imported, so the sandbox exists
// first: nothing here may look at a real companion directory.
process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { getDriver } = await import("../src/mt/driver.js")
const { MQL4_SOURCE_DIR } = await import("../src/mt/includes.js")
const { ruleIdsIn } = await import("../src/mt/mock_backtest.js")

const SOURCE = fs.readFileSync(path.join(MQL4_SOURCE_DIR, "ICT_OTE_EA.mq4"), "utf8")
const RULES = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../test/fixtures/mt_plans/ict_ote.json", import.meta.url)), "utf8"))

// The source with comments and string contents taken out, so a word in a
// comment is never mistaken for code.
const CODE = SOURCE
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
  .replace(/\/\/[^\n]*/g, "")

// One function's body, from its name to the next function at column 0.
const body = (name) => {
  const start = SOURCE.search(new RegExp(`^[A-Za-z]+ ${name}\\(`, "m"))
  assert.ok(start >= 0, `${name} is missing`)
  const rest = SOURCE.slice(start)
  const end = rest.search(/\n}\n/)
  return rest.slice(0, end)
}

// The guide's section 3 table: input, type, default as written in MQL4.
const INPUTS = [
  ["SignalTF", "ENUM_TIMEFRAMES", "PERIOD_M15"],
  ["SwingStrength", "int", "3"],
  ["LookbackBars", "int", "300"],
  ["TrendEMAPeriod", "int", "50"],
  ["EntryFib", "double", "0.62"],
  ["OTEDeepFib", "double", "0.79"],
  ["RequireFVG", "bool", "false"],
  ["MinLegPips", "double", "15"],
  ["SLBufferPips", "double", "2"],
  ["RewardRisk", "double", "3"],
  ["FixedLots", "double", "0.10"],
  ["MaxRiskPercent", "double", "15"],
  ["MaxTradesPerDay", "int", "3"],
  ["MaxSpreadPips", "double", "3"],
  ["UseEarlyExit", "bool", "true"],
  ["EarlyExitAtPct", "double", "75"],
  ["StallBars", "int", "3"],
  ["TradeLondon", "bool", "true"],
  ["LondonStartHour", "int", "10"],
  ["LondonEndHour", "int", "19"],
  ["TradeNewYork", "bool", "true"],
  ["NewYorkStartHour", "int", "15"],
  ["NewYorkEndHour", "int", "23"],
  ["NoFridays", "bool", "true"],
  ["NewsTimes", "string", '""'],
  ["NewsMinutesBefore", "int", "30"],
  ["NewsMinutesAfter", "int", "30"],
  ["MagicNumber", "int", "70500"],
  ["SlippagePips", "double", "1"]
]

test("the mock compiler takes the file, with the guard and the counters included", async () => {
  const driver = getDriver({ env: { CMA_MT_DRIVER: "mock" }, root: fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-ote-")) })
  await driver.install({})
  await driver.write({ path: "MQL4/Experts/ICT_OTE_EA.mq4", content: SOURCE })
  const answer = await driver.compile({ path: "MQL4/Experts/ICT_OTE_EA.mq4" })
  assert.equal(answer.ok, true, JSON.stringify(answer.messages))
  assert.equal(answer.errors, 0)

  assert.match(CODE, /^#property strict$/m)
  const includes = [...CODE.matchAll(/^#include\s*<([^>]*)>/gm)].map((match) => match[1])
  assert.deepEqual(includes, ["cma_guard.mqh", "cma_stats.mqh"])
  for (const call of ["CmaInit(MagicNumber)", "CmaStatsInit()", "CmaStatsWrite()", "CmaHeartbeat()"]) assert.ok(CODE.includes(call), call)
})

test("every input of the guide's table is an input with the guide's default", () => {
  const declared = new Map()
  for (const match of CODE.matchAll(/^(?:input|extern)\s+(\w+)\s+(\w+)\s*=\s*([^;]*?)\s*;/gm)) declared.set(match[2], [match[1], match[3]])
  // CODE has string contents blanked, so "" is what an empty default reads as.
  for (const [name, type, value] of INPUTS) assert.deepEqual(declared.get(name), [type, value], name)
  // Nothing beyond the table: a generator has exactly these to fill.
  assert.deepEqual([...declared.keys()].sort(), INPUTS.map(([name]) => name).sort())
  assert.equal(RULES.magic, 70500)
})

test("every executable rule of the ICT OTE rule set has a RULE marker and is counted where it acts", () => {
  const ids = ["sessions", "entries", "filters", "exits", "sizing", "management"]
    .flatMap((section) => RULES[section]).filter((rule) => rule.support === "executable").map((rule) => rule.id)
  assert.equal(ids.length, 14)
  const marked = [...SOURCE.matchAll(/^\s*\/\/ RULE ([a-z_]+)$/gm)].map((match) => match[1])
  for (const id of ids) assert.ok(marked.includes(id), `// RULE ${id}`)
  // No marker or counter for a rule the plan does not have.
  for (const id of ruleIdsIn(SOURCE)) assert.ok(ids.includes(id), `unknown rule id ${id}`)
  // Slippage has nothing to count: it is only the number handed to the guard.
  const counted = [...SOURCE.matchAll(/CmaStatsHit\("([a-z_]+)", (CMA_STATS_[A-Z_]+)\)/g)].map((match) => `${match[1]} ${match[2]}`)
  for (const id of ids.filter((id) => id !== "slippage")) assert.ok(counted.some((hit) => hit.startsWith(`${id} `)), `CmaStatsHit for ${id}`)
  for (const hit of ["ote_entry CMA_STATS_SIGNAL_SEEN", "ote_entry CMA_STATS_ENTERED", "early_exit CMA_STATS_EXITED_BY", "daily_limit CMA_STATS_BLOCKED_BY"]) {
    assert.ok(counted.includes(hit), hit)
  }
})

test("no order call goes around the guard", () => {
  assert.deepEqual([...CODE.matchAll(/(?<![A-Za-z0-9_])Order(Send|Modify|Delete|Close|CloseBy)\s*\(/g)].map((match) => match[0]), [])
  for (const call of ["CmaOrderSend(", "CmaOrderModify(", "CmaOrderDelete(", "CmaOrderClose("]) assert.ok(CODE.includes(call), call)
  // Limit orders only, with the plan's magic and the rule ids for the owner.
  assert.match(CODE, /CmaOrderSend\(setup\.dir > 0 \? OP_BUYLIMIT : OP_SELLLIMIT, FixedLots, setup\.entry, SlippagePoints\(\),\s*setup\.sl, setup\.tp, OTE_COMMENT, MagicNumber/)
  // The daily limit is the guard's count: by magic, across pairs.
  assert.match(CODE, /CmaOrdersToday\(MagicNumber\) >= MaxTradesPerDay/)
})

test("the leg extreme lives in ICTOTE_<magic>_<ticket> and goes with its order", () => {
  assert.match(SOURCE, /#define OTE_LEG_PREFIX\s+"ICTOTE_"/)
  assert.match(body("LegName"), /OTE_LEG_PREFIX \+ IntegerToString\(MagicNumber\) \+ "_" \+ IntegerToString\(ticket\)/)
  assert.match(body("EvaluateSetup"), /GlobalVariableSet\(LegName\(placed\), setup\.extreme\)/)
  assert.match(body("DeletePending"), /CmaOrderDelete\(ticket\)[\s\S]*GlobalVariableDel\(LegName\(ticket\)\)/)
  // Stale ones are cleaned up, and the only delete of an order is DeletePending.
  assert.match(body("ForgetStaleLegs"), /GlobalVariableDel\(name\)/)
  assert.equal(CODE.split("CmaOrderDelete(").length - 1, 1)
})

test("both bugs the guide lists are avoided the way it says", () => {
  const manage = body("ManagePending")
  const evaluate = body("EvaluateSetup")

  // Bug 1, "pending order deleted every bar": with a pending order the EA
  // never scans for a setup, and an unbroken, unextended leg changes nothing.
  assert.match(SOURCE, /BUG 1 in the guide, "Pending order deleted every bar"/)
  assert.match(evaluate, /if\(ticket > 0\)\s*{\s*ManagePending\(ticket\);\s*return;\s*}[\s\S]*FindSetup\(/)
  assert.ok(!manage.includes("FindSetup("))
  const keep = manage.slice(manage.indexOf("if(!extended)"), manage.indexOf("BUG 2"))
  assert.match(keep, /if\(!extended\)\s*{\s*OteStatus = [^;]*;\s*return;\s*}/)
  assert.ok(!/DeletePending|CmaOrder/.test(keep))

  // Bug 2, "order deleted when the leg extended a little": the order is
  // moved with a modify from the same starting swing. After the extension
  // it is deleted for a touched entry or a failed risk check, nothing else.
  assert.match(SOURCE, /BUG 2 in the guide, "Order deleted when the leg extended a little"/)
  const reanchor = manage.slice(manage.indexOf("BUG 2"))
  assert.match(reanchor, /setup\.extreme\s*=\s*newExtreme;[\s\S]*LegPrices\(setup\);/)
  assert.match(reanchor, /if\(CmaOrderModify\(ticket, setup\.entry, setup\.sl, setup\.tp, 0\)\)\s*{\s*GlobalVariableSet\(name, newExtreme\);/)
  const deletes = [...reanchor.matchAll(/if\(([^\n]*)\)\n\s*{\n(?:(?!\n\s*}\n)[\s\S])*?DeletePending\(ticket\)/g)].map((match) => match[1])
  assert.deepEqual(deletes, ["EntryTouched(setup)", "!RiskAllowed(MathAbs(setup.entry - setup.sl), lots)"])
  // The start of the leg is not re-read from the chart: same swing.
  assert.ok(!/setup\.start\s*=/.test(reanchor))

  // The risk cap is the guide's formula against the balance, and the
  // broker's stop level is respected.
  const risk = body("RiskAllowed")
  assert.match(risk, /MarketInfo\(Symbol\(\), MODE_TICKSIZE\)/)
  assert.match(risk, /MarketInfo\(Symbol\(\), MODE_TICKVALUE\)/)
  assert.match(risk, /stopDistance \/ tickSize \* tickValue \* lots/)
  assert.match(risk, /AccountBalance\(\) \* MaxRiskPercent \/ 100\.0/)
  assert.match(body("StopLevelAllows"), /MODE_STOPLEVEL/)
})

test("a tick runs the guide's steps in order, and the chart comment has its five parts", () => {
  const tick = body("OnTick")
  const order = ["ManageEarlyExit()", "BlockReason(", "DeletePendingOrders(", "EvaluateSetup()", "ShowStatus()"].map((step) => tick.lastIndexOf(step))
  assert.ok(order.every((at) => at >= 0), "a step is missing")
  assert.deepEqual([...order].sort((a, b) => a - b), order)
  assert.match(body("ShowStatus"), /Comment\(OTE_NAME,[\s\S]*Symbol\(\),[\s\S]*TimeframeName\(SignalTF\),[\s\S]*OteTradesToday,[\s\S]*OteStatus\)/)
  // 5-digit and JPY quotes: a pip is ten points.
  assert.match(body("PipSize"), /Digits == 3 \|\| Digits == 5\) return Point \* 10\.0/)
  // A block never closes an open trade.
  assert.ok(!body("DeletePendingOrders").includes("CmaOrderClose"))
})
