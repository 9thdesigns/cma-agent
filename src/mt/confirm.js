// Asking before an order, the companion's part (docs/mt4/mt4-brief-v2.md 4.5).
//
// The plan's EA writes each order it wants to place into
// MQL4/Files/cma/proposals/<id>.json and places nothing (cma_guard.mqh,
// CmaPropose). The companion carries those to the server on its heartbeat
// (keeper.js report), the server asks the owner, and the answer comes back
// as the mt.answer command, written here as MQL4/Files/cma/answers/<id>.json.
// The EA applies it on its next tick, checks the price again, and writes what
// came of it into MQL4/Files/cma/confirm_results/<id>.json, which goes back
// on the heartbeat too.
//
// The mock driver has no EA, so applyAnswersMock does what cma_guard.mqh
// does with the same files and the same rules.

import fs from "node:fs"
import path from "node:path"

import { BRIDGE_DIR } from "./drivers/shared.js"

export const PROPOSALS_DIR = `${BRIDGE_DIR}/proposals`
export const ANSWERS_DIR = `${BRIDGE_DIR}/answers`
export const CONFIRM_RESULTS_DIR = `${BRIDGE_DIR}/confirm_results`
export const PROPOSAL_SCHEMA = "cma.proposal/1"
export const ANSWER_SCHEMA = "cma.answer/1"
export const RESULT_SCHEMA = "cma.confirm_result/1"
// As in cma_guard.mqh: "go ahead when nobody answers" waits this much past
// the deadline for the server's answer.
export const EXECUTE_GRACE_S = 90

// <magic>_<unix time>_<sequence>, as CmaPropose makes it. Nothing else is a
// file name here.
const PROPOSAL_ID = /^\d{1,10}_\d{1,12}_\d{1,9}$/
// What goes out on one heartbeat.
const MAX_REPORTED = 20
const RESULT_KEEP_MS = 24 * 60 * 60_000
const ANSWER_KEEP_MS = 60 * 60_000

function dirIn(dataDir, relative) {
  return path.join(dataDir, ...relative.split("/"))
}

function readJsonFiles(dataDir, relative, schema) {
  const dir = dirIn(dataDir, relative)
  let names
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }
  const found = []
  for (const name of names) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), "latin1"))
      if (data?.schema === schema && PROPOSAL_ID.test(String(data.id)) && `${data.id}.json` === name) found.push(data)
    } catch {
      // Half written by the terminal, or not ours: read next time or never.
    }
  }
  return found
}

function writeJson(dataDir, relative, data) {
  const target = dirIn(dataDir, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const scratch = `${target}.cma-tmp`
  // ASCII: the EA reads it with FILE_ANSI.
  fs.writeFileSync(scratch, `${JSON.stringify(data)}\r\n`, { encoding: "latin1", mode: 0o600 })
  fs.renameSync(scratch, target)
}

function removeOld(dataDir, relative, keepMs, nowMs, keep = () => false) {
  const dir = dirIn(dataDir, relative)
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      if (!keep(name) && nowMs - fs.statSync(file).mtimeMs > keepMs) fs.rmSync(file, { force: true })
    } catch {
      // Gone already.
    }
  }
}

// Every order waiting for the owner, oldest first.
export function readProposals(dataDir) {
  return readJsonFiles(dataDir, PROPOSALS_DIR, PROPOSAL_SCHEMA)
    .sort((a, b) => (a.created_epoch ?? 0) - (b.created_epoch ?? 0))
    .slice(0, MAX_REPORTED)
}

// What came of the answers, newest first. Kept for a day, so a heartbeat
// that did not arrive loses nothing: the server takes each id once.
export function readConfirmResults(dataDir) {
  return readJsonFiles(dataDir, CONFIRM_RESULTS_DIR, RESULT_SCHEMA)
    .sort((a, b) => (b.epoch ?? 0) - (a.epoch ?? 0))
    .slice(0, MAX_REPORTED)
}

// Results older than a day; answers nobody is waiting for any more (the
// proposal ran out of time first) after an hour.
export function pruneConfirmFiles(dataDir, nowMs) {
  removeOld(dataDir, CONFIRM_RESULTS_DIR, RESULT_KEEP_MS, nowMs)
  const waiting = new Set(readJsonFiles(dataDir, PROPOSALS_DIR, PROPOSAL_SCHEMA).map((proposal) => `${proposal.id}.json`))
  removeOld(dataDir, ANSWERS_DIR, ANSWER_KEEP_MS, nowMs, (name) => waiting.has(name))
}

function positive(value, name, max) {
  if (value === undefined || value === null || value === "") return null
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0 || number > max) throw new Error(`${name} must be a number above 0 and at most ${max}.`)
  return number
}

// The mt.answer command: the owner's answer, checked and written for the EA.
// A yes may carry another size (lots, or size_factor of the asked lots); the
// EA checks it against the limits again. Nothing else about the order can
// change here.
export function writeAnswer(dataDir, params = {}, { now } = {}) {
  const id = String(params.id ?? "")
  if (!PROPOSAL_ID.test(id)) throw new Error("That is not the id of an order the terminal asked about.")
  const decision = String(params.decision ?? "")
  if (!["approve", "skip"].includes(decision)) throw new Error("An answer is approve or skip.")
  const lots = decision === "approve" ? positive(params.lots, "lots", 100) : null
  const sizeFactor = decision === "approve" && lots === null ? positive(params.size_factor, "size_factor", 10) : null

  const epoch = Math.floor((now ?? Date.now()) / 1000)
  const answer = { schema: ANSWER_SCHEMA, id, decision, written_epoch: epoch }
  if (lots !== null) answer.lots = lots
  if (sizeFactor !== null) answer.size_factor = sizeFactor
  const relative = `${ANSWERS_DIR}/${id}.json`
  writeJson(dataDir, relative, answer)
  const waiting = fs.existsSync(dirIn(dataDir, `${PROPOSALS_DIR}/${id}.json`))
  return { id, decision, path: relative, waiting }
}

// --- The mock EA ---------------------------------------------------------

const MARKET = new Set(["buy", "sell"])

function lotsFor(proposal, answer, minLot) {
  let lots = Number(answer?.lots) > 0 ? Number(answer.lots) : Number(proposal.lots) * (Number(answer?.size_factor) > 0 ? Number(answer.size_factor) : 1)
  lots = Math.floor(lots / 0.01 + 1e-7) * 0.01
  return lots < minLot ? 0 : Math.round(lots * 100) / 100
}

// cma_guard.mqh CmaStaleReason, for the mock's made-up prices.
export function staleReason(proposal, { bid, ask, maxSlippagePoints, point, stopLevelPoints = 0 }) {
  const level = stopLevelPoints * point
  const entry = Number(proposal.entry)
  const sl = Number(proposal.sl) || 0
  const type = String(proposal.type ?? proposal.side)
  if (MARKET.has(type)) {
    const price = type === "buy" ? ask : bid
    const moved = Math.abs(price - entry) / point
    if (moved > maxSlippagePoints + 1e-7) {
      return `the price moved ${Math.round(moved)} points since the question, more than the plan's ${maxSlippagePoints}`
    }
    if (sl > 0 && (type === "buy" ? price - sl : sl - price) <= level) return "the price is already at the stop loss"
    return ""
  }
  const stands = (type === "buy_limit" && entry < ask - level) || (type === "sell_limit" && entry > bid + level) ||
    (type === "buy_stop" && entry > ask + level) || (type === "sell_stop" && entry < bid - level)
  return stands ? "" : "the price already passed the entry"
}

// What the EA does on a tick, for the mock: every proposal with an answer is
// applied, every one past its deadline takes the plan's default. `prices`
// maps a symbol to { bid, ask }; a symbol not in it has not moved since the
// question. `confirmDefault` is the plan's limits value (skip | execute).
export function applyAnswersMock(dataDir, { now, prices = {}, confirmDefault = "skip", minLot = 0.01 } = {}) {
  const epoch = Math.floor((now ?? Date.now()) / 1000)
  const results = []
  for (const proposal of readJsonFiles(dataDir, PROPOSALS_DIR, PROPOSAL_SCHEMA)) {
    const answerFile = dirIn(dataDir, `${ANSWERS_DIR}/${proposal.id}.json`)
    let answer = null
    try {
      answer = JSON.parse(fs.readFileSync(answerFile, "latin1"))
      if (answer?.schema !== ANSWER_SCHEMA || answer.id !== proposal.id) answer = null
    } catch {
      answer = null
    }
    let decision
    if (answer) {
      decision = answer.decision === "approve" ? "approve" : "skip"
      fs.rmSync(answerFile, { force: true })
    } else if (epoch < Number(proposal.deadline_epoch)) {
      continue
    } else if ((typeof confirmDefault === "function" ? confirmDefault(proposal.magic) : confirmDefault) !== "execute") {
      decision = "timeout"
    } else if (epoch < Number(proposal.deadline_epoch) + EXECUTE_GRACE_S) {
      continue
    } else {
      decision = "approve"
    }

    fs.rmSync(dirIn(dataDir, `${PROPOSALS_DIR}/${proposal.id}.json`), { force: true })
    const result = { schema: RESULT_SCHEMA, id: proposal.id, magic: proposal.magic, decision, placed: false, ticket: 0, lots: 0, reason: "", epoch, mock: true }
    if (decision !== "approve") {
      result.reason = decision === "timeout" ? "no answer in time" : "the owner said skip"
    } else {
      const lots = lotsFor(proposal, answer, minLot)
      const digits = Number(proposal.digits) || 5
      const quote = prices[proposal.symbol] ?? { bid: Number(proposal.bid), ask: Number(proposal.ask) }
      const why = lots <= 0
        ? "that size is below the broker's smallest lot"
        : staleReason(proposal, { ...quote, maxSlippagePoints: Number(proposal.max_slippage_points) || 0, point: 10 ** -digits })
      result.lots = lots
      if (why) {
        result.reason = why
      } else {
        result.placed = true
        // A made-up ticket, stable for the same proposal.
        result.ticket = 900_000 + (Number(String(proposal.id).split("_").pop()) % 100_000)
      }
    }
    writeJson(dataDir, `${CONFIRM_RESULTS_DIR}/${proposal.id}.json`, result)
    results.push(result)
  }
  return results
}

// --- TradingView alerts (MT4 PR 30) ---------------------------------------

export const SIGNALS_DIR = `${BRIDGE_DIR}/signals`
const SIGNAL_SYMBOL = /^[A-Za-z0-9._#-]{1,24}$/
const SIGNAL_ID = /^[A-Za-z0-9_-]{1,64}$/

// The mt.signal command: the plan's newest TradingView alert for one pair,
// written for the EA's tradingview_alert rule (cma_guard.mqh CmaSignal) as
// one line "<epoch>|buy|<id>". A newer alert replaces the older one. It is
// a signal only: nothing is placed from this file by itself.
export function writeSignal(dataDir, params = {}, { now } = {}) {
  const magic = Number(params.magic)
  if (!Number.isInteger(magic) || magic <= 0) throw new Error("A signal needs the plan's magic number.")
  const symbol = String(params.symbol ?? "")
  if (!SIGNAL_SYMBOL.test(symbol)) throw new Error("That is not a symbol the terminal knows.")
  const side = String(params.side ?? "")
  if (!["buy", "sell"].includes(side)) throw new Error("A signal says buy or sell.")
  const id = String(params.id ?? "alert")
  if (!SIGNAL_ID.test(id)) throw new Error("That is not an alert id.")
  const epoch = Math.floor((now ?? Date.now()) / 1000)
  const relative = `${SIGNALS_DIR}/${magic}_${symbol}.txt`
  const target = dirIn(dataDir, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const scratch = `${target}.cma-tmp`
  fs.writeFileSync(scratch, `${epoch}|${side}|${id}\r\n`, { encoding: "latin1", mode: 0o600 })
  fs.renameSync(scratch, target)
  return { magic, symbol, side, id, epoch, path: relative }
}

// --- The news calendar (MT4 PR 30a) ---------------------------------------

export const NEWS_DIR = `${BRIDGE_DIR}/news`
const NEWS_TIME = /^\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}$/
const NEWS_MAX = 200

// The mt.news command: the high-impact news times for one plan, already in
// the broker's server time, written as "2026.12.04 15:30, 2026.12.05 10:00"
// to cma\news\<magic>.txt for its news_blackout rule (the EA's ReadNewsFile
// reads it once a bar). The newer list replaces the older one; an empty
// list is written too, so news that was dropped stops blocking.
export function writeNews(dataDir, params = {}) {
  const magic = Number(params.magic)
  if (!Number.isInteger(magic) || magic <= 0) throw new Error("News times need the plan's magic number.")
  const times = Array.isArray(params.times) ? params.times.map(String) : null
  if (!times) throw new Error("News times come as a list.")
  if (times.length > NEWS_MAX) throw new Error(`At most ${NEWS_MAX} news times at once.`)
  const bad = times.find((time) => !NEWS_TIME.test(time))
  if (bad !== undefined) throw new Error("A news time is written like 2026.12.04 15:30 (server time).")
  const relative = `${NEWS_DIR}/${magic}.txt`
  const target = dirIn(dataDir, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const scratch = `${target}.cma-tmp`
  fs.writeFileSync(scratch, `${times.join(", ")}\r\n`, { encoding: "latin1", mode: 0o600 })
  fs.renameSync(scratch, target)
  return { magic, count: times.length, path: relative }
}
