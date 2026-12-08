// mt.login: sign the trading terminal in to an account, once.
//
// The job that asks for this carries a server name, a login number and a
// one-time KEY. It never carries the password. The password is fetched
// from the server with the key (read once, deleted there on that read),
// held in memory for the length of this call, and put in exactly one place:
// a start-up settings file the terminal is launched with. That file is
// made readable by this user only, exists for the launch only, and is
// overwritten and deleted before this call answers, whatever happened.
// After that the account lives in MetaTrader's own profile on this machine,
// which is what lets the terminal sign in again after a restart with no
// password anywhere else.
//
// The password is never logged, never part of an answer, and taken out of
// any error text before it leaves here.
//
// Whether the sign-in worked is what the bridge EA in the terminal says
// (state.txt: connected, demo or real, and which login). Nothing here
// guesses: a terminal that does not confirm the account in time is
// answered as not signed in.
//
// UNVERIFIED on a real terminal (docs/mt4-spikes.md): that MT4 reads
// Login/Password/Server from a flat start-up file given on its command
// line, and that it then keeps the account in its profile.

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { parseSections, PROFILE, readDeployed, readState, STATE_FILE } from "./bridge.js"
import { buildIni } from "./ini.js"
import { activePlans } from "./resume.js"

export const LOGIN_INI_DIR = "config"
// How long the terminal gets to start, reach the broker and have the bridge
// report the account. Past any start under Wine.
export const LOGIN_WAIT_MS = 60_000
const POLL_MS = 2_000
const HIDDEN = "[password]"

const KEY = /^[A-Za-z0-9_-]{20,200}$/
const LOGIN = /^\d{1,20}$/
const SERVER = /^[\x20-\x7e]{1,120}$/

// What the job asked for, checked before anything is fetched or written.
export function loginPlan(params = {}) {
  const platform = String(params.platform ?? "mt4").toLowerCase()
  if (platform !== "mt4") throw new Error("Only MetaTrader 4 accounts can be signed in on this machine for now.")
  const server = String(params.server ?? "").trim()
  if (!SERVER.test(server)) throw new Error("The broker's server name is needed (plain letters, digits and punctuation).")
  const login = String(params.login ?? "").trim()
  if (!LOGIN.test(login)) throw new Error("The account's login number is needed (digits only).")
  const key = String(params.handoff_key ?? "")
  if (!KEY.test(key)) throw new Error("This sign-in has no one-time key. Start it again from Configure My AI.")
  return { platform, server, login, key }
}

// The start-up file for the launch. Flat, like MT4's own (bridge.js
// startIni): the profile and EA switches a normal start has, plus the
// account. buildIni refuses a value with a line break or a character the
// file cannot hold, and its refusal names the setting, never the value.
export function loginIni({ login, password, server }) {
  return buildIni({
    "": {
      Profile: PROFILE, Login: login, Password: password, Server: server,
      ExpertsEnable: true, ExpertsDllImport: false, ExpertsExpImport: false, ExpertsTrades: true
    }
  })
}

// Text with the password taken out, for an error on its way to the server.
export function scrub(text, password) {
  const said = String(text ?? "")
  return typeof password === "string" && password !== "" ? said.split(password).join(HIDDEN) : said
}

// Overwritten in place first, so the password is not left in the blocks a
// plain delete would only unlink. Never throws: a file that is already
// gone is the outcome wanted.
export function shred(file) {
  try {
    const size = fs.statSync(file).size
    const handle = fs.openSync(file, "r+")
    try {
      fs.writeSync(handle, Buffer.alloc(size, 0x20), 0, size, 0)
      fs.fsyncSync(handle)
    } finally {
      fs.closeSync(handle)
    }
  } catch {
    // Not there, or not ours to write: the delete below still runs.
  }
  fs.rmSync(file, { force: true })
  return !fs.existsSync(file)
}

// Runs `during(file)` with the start-up file on the disk, and takes the
// file away afterwards whatever `during` did. The name is random and the
// file is created new (never written over something else) and readable by
// this user only.
export async function withLoginIni(dataDir, text, during) {
  const dir = path.join(dataDir, LOGIN_INI_DIR)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `cma_login_${crypto.randomBytes(8).toString("hex")}.ini`)
  try {
    fs.writeFileSync(file, text, { encoding: "ascii", mode: 0o600, flag: "wx" })
    return await during(file)
  } finally {
    shred(file)
  }
}

// What the bridge last said about the account, with the two lines the
// state reader does not carry (which login, which server).
export function accountSeen(dataDir, { now } = {}) {
  const read = readState(dataDir, { now })
  if (!read.state) return null
  let raw = {}
  try {
    raw = parseSections(fs.readFileSync(path.join(dataDir, ...STATE_FILE.split("/")), "utf8")).sections.account || {}
  } catch {
    // Gone between the two reads: no login to compare.
  }
  const lastOf = (values) => (values && values.length ? values[values.length - 1] : null)
  return { ...read.state.account, login: lastOf(raw.login), server: lastOf(raw.server), mock: read.state.mock }
}

function confirmed(seen, plan, sinceEpoch) {
  return Boolean(seen) && seen.heartbeat_epoch >= sinceEpoch && seen.connected && seen.login === plan.login
}

// ctx is what a driver hands in:
//
//   dataDir   the trading copy's data folder
//   now       ms clock
//   prepare   (optional) put the bridge EA and its chart in place, so the
//             terminal that starts can report the account
//   start     (iniFile, plan) start the trading terminal on that file; the
//             mock writes the state a signed-in terminal would report
//   mock, waitMs, sleep
//
// `fetchPassword(key)` is the server call (api.js mtHandoff).
export async function login(ctx, params = {}, { fetchPassword } = {}) {
  const plan = loginPlan(params)
  // A terminal with plans on it is trading an account. Signing it in to
  // another one would move those plans there, so it is refused, not done.
  if (activePlans(readDeployed(ctx.dataDir)).length > 0) {
    throw new Error("Plans are running on this machine. Stop them before signing in to an account.")
  }
  if (typeof fetchPassword !== "function") throw new Error("This companion cannot fetch the one-time password. Update cma-agent.")

  const sleep = ctx.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const waitMs = ctx.waitMs ?? LOGIN_WAIT_MS
  let password = null
  try {
    password = await fetchPassword(plan.key)
    if (typeof password !== "string" || password === "") {
      throw new Error("The password for this sign-in was already used or has run out. Enter it again in Configure My AI.")
    }

    let bridgeReady = true
    if (ctx.prepare) {
      try {
        await ctx.prepare()
      } catch {
        // Without the bridge the terminal still starts; it just cannot be
        // heard confirming the account.
        bridgeReady = false
      }
    }

    const sinceEpoch = Math.floor(ctx.now() / 1000)
    let terminal = null
    let seen = null
    let iniFile = null
    await withLoginIni(ctx.dataDir, loginIni({ ...plan, password }), async (file) => {
      iniFile = file
      terminal = await ctx.start(file, plan)
      const deadline = ctx.now() + waitMs
      for (;;) {
        seen = accountSeen(ctx.dataDir, { now: ctx.now() })
        if (confirmed(seen, plan, sinceEpoch) || ctx.now() >= deadline) break
        await sleep(POLL_MS)
      }
    })

    const ok = confirmed(seen, plan, sinceEpoch)
    return {
      ok, connected: ok, server: plan.server, login: plan.login, platform: plan.platform,
      // Only what the terminal itself said, and only for this account.
      account_mode: ok ? seen.account_mode : null,
      balance: ok ? seen.balance : null,
      equity: ok ? seen.equity : null,
      currency: ok ? seen.currency : null,
      trade_allowed: ok ? seen.trade_allowed : null,
      label: ctx.mock ? "Mock terminal" : null,
      bridge_ready: bridgeReady,
      ini_removed: !fs.existsSync(iniFile),
      terminal,
      detail: ok ? null : (bridgeReady
        ? "MetaTrader did not confirm this account within a minute. Check the server name, the login and the password, then try again, or sign in on the machine yourself."
        : "MetaTrader was started with this account, but the bridge that reports on it could not be set up, so the sign-in could not be confirmed.")
    }
  } catch (error) {
    throw new Error(scrub(error?.message || String(error), password))
  } finally {
    password = null
  }
}
