// Which terminal this machine drives (docs/mt4-spikes.md).
//
//   mock    plain files and fixed rules; tests, dev, and every machine
//           until the spike has passed on a real terminal
//   wine    a real terminal under Wine: the Linux cloud machine, macOS and
//           Linux desktops
//   native  a real terminal on Windows
//
// CMA_MT_DRIVER names one. Left unset, Windows gets `native` and everything
// else `wine`. A name we do not know is refused rather than guessed at: a
// typo must never turn "mock" into a real terminal.

import os from "node:os"

import { HOME } from "../config.js"
import { isHosted } from "../hosted_status.js"
import { createMockDriver } from "./drivers/mock.js"
import { createTerminalDriver } from "./drivers/terminal.js"
import { mtRoot } from "./layout.js"

export const DRIVERS = ["mock", "wine", "native"]

export function driverName({ env = process.env, platform = process.platform } = {}) {
  const asked = String(env.CMA_MT_DRIVER || "").trim().toLowerCase()
  if (!asked) return platform === "win32" ? "native" : "wine"
  if (!DRIVERS.includes(asked)) throw new Error(`CMA_MT_DRIVER must be one of: ${DRIVERS.join(", ")}.`)
  if (asked === "native" && platform !== "win32") throw new Error("The native MetaTrader driver only runs on Windows.")
  return asked
}

// Built fresh for each command: the environment is read when the command
// runs, so nothing is cached from before a setting changed. `overrides` is
// for the tests (a fake platform, a fake program runner).
export function getDriver(overrides = {}) {
  const env = overrides.env || process.env
  const platform = overrides.platform || process.platform
  const hosted = overrides.hosted ?? isHosted()
  const home = overrides.home || os.homedir()
  const root = overrides.root || mtRoot({ env, hosted, agentHome: overrides.agentHome || HOME })
  const name = driverName({ env, platform })

  if (name === "mock") return createMockDriver({ root, now: overrides.now, prices: overrides.mockPrices })
  return createTerminalDriver({
    name, env, platform, home, hosted, root, run: overrides.run, fetchImpl: overrides.fetchImpl,
    now: overrides.now, terminal: overrides.terminal
  })
}
