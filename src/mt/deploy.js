// mt.deploy, mt.stop, mt.limits, mt.bridge.send and the minute tick, the same for
// every driver. A driver hands in what differs:
//
//   dataDir    the trading copy's data folder
//   compile    its own compile ({ path } in, the mt.compile answer out)
//   restart    stop the trading terminal if we started it, start it again
//              on the `cma` profile; the mock writes a made-up state.txt
//   mock, now
//
// The order inside a deploy matters. The EA is compiled first, so a plan
// whose EA does not build changes nothing on the machine. The terminal is
// down while the profile is rewritten: MT4 saves its open charts over the
// profile when it closes, and would write ours away.

import fs from "node:fs"
import path from "node:path"

import {
  accountLimits, BRIDGE_EXPERT, deployFiles, deployPlan, LIMITS_FILE, limitsFiles, parseLimits, readState, refreshLimits,
  stopFiles, writeCommand
} from "./bridge.js"
import { applyAnswersMock, pruneConfirmFiles, readConfirmResults, readProposals, writeAnswer, writeNews, writeSignal } from "./confirm.js"
import { BRIDGE_DIR, writeFile } from "./drivers/shared.js"
import { MQL4_SOURCE_DIR } from "./includes.js"

const RESULTS_DIR = `${BRIDGE_DIR}/results`
const RESULT_KEEP_MS = 24 * 60 * 60_000

function expertPath(name, extension) {
  return `MQL4/Experts/${name}.${extension}`
}

function has(dataDir, relative) {
  return fs.existsSync(path.join(dataDir, ...relative.split("/")))
}

// The bridge EA, from this companion's own package, compiled when it is
// new here or has changed.
export async function ensureBridge(ctx, { sourceDir = MQL4_SOURCE_DIR } = {}) {
  const wanted = fs.readFileSync(path.join(sourceDir, `${BRIDGE_EXPERT}.mq4`))
  const target = path.join(ctx.dataDir, "MQL4", "Experts", `${BRIDGE_EXPERT}.mq4`)
  let current = null
  try {
    current = fs.readFileSync(target)
  } catch {
    // Not there yet.
  }
  const same = current !== null && current.equals(wanted)
  if (same && has(ctx.dataDir, expertPath(BRIDGE_EXPERT, "ex4"))) return
  if (!same) {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, wanted)
  }
  const compiled = await ctx.compile({ path: expertPath(BRIDGE_EXPERT, "mq4") })
  if (!compiled.ok) throw new Error("The bridge EA did not compile on this machine, so nothing was started.")
}

export async function deploy(ctx, params = {}) {
  // Checked before anything is written: a deploy that would be refused
  // leaves the machine as it was.
  const plan = deployPlan(params)
  accountLimits(params.account_limits ?? params.account)

  let compiled = null
  if (typeof params.source === "string") {
    writeFile(ctx.dataDir, { path: expertPath(plan.expert, "mq4"), content: params.source })
    compiled = await ctx.compile({ path: expertPath(plan.expert, "mq4") })
    // Compile errors are an answer, as in mt.compile: the caller fixes the
    // source and deploys again. Nothing else has changed.
    if (!compiled.ok) return { ok: false, deployed: false, compile: compiled, detail: "The plan's EA did not compile." }
  } else if (!has(ctx.dataDir, expertPath(plan.expert, "ex4"))) {
    throw new Error(`${plan.expert} has not been compiled in the trading copy yet. Write and compile it there first, or send its source with the deploy.`)
  }
  await ensureBridge(ctx)

  const written = deployFiles(ctx.dataDir, params, { now: ctx.now() })
  const terminal = await ctx.restart({ record: written.record, lastAction: `deployed ${plan.expert} (${plan.magic})` })
  return {
    ok: true, deployed: true, compile: compiled,
    plan: written.plan, inputs_file: written.inputs_file, profile: written.profile, charts: written.charts,
    limits: written.limits, terminal, bridge: readState(ctx.dataDir, { now: ctx.now() })
  }
}

export async function stop(ctx, params = {}) {
  const written = stopFiles(ctx.dataDir, params, { now: ctx.now() })
  // Nothing was running under our record: there is no terminal of ours to
  // restart either.
  const terminal = written.record
    ? await ctx.restart({ record: written.record, lastAction: written.stopped.length ? `stopped ${written.stopped.join(", ")}` : null })
    : { restarted: false }
  return {
    ok: true, stopped: written.stopped, all: params.all === true, charts: written.charts, limits: written.limits,
    // Said out loud because "stop" is easy to hear as "close everything".
    detail: "The plan takes no new orders. Trades already open keep their stop and target; closing them is the bridge command close_all.",
    terminal, bridge: readState(ctx.dataDir, { now: ctx.now() })
  }
}

// The account's limits as the server has them now, written at once
// (bridge.js limitsFiles). No restart, and nothing but the two bridge
// files is touched.
export async function limits(ctx, params = {}) {
  const written = limitsFiles(ctx.dataDir, params, { now: ctx.now() })
  return {
    ok: true, updated: written.updated, ignored: written.ignored, kept: written.kept,
    limits: written.limits, written: written.written
  }
}

// The owner's answer to an order the plan asked about, written for the EA
// (confirm.js writeAnswer). The EA applies it on its next tick; the mock
// applies it at its next minute tick.
export async function answer(ctx, params = {}) {
  return { ok: true, ...writeAnswer(ctx.dataDir, params, { now: ctx.now() }) }
}

export async function signal(ctx, params = {}) {
  return { ok: true, ...writeSignal(ctx.dataDir, params, { now: ctx.now() }) }
}

export async function news(ctx, params = {}) {
  return { ok: true, ...writeNews(ctx.dataDir, params) }
}

export async function bridgeSend(ctx, params = {}) {
  const command = writeCommand(ctx.dataDir, params, { now: ctx.now() })
  if (ctx.afterCommand) await ctx.afterCommand(command)
  return { ok: true, sent: true, command }
}

function pruneResults(dataDir, nowMs) {
  const dir = path.join(dataDir, ...RESULTS_DIR.split("/"))
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      if (nowMs - fs.statSync(file).mtimeMs > RESULT_KEEP_MS) fs.rmSync(file, { force: true })
    } catch {
      // Gone already.
    }
  }
}

// The minute tick: push the limits' expiry forward and read what the
// terminal says. Returns what PR 5 (heartbeat lost) and PR 27 (per-plan
// state) need: { refreshed, alive, age_seconds, state, deployed,
// limits_fresh }.
export async function tick(ctx) {
  const refreshed = refreshLimits(ctx.dataDir, { now: ctx.now() })
  if (ctx.beforeRead) await ctx.beforeRead()
  pruneResults(ctx.dataDir, ctx.now())
  if (ctx.mock) {
    const limits = parseLimits(readLimits(ctx.dataDir))
    applyAnswersMock(ctx.dataDir, {
      now: ctx.now(), prices: ctx.mockPrices?.() ?? {},
      confirmDefault: (magic) => limits?.plans[String(magic)]?.confirm_default ?? "skip"
    })
  }
  pruneConfirmFiles(ctx.dataDir, ctx.now())
  return {
    refreshed, ...readState(ctx.dataDir, { now: ctx.now() }),
    // Orders waiting for the owner, and what came of answers: carried to
    // the server on the heartbeat (keeper.js report).
    proposals: readProposals(ctx.dataDir),
    confirm_results: readConfirmResults(ctx.dataDir)
  }
}

function readLimits(dataDir) {
  try {
    return fs.readFileSync(path.join(dataDir, ...LIMITS_FILE.split("/")), "utf8")
  } catch {
    return null
  }
}
