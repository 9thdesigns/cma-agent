// Reads a Strategy Tester report: the .htm MT4 saves when a test started
// from a settings file ends (TestReport=...).
//
// The report is a page of tables, written in the Windows code page
// (windows-1252 on an English terminal), with every figure in a cell beside
// its label:
//
//   <td>Total net profit</td><td align=right>430.12</td>
//   <td>Maximal drawdown</td><td align=right>64.80 (2.90%)</td>
//   <td colspan=2 align=right>Largest</td><td>profit trade</td><td ...>60.00</td>
//
// The first table is the summary. The list of trades under it is read for
// one thing only: the Balance column, which MT4 fills on each deal that
// closed a trade. That is the balance curve (`equity_curve`): the deposit,
// then the balance after each closed trade, thinned to at most
// CURVE_POINTS so a long test stays small.
//
// The mock terminal writes its report in this same layout so one reader
// serves both; its title says "Mock backtest" and the answer carries
// `mock: true`.

export const MOCK_LABEL = "Mock backtest"

export const CURVE_POINTS = 200

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }

export function decodeReport(bytes) {
  if (typeof bytes === "string") return bytes
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le")
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString("utf8")
  try {
    return new TextDecoder("windows-1252").decode(bytes)
  } catch {
    // A Node built without that table: latin1 differs only in a few
    // punctuation marks, and none of them is in a number.
    return bytes.toString("latin1")
  }
}

function text(html) {
  return String(html)
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/\s+/g, " ")
    .trim()
}

// "64.80 (2.90%)" -> [64.8, 2.9]. MT4 writes plain digits with a dot; a
// space inside a number is a thousands gap some builds add.
function numbers(value) {
  const found = String(value).replace(/(\d) (?=\d{3}\b)/g, "$1").match(/-?\d+(?:\.\d+)?/g)
  return found ? found.map(Number) : []
}

const first = (value) => {
  const [number] = numbers(value)
  return number === undefined ? null : number
}

// Label and value pairs of the summary table, labels in lower case. A row
// that opens with a lone word ("Largest", "Average", "Maximum", "Maximal")
// lends it to the labels after it: "largest profit trade".
function summaryPairs(html) {
  const table = /<table\b[\s\S]*?<\/table>/i.exec(html)
  const pairs = new Map()
  if (!table) return pairs
  for (const row of table[0].match(/<tr\b[\s\S]*?<\/tr>/gi) || []) {
    const cells = (row.match(/<td\b[\s\S]*?<\/td>/gi) || []).map(text)
    let prefix = ""
    if (cells.length % 2 === 1) prefix = `${cells.shift()} `
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const label = `${prefix}${cells[i]}`.trim().toLowerCase()
      if (label && !pairs.has(label)) pairs.set(label, cells[i + 1])
    }
  }
  return pairs
}

// The balance after each closed trade, from the trade list: the table whose
// header row ends in "Balance". A row that opened a trade leaves Profit and
// Balance empty (or spans them), so only rows with a number there count.
export function balanceCurve(html, deposit = null) {
  for (const table of String(html).match(/<table\b[\s\S]*?<\/table>/gi) || []) {
    const rows = (table.match(/<tr\b[\s\S]*?<\/tr>/gi) || []).map((row) => (row.match(/<td\b[\s\S]*?<\/td>/gi) || []).map(text))
    const header = rows.findIndex((cells) => cells.length > 2 && cells[cells.length - 1].toLowerCase() === "balance")
    if (header < 0) continue
    const width = rows[header].length
    const balances = []
    for (const cells of rows.slice(header + 1)) {
      if (cells.length !== width || cells[width - 1] === "") continue
      const balance = first(cells[width - 1])
      if (balance !== null) balances.push(balance)
    }
    if (balances.length === 0) return null
    return thin(deposit === null ? balances : [deposit, ...balances], CURVE_POINTS)
  }
  return null
}

// At most `limit` points, the first and the last always kept.
function thin(values, limit) {
  if (values.length <= limit) return values
  const step = (values.length - 1) / (limit - 1)
  return Array.from({ length: limit }, (_, i) => values[Math.round(i * step)])
}

// The report's figures, or null when this is not a tester report. A figure
// the report does not have is null, never a guessed 0: "profit factor" is
// blank when there were no losing trades.
export function parseReport(input) {
  const html = decodeReport(input)
  const pairs = summaryPairs(html)
  if (!pairs.has("total net profit") || !pairs.has("total trades")) return null

  const get = (label) => pairs.get(label) ?? ""
  const title = text(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "")
  const period = get("period")
  const range = /\((\d{4}\.\d\d\.\d\d) - (\d{4}\.\d\d\.\d\d)\)/.exec(period)
  const [maxDrawdown = null, maxDrawdownPct = null] = numbers(get("maximal drawdown"))
  const [relativePct = null, relativeMoney = null] = numbers(get("relative drawdown"))
  const [shortTrades = null, shortWon = null] = numbers(get("short positions (won %)"))
  const [longTrades = null, longWon = null] = numbers(get("long positions (won %)"))
  const [wins = null, winRate = null] = numbers(get("profit trades (% of total)"))
  const [losses = null, lossRate = null] = numbers(get("loss trades (% of total)"))

  return {
    title,
    mock: title.includes(MOCK_LABEL),
    expert: title.replace(/^Strategy Tester:\s*/i, "").replace(`${MOCK_LABEL} - `, "") || null,
    symbol: get("symbol").split(" ")[0] || null,
    period: /\((M1|M5|M15|M30|H1|H4|D1|W1|MN)\)/.exec(period)?.[1] || null,
    from: range ? range[1] : null,
    to: range ? range[2] : null,
    model: get("model") || null,
    parameters: get("parameters") || null,
    bars_in_test: first(get("bars in test")),
    ticks_modelled: first(get("ticks modelled")),
    modelling_quality_pct: first(get("modelling quality")),
    mismatched_charts_errors: first(get("mismatched charts errors")),
    initial_deposit: first(get("initial deposit")),
    spread: first(get("spread")),
    net_profit: first(get("total net profit")),
    gross_profit: first(get("gross profit")),
    gross_loss: first(get("gross loss")),
    profit_factor: first(get("profit factor")),
    expected_payoff: first(get("expected payoff")),
    absolute_drawdown: first(get("absolute drawdown")),
    max_drawdown: maxDrawdown,
    max_drawdown_pct: maxDrawdownPct,
    relative_drawdown: relativeMoney,
    relative_drawdown_pct: relativePct,
    trades: first(get("total trades")),
    short_trades: shortTrades,
    short_won_pct: shortWon,
    long_trades: longTrades,
    long_won_pct: longWon,
    winning_trades: wins,
    win_rate_pct: winRate,
    losing_trades: losses,
    loss_rate_pct: lossRate,
    largest_win: first(get("largest profit trade")),
    largest_loss: first(get("largest loss trade")),
    average_win: first(get("average profit trade")),
    average_loss: first(get("average loss trade")),
    max_consecutive_wins: first(get("maximum consecutive wins (profit in money)")),
    max_consecutive_losses: first(get("maximum consecutive losses (loss in money)")),
    equity_curve: balanceCurve(html, first(get("initial deposit")))
  }
}
