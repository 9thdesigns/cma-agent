// Bringing the trading terminal back after this machine or this companion
// restarted.
//
// The list of deployed plans is already on the disk, in the MetaTrader
// folder (MQL4/Files/cma/deployed.json, written by mt.deploy and mt.stop),
// with the profile's charts and the inputs beside it. So nothing has to be
// sent again: when plans are deployed and the bridge in the terminal is not
// answering, the terminal is started on the `cma` profile, exactly as the
// deploy did.
//
// When the bridge IS answering (the companion restarted for an update and
// left the terminal running, as it is meant to), nothing is touched.
//
// The limits file is given a new expiry first, so the terminal comes up
// with plans that may trade rather than three minutes of refusals.

import fs from "node:fs"
import os from "node:os"

import { readDeployed, readState, refreshLimits } from "./bridge.js"

export function activePlans(record) {
  return Object.values(record?.plans || {}).filter((plan) => !plan.stopped).sort((a, b) => a.magic - b.magic)
}

// A pid file written before this machine last booted names a process that
// no longer exists, and its number may belong to something else by now.
// It is removed, so "stop the terminal we started" cannot hit a stranger.
export function forgetStalePid(pidFile, { now = Date.now, uptimeSeconds = os.uptime } = {}) {
  try {
    const bootedAt = now() - uptimeSeconds() * 1000
    if (fs.statSync(pidFile).mtimeMs >= bootedAt) return false
    fs.rmSync(pidFile, { force: true })
    return true
  } catch {
    return false
  }
}

// ctx is deploy.js's driver context (dataDir, now, restart), plus
// forgetStalePid where there is a real process. { resumed, running, plans,
// magics, terminal }.
export async function resumeTrade(ctx, { force = false } = {}) {
  const active = activePlans(readDeployed(ctx.dataDir))
  const magics = active.map((plan) => plan.magic)
  if (active.length === 0) return { resumed: false, running: false, plans: 0, magics }

  refreshLimits(ctx.dataDir, { now: ctx.now() })
  if (!force && readState(ctx.dataDir, { now: ctx.now() }).alive) {
    return { resumed: false, running: true, plans: active.length, magics }
  }
  if (ctx.forgetStalePid) ctx.forgetStalePid()
  const terminal = await ctx.restart({
    record: readDeployed(ctx.dataDir),
    lastAction: `restarted with ${active.length === 1 ? "1 plan" : `${active.length} plans`}`
  })
  return { resumed: true, running: true, plans: active.length, magics, terminal }
}
