// The two real drivers: `wine` (Linux cloud machine, macOS and Linux
// desktop) and `native` (Windows). They make the same calls and differ only
// in how a Windows program is started and where the terminal sits.
//
// UNVERIFIED: no real terminal has been driven by this code. The spike in
// docs/mt4-spikes.md has not been run, so the install switches, the
// MetaEditor command line and the Windows data-folder lookup are the
// documented ones and nothing more. Rails only switches a real driver on for
// an account after the spike passes.

import fs from "node:fs"
import path from "node:path"

import { PROFILE, readDeployed, readState, START_INI, writeProfile } from "../bridge.js"
import { readProposals } from "../confirm.js"
import { answer, bridgeSend, deploy, news, signal, ensureBridge, limits, stop, tick } from "../deploy.js"
import { syncIncludes } from "../includes.js"
import {
  COPIES, copyName, findNativeInstall, findWineInstall, isTerminalDir, MAC_WINE64, macWinePrefix,
  METAEDITOR_EXE, nativeDataDir, TERMINAL_EXE, terminalDirsUnder
} from "../layout.js"
import { login } from "../login.js"
import { windowsRelative } from "../paths.js"
import { runProgram } from "../proc.js"
import { forgetStalePid, resumeTrade } from "../resume.js"
import { startTerminal, stopTerminal } from "../terminal_proc.js"
import { runTests } from "../tester.js"
import { compileAnswer, compileTarget, describeCopy, writeFile } from "./shared.js"

// The guide's limit for one compile (section 4).
export const COMPILE_TIMEOUT_MS = 90_000
const INSTALL_TIMEOUT_MS = 10 * 60_000
const MAX_INSTALLER_BYTES = 200 * 1024 * 1024
const INSTALLER_NAME = "mt4setup.exe"
// On a paired computer the companion never runs a program from wherever the
// server points: only MetaQuotes' own download host, or a file the person
// put in the MetaTrader folder themselves. A cloud machine is ours, and
// takes the installer the server names (a broker's own build).
const LOCAL_INSTALLER_HOSTS = new Set(["download.mql5.com"])
// Logs are not part of a terminal worth copying, and a running one holds
// them open.
const NOT_COPIED = new Set(["logs"])

function onPath(name, env) {
  for (const dir of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // Not in this one.
    }
  }
  return null
}

function copyTerminal(from, to) {
  fs.mkdirSync(to, { recursive: true })
  fs.cpSync(from, to, {
    recursive: true,
    filter: (source) => !(path.dirname(source) === from && NOT_COPIED.has(path.basename(source)))
  })
}

export function createTerminalDriver({
  name, env, platform, home, hosted, root, run = runProgram, fetchImpl = globalThis.fetch,
  now = Date.now, terminal = { start: startTerminal, stop: stopTerminal }
}) {
  const wine = name === "wine"
  const ownPrefix = path.join(root, "prefix")

  // The person's own terminal, on a paired computer only. A cloud machine
  // has nothing but what mt.install put on its volume.
  function existingInstall() {
    if (hosted) return null
    if (wine) {
      const found = findWineInstall({ env, platform, home })
      return found && { ...found, dataDir: found.installDir }
    }
    const installDir = findNativeInstall({ env })
    return installDir && { prefix: null, installDir, dataDir: nativeDataDir(installDir, env) }
  }

  function copyAt(copy) {
    const dir = path.join(root, copy)
    if (isTerminalDir(dir)) {
      // A copy we made runs in portable mode: its data is beside it. Under
      // Wine it runs in the prefix it was installed from.
      const prefix = wine ? (fs.existsSync(ownPrefix) ? ownPrefix : existingInstall()?.prefix || ownPrefix) : null
      return { installDir: dir, dataDir: dir, portable: true, existing: false, prefix }
    }
    if (copy !== "trade") return null
    const found = existingInstall()
    return found && { ...found, portable: false, existing: true }
  }

  function requireCopy(copy) {
    const found = copyAt(copyName(copy))
    if (!found) throw new Error("MetaTrader is not installed on this machine yet.")
    return found
  }

  function wineBin() {
    if (env.CMA_MT_WINE) return env.CMA_MT_WINE
    if (platform === "darwin") return MAC_WINE64
    return onPath("wine", env) || "wine"
  }

  // How a Windows program is started here: [command, args, env].
  function launch(exe, args, prefix) {
    if (!wine) return [exe, args, env]
    const wineEnv = { ...env, WINEPREFIX: prefix || (platform === "darwin" ? macWinePrefix(env, home) : ownPrefix), WINEDEBUG: env.WINEDEBUG || "-all" }
    // A cloud machine has no screen; the image carries xvfb for exactly this.
    const xvfb = platform === "linux" && !env.DISPLAY ? onPath("xvfb-run", env) : null
    return xvfb ? [xvfb, ["-a", wineBin(), exe, ...args], wineEnv] : [wineBin(), [exe, ...args], wineEnv]
  }

  async function download(url, to) {
    const response = await fetchImpl(url, { redirect: "follow" })
    if (!response.ok) throw new Error(`The MetaTrader installer could not be downloaded (HTTP ${response.status}).`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > MAX_INSTALLER_BYTES) throw new Error("The MetaTrader installer is larger than expected, so it was not run.")
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.writeFileSync(to, bytes, { mode: 0o700 })
    return to
  }

  // The installer to run, or a plain reason there is none.
  async function installerFor(params) {
    if (params.installer_path) {
      const file = path.resolve(String(params.installer_path))
      const allowed = hosted || file.startsWith(root + path.sep)
      if (!allowed || path.extname(file).toLowerCase() !== ".exe" || !fs.existsSync(file)) {
        throw new Error("That MetaTrader installer is not on this machine where the companion may run it.")
      }
      return file
    }
    if (params.installer_url) {
      let url
      try {
        url = new URL(String(params.installer_url))
      } catch {
        throw new Error("The MetaTrader installer address is not a web address.")
      }
      if (url.protocol !== "https:") throw new Error("The MetaTrader installer must come over https.")
      if (!hosted && !LOCAL_INSTALLER_HOSTS.has(url.hostname)) {
        throw new Error("On your own computer the companion only downloads MetaTrader from MetaQuotes. Install your broker's MetaTrader 4 yourself, then try again.")
      }
      return download(url.href, path.join(root, INSTALLER_NAME))
    }
    throw new Error("MetaTrader 4 was not found on this machine, and no installer was named. Install MetaTrader 4, then try again.")
  }

  async function runInstaller(installer) {
    if (wine) fs.mkdirSync(ownPrefix, { recursive: true })
    const [command, args, runEnv] = launch(installer, ["/auto"], wine ? ownPrefix : null)
    const result = await run(command, args, { cwd: path.dirname(installer), env: runEnv, timeoutMs: INSTALL_TIMEOUT_MS })
    if (result.spawnError) throw new Error(`The MetaTrader installer could not be started: ${result.spawnError}`)
    if (result.timedOut) throw new Error("The MetaTrader installer did not finish in 10 minutes.")

    // The exit code says little under Wine; a terminal.exe on the disk is
    // the proof.
    if (wine) {
      for (const folder of ["Program Files (x86)", "Program Files"]) {
        const [installDir] = terminalDirsUnder(path.join(ownPrefix, "drive_c", folder))
        if (installDir) return installDir
      }
    } else {
      const installDir = findNativeInstall({ env })
      if (installDir) return installDir
    }
    throw new Error("The MetaTrader installer ran, but no terminal was found afterwards.")
  }

  // The trading terminal, stopped if this companion had started it and
  // started again on the `cma` profile. It is not waited for: it runs until
  // the next deploy or stop. /portable only for a copy that keeps its data
  // beside itself; a Windows install with its data elsewhere is started the
  // way its owner starts it.
  //
  // `iniFile` is the start-up file to launch with: the standing one, or for
  // a sign-in the one-time file that also names the account (login.js).
  async function restartTrade(copy, iniFile = null) {
    fs.mkdirSync(root, { recursive: true })
    const pidFile = path.join(root, "trade.pid")
    const stopped = terminal.stop(pidFile, { platform })
    const beside = copy.dataDir === copy.installDir
    const ini = iniFile || path.join(copy.dataDir, ...START_INI.split("/"))
    const args = [...(beside ? ["/portable"] : []), `/profile:${PROFILE}`, beside ? windowsRelative(copy.dataDir, ini) : ini]
    const exe = wine ? TERMINAL_EXE : path.join(copy.installDir, TERMINAL_EXE)
    const [command, commandArgs, runEnv] = launch(exe, args, copy.prefix)
    const started = await terminal.start(command, commandArgs, { cwd: copy.installDir, env: runEnv, pidFile })
    if (started.spawnError) {
      throw new Error(wine
        ? `Wine could not be started on this machine: ${started.spawnError}`
        : `MetaTrader could not be started: ${started.spawnError}`)
    }
    return { restarted: true, was_running: stopped, mock: false }
  }

  const bridgeContext = (copy, compile) => ({
    dataDir: copy.dataDir, mock: false, now, compile,
    restart: () => restartTrade(copy)
  })

  return {
    name,
    mock: false,

    // An MT4 that is already here is used where it stands, and never
    // reinstalled. Only when there is none does an installer run. Copies
    // default to both on a cloud machine and to `trade` on a paired
    // computer, where a second copy of someone's terminal is theirs to ask
    // for (the backtest PR does).
    async install(params = {}) {
      const wanted = Array.isArray(params.copies) && params.copies.length
        ? [...new Set(params.copies.map((copy) => copyName(copy)))]
        : (hosted ? COPIES : ["trade"])

      let source = "existing"
      let trade = copyAt("trade")
      if (!trade) {
        const installed = await runInstaller(await installerFor(params))
        source = "installer"
        // Under Wine the fresh install becomes the portable `trade` copy on
        // the volume; on Windows it stays where the installer put it.
        if (wine) copyTerminal(installed, path.join(root, "trade"))
        trade = copyAt("trade")
      }
      if (wanted.includes("tester") && !copyAt("tester")) copyTerminal(trade.installDir, path.join(root, "tester"))

      return { installed: true, source, copies: COPIES.filter((copy) => copyAt(copy)) }
    },

    async status() {
      const copies = Object.fromEntries(COPIES.map((copy) => [copy, describeCopy(copyAt(copy))]))
      const trade = copyAt("trade")
      const answer = { installed: copies.trade.installed, copies, bridge: trade ? readState(trade.dataDir, { now: now() }) : null }
      if (wine) {
        const bin = wineBin()
        answer.wine = { found: path.isAbsolute(bin) ? fs.existsSync(bin) : Boolean(onPath(bin, env)) }
      }
      return answer
    },

    async write(params = {}) {
      return writeFile(requireCopy(params.copy).dataDir, params)
    },

    async compile(params = {}) {
      const copy = requireCopy(params.copy)
      const target = compileTarget(copy.dataDir, params)
      syncIncludes(copy.dataDir)
      // The old log goes first: a compiler that dies before writing one must
      // not be answered with last time's "0 errors".
      fs.rmSync(target.log, { force: true })

      // Relative, backslashed names from the data folder, as in the guide.
      // A Windows install whose data is elsewhere is given full paths and
      // told where its MQL4 folder is.
      const beside = copy.dataDir === copy.installDir
      const name = (file) => (beside ? windowsRelative(copy.dataDir, file) : file)
      const args = [`/compile:${name(target.source)}`, `/log:${name(target.log)}`]
      if (!beside) args.push(`/include:${path.join(copy.dataDir, "MQL4")}`)

      const exe = wine ? METAEDITOR_EXE : path.join(copy.installDir, METAEDITOR_EXE)
      const [command, commandArgs, runEnv] = launch(exe, args, copy.prefix)
      const result = await run(command, commandArgs, { cwd: copy.installDir, env: runEnv, timeoutMs: COMPILE_TIMEOUT_MS })

      if (result.spawnError) {
        throw new Error(wine
          ? `Wine could not be started on this machine: ${result.spawnError}`
          : `MetaEditor could not be started: ${result.spawnError}`)
      }
      return compileAnswer(copy.dataDir, target, {
        timedOut: result.timedOut,
        detail: result.timedOut ? "MetaEditor did not finish in 90 seconds and was stopped." : null
      })
    },

    // One Strategy Tester run per symbol, each started from its own
    // settings file and each on its own clock (tester.js). The terminal
    // closes itself when the test ends (TestShutdownTerminal=true), which
    // is why this is only ever the portable `tester` copy: the copy is
    // looked up by that name here, not taken from the caller, and a machine
    // without one is told so rather than tested in the terminal that trades.
    async test(params = {}) {
      const copy = copyAt("tester")
      if (!copy || copy.existing || copy.installDir !== path.join(root, "tester")) {
        throw new Error('The backtest copy of MetaTrader is not on this machine yet. Install it first (mt.install with copies: ["tester"]).')
      }
      const exe = wine ? TERMINAL_EXE : path.join(copy.installDir, TERMINAL_EXE)
      return runTests(copy.dataDir, params, {
        mock: false,
        runOne: async (test, plan) => {
          const ini = windowsRelative(copy.dataDir, path.join(copy.dataDir, ...test.ini.split("/")))
          const [command, args, runEnv] = launch(exe, ["/portable", ini], copy.prefix)
          const result = await run(command, args, { cwd: copy.installDir, env: runEnv, timeoutMs: plan.timeoutMs })
          if (result.spawnError) {
            throw new Error(wine
              ? `Wine could not be started on this machine: ${result.spawnError}`
              : `MetaTrader could not be started: ${result.spawnError}`)
          }
          return { timedOut: result.timedOut }
        }
      })
    },

    // The plan's EA, inputs, limits and charts into the trading copy, then
    // the terminal (re)started on them (deploy.js). UNVERIFIED on a real
    // terminal, like the rest of this driver.
    async deploy(params = {}) {
      const copy = requireCopy("trade")
      return deploy(bridgeContext(copy, (compileParams) => this.compile({ ...compileParams, copy: "trade" })), params)
    },

    async stop(params = {}) {
      return stop(bridgeContext(requireCopy("trade")), params)
    },

    async limits(params = {}) {
      return limits(bridgeContext(requireCopy("trade")), params)
    },

    // The owner's answer to an order a plan asked about (confirm.js).
    async answer(params = {}) {
      return answer(bridgeContext(requireCopy("trade")), params)
    },

    // The plan's newest TradingView alert, for its EA (confirm.js writeSignal).
    async signal(params = {}) {
      return signal(bridgeContext(requireCopy("trade")), params)
    },

    // The plan's high-impact news times, for its EA (confirm.js writeNews).
    async news(params = {}) {
      return news(bridgeContext(requireCopy("trade")), params)
    },

    async bridgeSend(params = {}) {
      return bridgeSend(bridgeContext(requireCopy("trade")), params)
    },

    // Sign the trading terminal in to an account (login.js): the bridge
    // and its chart are put in place first, so the terminal that starts
    // can say which account it is on. `deps.fetchPassword` is the one-time
    // read from the server. UNVERIFIED on a real terminal.
    async login(params = {}, deps = {}) {
      const copy = requireCopy("trade")
      const ctx = bridgeContext(copy, (compileParams) => this.compile({ ...compileParams, copy: "trade" }))
      return login({
        dataDir: copy.dataDir, mock: false, now, waitMs: deps.waitMs, sleep: deps.sleep,
        prepare: async () => {
          await ensureBridge(ctx)
          // No plan was ever deployed here: a profile with only the
          // bridge's chart. One that exists is left as the deploy wrote it.
          if (!readDeployed(copy.dataDir)) writeProfile(copy.dataDir, { plans: {} })
        },
        start: (iniFile) => restartTrade(copy, iniFile)
      }, params, deps)
    },

    // The minute tick (keeper.js). Null when MetaTrader is not here.
    async bridgeTick() {
      const copy = copyAt("trade")
      return copy ? tick(bridgeContext(copy)) : null
    },

    // The orders waiting for an answer, and nothing else: one folder read,
    // for the keeper's look between ticks.
    async proposals() {
      const copy = copyAt("trade")
      return copy ? readProposals(copy.dataDir) : []
    },

    // After a restart of the machine or the companion: deployed plans and
    // a terminal that is not answering, so it is started again (resume.js).
    // Null when MetaTrader is not here.
    async resume(options = {}) {
      const copy = copyAt("trade")
      if (!copy) return null
      const pidFile = path.join(root, "trade.pid")
      return resumeTrade({ ...bridgeContext(copy), forgetStalePid: () => forgetStalePid(pidFile, { now }) }, options)
    }
  }
}
