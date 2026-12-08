// The mock terminal (docs/mt4-spikes.md).
//
// No MT4, no Wine, no network: plain files and fixed rules, so the whole
// series can be built and tested before a real terminal has been measured.
// Every answer carries `mock: true`, and nothing here may be shown to a
// person as a real compile or a real result.
//
// It keeps its files under <root>/mock, apart from where a real terminal
// would be installed, so switching a machine from mock to a real driver
// never mistakes the mock's folders for an install.

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { mockStateText, parseState, readDeployed, readState, STATE_FILE } from "../bridge.js"
import { readProposals } from "../confirm.js"
import { answer, bridgeSend, deploy, news, signal, limits, stop, tick } from "../deploy.js"
import { login } from "../login.js"
import { resumeTrade } from "../resume.js"
import { syncIncludes } from "../includes.js"
import { COPIES, copyName } from "../layout.js"
import { mockBacktest, ruleIdsIn } from "../mock_backtest.js"
import { runTests } from "../tester.js"
import { BRIDGE_DIR, compileAnswer, compileTarget, describeCopy, writeFile } from "./shared.js"

const FOLDERS = ["MQL4/Experts", "MQL4/Include", BRIDGE_DIR, "tester/logs", "logs", "config"]
const RESULTS_DIR = `${BRIDGE_DIR}/results`
// Who the mock was last "signed in" as: login, server and demo-or-real.
// Never a password.
const MOCK_ACCOUNT = `${BRIDGE_DIR}/mock_account.json`
const ALLOWED_INCLUDE = /^cma_[A-Za-z0-9_]*\.mqh$/

// Source with comments and string contents blanked out, line breaks kept, so
// a brace inside a string or a comment is not counted and every position
// still points at the right line.
function blankCommentsAndStrings(source) {
  let out = ""
  let i = 0
  while (i < source.length) {
    const two = source.slice(i, i + 2)
    if (two === "//") {
      while (i < source.length && source[i] !== "\n") { out += " "; i += 1 }
    } else if (two === "/*") {
      const end = source.indexOf("*/", i + 2)
      const stop = end === -1 ? source.length : end + 2
      for (; i < stop; i += 1) out += source[i] === "\n" ? "\n" : " "
    } else if (source[i] === '"' || source[i] === "'") {
      const quote = source[i]
      out += quote
      i += 1
      while (i < source.length && source[i] !== quote && source[i] !== "\n") {
        if (source[i] === "\\" && i + 1 < source.length && source[i + 1] !== "\n") { out += " "; i += 1 }
        out += " "
        i += 1
      }
      if (source[i] === quote) { out += quote; i += 1 }
    } else {
      out += source[i]
      i += 1
    }
  }
  return out
}

// The mock's three rules, as { line, column, code, message } in file order.
// The codes are the mock's own (9001-9003); they are not MetaEditor's.
export function mockCompileErrors(source) {
  const errors = []
  const lines = source.split(/\r?\n/)
  const code = blankCommentsAndStrings(source).split(/\r?\n/)

  if (!code.some((line) => /^\s*#property\s+strict\b/.test(line))) {
    errors.push({ line: 1, column: 1, code: 9001, message: "'#property strict' - the file must declare it" })
  }

  // The include's name is read from the original line: blanking empties a
  // quoted one.
  code.forEach((line, index) => {
    if (!/^\s*#include\b/.test(line)) return
    const match = /^\s*#include\s*[<"]([^>"]*)[>"]/.exec(lines[index])
    const name = match ? match[1].trim() : ""
    if (!ALLOWED_INCLUDE.test(name)) {
      errors.push({
        line: index + 1, column: lines[index].indexOf("#include") + 1, code: 9002,
        message: `'${name || "#include"}' - only cma_*.mqh files can be included`
      })
    }
  })

  const open = []
  code.forEach((line, index) => {
    for (let column = 0; column < line.length; column += 1) {
      if (line[column] === "{") open.push({ line: index + 1, column: column + 1 })
      else if (line[column] === "}" && !open.pop()) {
        errors.push({ line: index + 1, column: column + 1, code: 9003, message: "'}' - unbalanced braces, nothing left to close" })
      }
    }
  })
  for (const brace of open) {
    errors.push({ line: brace.line, column: brace.column, code: 9003, message: "'{' - unbalanced braces, this one is never closed" })
  }

  return errors.sort((a, b) => a.line - b.line || a.column - b.column)
}

// Laid out the way MetaEditor lays out its own log, and written the way it
// writes it (UTF-16LE with a byte-order mark), so a mock compile goes
// through the same reader a real one does.
export function mockCompileLog(fileName, errors) {
  const lines = [`${fileName} : information: compiling '${fileName}'`]
  for (const error of errors) {
    lines.push(`${fileName}(${error.line},${error.column}) : error ${error.code}: ${error.message}`)
  }
  lines.push(`Result: ${errors.length} error(s), 0 warning(s)`)
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${lines.join("\r\n")}\r\n`, "utf16le")])
}

export function createMockDriver({ root, now = Date.now, prices }) {
  const base = path.join(root, "mock")
  const dirOf = (copy) => path.join(base, copy)
  const copyAt = (copy) => {
    const dir = dirOf(copy)
    return fs.existsSync(path.join(dir, "MQL4")) ? { dataDir: dir, installDir: dir, portable: true, existing: false } : null
  }
  const dataDir = (copy) => {
    const found = copyAt(copyName(copy))
    if (!found) throw new Error("MetaTrader is not installed on this machine yet.")
    return found.dataDir
  }

  // The mock's bridge: state.txt as a real CmaBridge would write it, with
  // the heartbeat of this moment and no positions, marked mock=1. The last
  // thing the mock "did" is carried from one write to the next.
  function writeMockState(dir, lastAction = null) {
    const file = path.join(dir, ...STATE_FILE.split("/"))
    let carried = lastAction
    if (!carried) {
      try {
        carried = parseState(fs.readFileSync(file, "utf8"))?.account.last_action?.replace(/^Mock: /, "") || null
      } catch {
        // No state yet.
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, mockStateText(readDeployed(dir), { now: now(), lastAction: carried, account: mockAccount(dir) }))
  }

  function mockAccount(dir) {
    try {
      const account = JSON.parse(fs.readFileSync(path.join(dir, ...MOCK_ACCOUNT.split("/")), "utf8"))
      return account && typeof account.login === "string" && typeof account.server === "string" ? account : null
    } catch {
      return null
    }
  }

  // What deploy.js needs from a driver. There is no terminal to restart:
  // "restarting" is writing the state a restarted terminal would report.
  const bridgeContext = (dir, compile) => ({
    dataDir: dir, mock: true, now, compile,
    // Test hook: { SYMBOL: { bid, ask } } the mock "market" is at now.
    mockPrices: typeof prices === "function" ? prices : () => prices ?? {},
    restart: async ({ lastAction }) => {
      writeMockState(dir, lastAction)
      return { restarted: true, mock: true }
    },
    // The real bridge carries a command out, writes a result and removes
    // the command. The mock does the same with nothing to close.
    afterCommand: async (command) => {
      const result = {
        schema: "cma.result/1", id: command.id, action: command.action, magic: command.magic,
        ok: true, closed: 0, deleted: 0, failed: 0, note: "mock terminal: nothing was open", mock: true, done_epoch: Math.floor(now() / 1000)
      }
      const file = path.join(dir, ...RESULTS_DIR.split("/"), `${command.id}.json`)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, `${JSON.stringify(result)}\r\n`)
      fs.rmSync(path.join(dir, ...command.path.split("/")), { force: true })
      command.result = result
      writeMockState(dir, `${command.action} for plan ${command.magic}: closed 0, deleted 0, failed 0`)
    },
    beforeRead: async () => { if (readDeployed(dir)) writeMockState(dir) }
  })

  return {
    name: "mock",
    mock: true,

    // The portable folder layout and nothing else. Both copies, every time:
    // they cost a few empty folders.
    async install() {
      for (const copy of COPIES) {
        for (const folder of FOLDERS) fs.mkdirSync(path.join(dirOf(copy), ...folder.split("/")), { recursive: true })
      }
      return { installed: true, source: "mock", copies: COPIES }
    },

    async status() {
      const copies = Object.fromEntries(COPIES.map((copy) => [copy, describeCopy(copyAt(copy))]))
      const trade = copyAt("trade")
      return { installed: copies.trade.installed, copies, bridge: trade ? readState(trade.dataDir, { now: now() }) : null }
    },

    async write(params = {}) {
      return writeFile(dataDir(params.copy), params)
    },

    async compile(params = {}) {
      const dir = dataDir(params.copy)
      const target = compileTarget(dir, params)
      syncIncludes(dir)
      const source = fs.readFileSync(target.source, "utf8")
      const errors = mockCompileErrors(source)

      fs.writeFileSync(target.log, mockCompileLog(path.basename(target.source), errors))
      // A failed compile leaves the last good .ex4 alone, as MetaEditor
      // does; the answer says `ok: false` either way.
      if (errors.length === 0) {
        const digest = crypto.createHash("sha256").update(source).digest("hex")
        fs.writeFileSync(target.ex4, `CMA MOCK EX4 (not a real program)\n${digest}\n`)
      }
      return compileAnswer(dir, target)
    },

    // A made-up run per symbol (mock_backtest.js), written as the files a
    // real test leaves: the report page and stats.json. Always in the
    // tester copy, like the real thing.
    async test(params = {}) {
      const dir = dataDir("tester")
      return runTests(dir, params, {
        mock: true,
        runOne: async (run, plan) => {
          let source = ""
          try {
            source = fs.readFileSync(path.join(dir, "MQL4", "Experts", `${plan.expert}.mq4`), "utf8")
          } catch {
            // Only the .ex4 is there: no rule ids to count for.
          }
          const made = mockBacktest({ plan, symbol: run.symbol, ruleIds: ruleIdsIn(source) })
          fs.writeFileSync(path.join(dir, ...run.report.split("/")), made.html, "latin1")
          const statsFile = path.join(dir, ...BRIDGE_DIR.split("/"), "stats.json")
          fs.mkdirSync(path.dirname(statsFile), { recursive: true })
          fs.writeFileSync(statsFile, `${JSON.stringify(made.stats)}\n`)
          fs.appendFileSync(path.join(dir, "tester", "logs", "mock.log"), `Mock backtest: ${plan.expert} ${run.symbol} ${plan.period}\r\n`)
        }
      })
    },

    // Deploy, stop and the bridge command write the files a real terminal
    // is given (limits.txt, the profile's charts, the command) and then
    // the state.txt a bridge would answer with. Always the trading copy.
    async deploy(params = {}) {
      const dir = dataDir("trade")
      return deploy(bridgeContext(dir, (compileParams) => this.compile({ ...compileParams, copy: "trade" })), params)
    },

    async stop(params = {}) {
      const dir = dataDir("trade")
      return stop(bridgeContext(dir), params)
    },

    async limits(params = {}) {
      return limits(bridgeContext(dataDir("trade")), params)
    },

    // The owner's answer to an order a plan asked about (confirm.js).
    async answer(params = {}) {
      return answer(bridgeContext(dataDir("trade")), params)
    },

    // The plan's newest TradingView alert, for its EA (confirm.js writeSignal).
    async signal(params = {}) {
      return signal(bridgeContext(dataDir("trade")), params)
    },

    // The plan's high-impact news times, for its EA (confirm.js writeNews).
    async news(params = {}) {
      return news(bridgeContext(dataDir("trade")), params)
    },

    async bridgeSend(params = {}) {
      const dir = dataDir("trade")
      return bridgeSend(bridgeContext(dir), params)
    },

    // The mock's sign-in goes through the same steps as a real one
    // (login.js): the password is fetched once and the start-up file is
    // written and taken away again. Nothing reads the file. Every account
    // "signs in"; it is a demo one when the server's name has "demo" in
    // it, and a real one otherwise (still a mock: no money exists here).
    async login(params = {}, deps = {}) {
      const dir = dataDir("trade")
      return login({
        dataDir: dir, mock: true, now, waitMs: 0,
        start: async (_iniFile, plan) => {
          const account = { login: plan.login, server: plan.server, account_mode: /demo/i.test(plan.server) ? "demo" : "real" }
          const file = path.join(dir, ...MOCK_ACCOUNT.split("/"))
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.writeFileSync(file, `${JSON.stringify(account)}\n`)
          writeMockState(dir, `signed in to ${plan.login} on ${plan.server}`)
          return { restarted: true, mock: true }
        }
      }, params, deps)
    },

    // The minute tick (keeper.js). Null when MetaTrader is not here.
    async bridgeTick() {
      const copy = copyAt("trade")
      return copy ? tick(bridgeContext(copy.dataDir)) : null
    },

    // The orders waiting for an answer, and nothing else: one folder read,
    // for the keeper's look between ticks.
    async proposals() {
      const copy = copyAt("trade")
      return copy ? readProposals(copy.dataDir) : []
    },

    // The mock has no terminal to start: "resuming" writes the state a
    // restarted one would report, like every other mock restart.
    async resume(options = {}) {
      const copy = copyAt("trade")
      return copy ? resumeTrade(bridgeContext(copy.dataDir), options) : null
    }
  }
}
