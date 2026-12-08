// The backtest's balance curve (MT4 PR 36): read from the trade list of a
// Strategy Tester report (the Balance column of each deal that closed a
// trade), starting at the deposit and thinned to at most 200 points. The
// mock terminal writes the same trade list, so its curve ends at the
// report's own final balance.
//
// Run with: node --test test/mt_balance_curve.test.js

import { test } from "node:test"
import assert from "node:assert/strict"

const { balanceCurve, CURVE_POINTS, parseReport } = await import("../src/mt/report.js")
const { mockBacktest } = await import("../src/mt/mock_backtest.js")

const REAL_LIST = `
<table><tr><td>Initial deposit</td><td>2000.00</td></tr></table>
<table width=820 cellspacing=1 cellpadding=3 border=0>
<tr bgcolor="#C0C0C0" align=right><td>#</td><td>Time</td><td>Type</td><td>Order</td><td>Size</td><td>Price</td><td>S / L</td><td>T / P</td><td>Profit</td><td>Balance</td></tr>
<tr align=right><td>1</td><td class=msdate>2026.01.05 10:00</td><td>buy</td><td>1</td><td class=mspt>0.10</td><td>1.08500</td><td>1.08300</td><td>1.08900</td><td></td><td></td></tr>
<tr bgcolor="#E0E0E0" align=right><td>2</td><td class=msdate>2026.01.05 14:00</td><td>t/p</td><td>1</td><td class=mspt>0.10</td><td>1.08900</td><td>1.08300</td><td>1.08900</td><td class=mspt>40.00</td><td class=mspt>2 040.00</td></tr>
<tr align=right><td>3</td><td class=msdate>2026.01.06 09:00</td><td>sell</td><td>2</td><td class=mspt>0.10</td><td>1.09000</td><td>1.09200</td><td>1.08600</td><td colspan=2></td></tr>
<tr bgcolor="#E0E0E0" align=right><td>4</td><td class=msdate>2026.01.06 11:30</td><td>s/l</td><td>2</td><td class=mspt>0.10</td><td>1.09200</td><td>1.09200</td><td>1.08600</td><td class=mspt>-20.00</td><td class=mspt>2020.00</td></tr>
</table>`

test("the balance after each closed trade, from the trade list, starting at the deposit", () => {
  assert.deepEqual(balanceCurve(REAL_LIST, 2000), [2000, 2040, 2020])
  assert.deepEqual(balanceCurve(REAL_LIST), [2040, 2020])
  assert.equal(balanceCurve("<table><tr><td>Total trades</td><td>0</td></tr></table>", 2000), null, "no trade list, no curve")
})

test("the mock writes the same trade list; its curve ends at the report's final balance and stays small", () => {
  const plan = { expert: "ICT_OTE_EA", period: "H1", model: 0, spread: 10, from: "2023.01.01", to: "2026.01.01", deposit: 2000, inputs: {} }
  const { html } = mockBacktest({ plan, symbol: "EURUSD", ruleIds: ["slippage"] })
  const metrics = parseReport(html)
  const curve = metrics.equity_curve
  assert.equal(curve[0], 2000)
  assert.equal(Math.round(curve.at(-1) * 100), Math.round((2000 + metrics.net_profit) * 100))
  assert.ok(metrics.trades > CURVE_POINTS, "three years of trades is more than the curve keeps")
  assert.equal(curve.length, CURVE_POINTS)
})
