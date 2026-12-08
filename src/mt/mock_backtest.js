// The mock terminal's backtest (docs/mt4-spikes.md).
//
// There is no terminal and no price history here, so this is NOT a test of
// anyone's strategy: it is a made-up run with made-up trades, there so the
// rest of the product (the report reader, the backtest card, the per-rule
// counters) can be built and tested before a real terminal exists.
//
// It is deterministic: the same EA, symbol, dates and inputs always give
// the same figures, and a different symbol or input gives different ones.
// The report it writes has the layout of a real Strategy Tester report, so
// the same reader takes both; its title and heading say "Mock backtest" and
// every answer built from it carries `mock: true`.

import crypto from "node:crypto"

import { MOCK_LABEL } from "./report.js"

const DEFAULT_DEPOSIT = 10_000
const DEFAULT_TRADING_DAYS = 64
const PERIOD_NAMES = {
  M1: "1 Minute", M5: "5 Minutes", M15: "15 Minutes", M30: "30 Minutes", H1: "1 Hour", H4: "4 Hours",
  D1: "Daily", W1: "Weekly", MN: "Monthly"
}
const PERIOD_MINUTES = { M1: 1, M5: 5, M15: 15, M30: 30, H1: 60, H4: 240, D1: 1440, W1: 10080, MN: 43200 }
const MODEL_NAMES = [
  "Every tick (the most precise method based on all available least timeframes)",
  "Control points (a very crude method based on the nearest less timeframe)",
  "Open prices only (fastest method to analyze the bar just completed)"
]

// A small seeded generator (mulberry32): same seed, same run.
function generator(seedText) {
  let state = crypto.createHash("sha256").update(seedText).digest().readUInt32LE(0)
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const cents = (value) => Math.round(value * 100) / 100
const money = (value) => cents(value).toFixed(2)
const pct = (part, whole) => (whole > 0 ? ((part / whole) * 100).toFixed(2) : "0.00")

function tradingDays(from, to) {
  if (!from || !to) return DEFAULT_TRADING_DAYS
  const day = (text) => Date.UTC(...text.split(".").map((part, index) => (index === 1 ? Number(part) - 1 : Number(part))))
  let count = 0
  for (let at = day(from); at < day(to) && count < 5000; at += 86_400_000) {
    const weekday = new Date(at).getUTCDay()
    if (weekday !== 0 && weekday !== 6) count += 1
  }
  return Math.max(count, 1)
}

// The rule ids an EA's source names: the generator's `// RULE <id>`
// markers and the ids it counts with CmaStatsHit.
export function ruleIdsIn(source) {
  const ids = []
  for (const pattern of [/\/\/\s*RULE\s+([A-Za-z0-9_.-]+)/g, /CmaStatsHit\(\s*"([^"]+)"/g]) {
    for (const match of String(source || "").matchAll(pattern)) {
      if (!ids.includes(match[1])) ids.push(match[1])
    }
  }
  return ids
}

// One made-up run: the report page and the counters file.
export function mockBacktest({ plan, symbol, ruleIds = [] }) {
  const inputs = Object.keys(plan.inputs).sort().map((name) => [name, plan.inputs[name]])
  const seed = JSON.stringify([plan.expert, symbol, plan.period, plan.model, plan.spread, plan.from, plan.to, plan.deposit, inputs])
  const random = generator(seed)

  const deposit = plan.deposit ?? DEFAULT_DEPOSIT
  const days = tradingDays(plan.from, plan.to)
  const count = Math.max(1, Math.round(days * (0.25 + random() * 0.35)))
  const winChance = 0.34 + random() * 0.18
  const asked = Number(plan.inputs.RewardRisk)
  const rewardRisk = Number.isFinite(asked) && asked >= 0.5 && asked <= 10 ? asked : 2
  const risk = deposit * 0.005 * (0.8 + random() * 0.4)

  const run = {
    balance: deposit, peak: deposit, low: deposit, grossProfit: 0, grossLoss: 0, wins: 0, losses: 0,
    longs: 0, longWins: 0, shorts: 0, shortWins: 0, largestWin: 0, largestLoss: 0,
    drawdown: 0, drawdownPct: 0, relativePct: 0, relative: 0,
    streak: 0, streakMoney: 0, bestWinStreak: 0, bestWinStreakMoney: 0, worstLossStreak: 0, worstLossStreakMoney: 0
  }
  // The trade list under the summary, as MT4 writes it: an opening deal,
  // then the deal that closed it with its profit and the balance after.
  const deals = []
  for (let i = 0; i < count; i += 1) {
    const long = random() < 0.5
    const won = random() < winChance
    // A winner does not always reach its full target (an early exit).
    const result = cents(won ? risk * rewardRisk * (0.6 + random() * 0.4) : -risk * (0.85 + random() * 0.15))
    run.balance = cents(run.balance + result)
    deals.push({ order: i + 1, type: long ? "buy" : "sell", close: won ? "t/p" : "s/l", result, balance: run.balance })
    if (long) { run.longs += 1; run.longWins += won ? 1 : 0 } else { run.shorts += 1; run.shortWins += won ? 1 : 0 }
    if (won) {
      run.wins += 1
      run.grossProfit = cents(run.grossProfit + result)
      run.largestWin = Math.max(run.largestWin, result)
      run.streak = run.streak > 0 ? run.streak + 1 : 1
      run.streakMoney = run.streak === 1 ? result : cents(run.streakMoney + result)
      if (run.streak > run.bestWinStreak) { run.bestWinStreak = run.streak; run.bestWinStreakMoney = run.streakMoney }
    } else {
      run.losses += 1
      run.grossLoss = cents(run.grossLoss + result)
      run.largestLoss = Math.min(run.largestLoss, result)
      run.streak = run.streak < 0 ? run.streak - 1 : -1
      run.streakMoney = run.streak === -1 ? result : cents(run.streakMoney + result)
      if (-run.streak > run.worstLossStreak) { run.worstLossStreak = -run.streak; run.worstLossStreakMoney = run.streakMoney }
    }
    run.peak = Math.max(run.peak, run.balance)
    run.low = Math.min(run.low, run.balance)
    const down = cents(run.peak - run.balance)
    const downPct = (down / run.peak) * 100
    if (down > run.drawdown) { run.drawdown = down; run.drawdownPct = downPct }
    if (downPct > run.relativePct) { run.relativePct = downPct; run.relative = down }
  }

  const net = cents(run.balance - deposit)
  const profitFactor = run.grossLoss < 0 ? (run.grossProfit / -run.grossLoss).toFixed(2) : ""
  const bars = Math.round((days * 1440) / PERIOD_MINUTES[plan.period])
  const range = plan.from ? `${plan.from} 00:00 - ${plan.to} 00:00 (${plan.from} - ${plan.to})` : ""
  const parameters = inputs.map(([name, value]) => `${name}=${value}`).join("; ")
  const escape = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const row = (...cells) => {
    const tds = []
    for (let i = 0; i < cells.length; i += 2) tds.push(`<td>${escape(cells[i])}</td><td align=right>${escape(cells[i + 1])}</td>`)
    return `<tr align=left>${tds.join("")}</tr>`
  }
  const wide = (label, value) => `<tr align=left><td colspan=2>${label}</td><td colspan=4>${escape(value)}</td></tr>`
  const lead = (word, ...cells) => `<tr align=left><td colspan=2 align=right>${word}</td>${row(...cells).replace(/^<tr align=left>|<\/tr>$/g, "")}</tr>`
  const gap = "<tr height=8><td colspan=6></td></tr>"

  const html = [
    '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">',
    "<html>",
    "  <head>",
    `    <title>Strategy Tester: ${MOCK_LABEL} - ${escape(plan.expert)}</title>`,
    '    <meta name="server" content="CMA-Mock">',
    "  </head>",
    "  <body topmargin=1 marginheight=1>",
    "<div align=center>",
    `<div style="font: 20pt Times New Roman"><b>${MOCK_LABEL}</b></div>`,
    `<div style="font: 16pt Times New Roman"><b>${escape(plan.expert)}</b></div>`,
    '<div style="font: 10pt Times New Roman"><b>Made-up figures from the mock terminal. Not a real Strategy Tester run.</b></div><br>',
    "<table width=820 cellspacing=1 cellpadding=3 border=0>",
    wide("Symbol", `${symbol} (mock)`),
    wide("Period", `${PERIOD_NAMES[plan.period]} (${plan.period}) ${range}`.trim()),
    wide("Model", MODEL_NAMES[plan.model]),
    wide("Parameters", parameters),
    gap,
    row("Bars in test", bars, "Ticks modelled", bars * 4, "Modelling quality", "n/a"),
    row("Mismatched charts errors", 0, "", "", "", ""),
    gap,
    row("Initial deposit", money(deposit), "", "", "Spread", plan.spread ?? "Current"),
    row("Total net profit", money(net), "Gross profit", money(run.grossProfit), "Gross loss", money(run.grossLoss)),
    row("Profit factor", profitFactor, "Expected payoff", money(net / count), "", ""),
    row("Absolute drawdown", money(deposit - run.low), "Maximal drawdown", `${money(run.drawdown)} (${run.drawdownPct.toFixed(2)}%)`,
      "Relative drawdown", `${run.relativePct.toFixed(2)}% (${money(run.relative)})`),
    gap,
    row("Total trades", count, "Short positions (won %)", `${run.shorts} (${pct(run.shortWins, run.shorts)}%)`,
      "Long positions (won %)", `${run.longs} (${pct(run.longWins, run.longs)}%)`),
    row("", "", "Profit trades (% of total)", `${run.wins} (${pct(run.wins, count)}%)`, "Loss trades (% of total)", `${run.losses} (${pct(run.losses, count)}%)`),
    lead("Largest", "profit trade", money(run.largestWin), "loss trade", money(run.largestLoss)),
    lead("Average", "profit trade", money(run.wins ? run.grossProfit / run.wins : 0), "loss trade", money(run.losses ? run.grossLoss / run.losses : 0)),
    lead("Maximum", "consecutive wins (profit in money)", `${run.bestWinStreak} (${money(run.bestWinStreakMoney)})`,
      "consecutive losses (loss in money)", `${run.worstLossStreak} (${money(run.worstLossStreakMoney)})`),
    "</table>",
    "<br>",
    "<table width=820 cellspacing=1 cellpadding=3 border=0>",
    '<tr bgcolor="#C0C0C0" align=right><td>#</td><td>Time</td><td>Type</td><td>Order</td><td>Size</td><td>Price</td><td>S / L</td><td>T / P</td><td>Profit</td><td>Balance</td></tr>',
    ...deals.flatMap((deal, index) => [
      `<tr align=right><td>${index * 2 + 1}</td><td>mock</td><td>${deal.type}</td><td>${deal.order}</td><td>0.10</td><td></td><td></td><td></td><td colspan=2></td></tr>`,
      `<tr bgcolor="#E0E0E0" align=right><td>${index * 2 + 2}</td><td>mock</td><td>${deal.close}</td><td>${deal.order}</td><td>0.10</td><td></td><td></td><td></td><td>${money(deal.result)}</td><td>${money(deal.balance)}</td></tr>`
    ]),
    "</table>",
    "</div></body></html>",
    ""
  ].join("\r\n")

  // Counters that add up: every trade was a signal that got through, and
  // every closed trade was closed by some exit.
  const rules = {}
  for (const id of ruleIds) {
    const seen = count + Math.floor(random() * count * 2)
    const blocked = Math.floor(random() * (seen - count + 1))
    rules[id] = { signal_seen: seen, blocked_by: blocked, entered: count, exited_by: Math.floor(random() * (count + 1)) }
  }
  const stats = {
    schema: "cma.stats/1", mock: true, expert: plan.expert, symbol,
    period: PERIOD_MINUTES[plan.period], tester: true, written_at: 0, dropped: 0, rules
  }

  return { html, stats }
}
