// The minute timer that keeps deployed plans allowed to trade.
//
// The in-terminal guard refuses every new order once the limits file's
// expires_epoch has passed. Each minute this rewrites the file, from the
// last limits the server sent, with the expiry pushed three minutes on. So
// a companion that is running keeps its plans trading, and one that has
// died, been unpaired or lost its machine stops them within minutes,
// without anyone having to notice.
//
// The same tick reads state.txt, what the bridge EA in the terminal last
// reported. bridgeState() is the one call for whoever needs it next: the
// per-plan runtime, and the keeper below.
//
// The keeper is also what keeps the plans' machine going:
//
//   * When it starts, a terminal with deployed plans that is not answering
//     is started again (resume.js): a reboot or a crash does not leave the
//     plans down until somebody deploys again.
//   * A terminal that stays silent for RESTART_AFTER_TICKS minutes is
//     started again, once per silence.
//   * A paired computer is asked not to sleep while a plan is deployed
//     (awake.js). A cloud machine reads activePlans() instead, and does
//     not idle to sleep (src/hosted.js).
//   * report() is what the companion's heartbeat tells the server about
//     the terminal (`mt`), which is how a lost heartbeat is noticed there.
//   * An order a plan is asking about does not wait for the next minute
//     and the next heartbeat. While plans are deployed the proposals
//     folder is looked at every few seconds, and one not seen before
//     calls `onProposal`, which the runner wires to its heartbeat. On a
//     real account every order waits for the server's answer, so this is
//     what keeps that wait to seconds. At most one early heartbeat every
//     EARLY_BEAT_GAP_MS, however many proposals arrive.

import { createAwake } from "./awake.js"
import { LIMITS_REFRESH_MS } from "./bridge.js"
import { getDriver } from "./driver.js"
import { isHosted } from "../hosted_status.js"

// The bridge's heartbeat is "alive" for two minutes (bridge.js). Five
// silent ticks is past any terminal start under Wine.
export const RESTART_AFTER_TICKS = 5
const ALIVE_FOR_S = 120
// How often the proposals folder is looked at between ticks, and the least
// time between two early heartbeats.
export const PROPOSAL_WATCH_MS = 3_000
export const EARLY_BEAT_GAP_MS = 5_000

// { refreshed, alive, age_seconds, state, deployed, limits_fresh }, or null
// when there is no MetaTrader on this machine. Refreshes the limits as it
// reads: asking how the plans are is also keeping them alive.
export async function bridgeState(overrides = {}) {
  return getDriver(overrides).bridgeTick()
}

// What the heartbeat carries about each plan, from the bridge's state.txt
// (bridge.js parseState): numbers, the last action and the open orders as
// the guard needs them (ticket, symbol, type, lots, stop). No account
// number, no password. At most MAX_PLAN_STATES plans, 50 orders each.
export const MAX_PLAN_STATES = 20
const MAX_ORDERS = 50

export function planStates(state) {
  if (!state?.plans) return { plan_states: [] }
  const plans = Object.values(state.plans).slice(0, MAX_PLAN_STATES).map((plan) => ({
    magic: plan.magic,
    heartbeat_epoch: plan.heartbeat_epoch,
    charts: plan.charts,
    open_positions: plan.open_positions,
    pending_orders: plan.pending_orders,
    open_lots: plan.open_lots,
    floating_pnl: plan.floating_pnl,
    closed_pnl_today: plan.closed_pnl_today,
    orders_today: plan.orders_today,
    last_action_epoch: plan.last_action_epoch,
    last_action: plan.last_action ? String(plan.last_action).slice(0, 200) : null,
    orders: (plan.positions || []).slice(0, MAX_ORDERS).map(({ ticket, symbol, type, lots, sl }) => ({ ticket, symbol, type, lots, sl }))
  }))
  const account = state.account || {}
  return {
    plan_states: plans,
    account_state: {
      server_time: account.server_time ?? null, currency: account.currency ?? null, balance: account.balance ?? null,
      equity: account.equity ?? null, closed_pnl_today: account.closed_pnl_today ?? null
    }
  }
}

// Start the terminal again if plans are deployed and it is not answering.
// Null when there is no MetaTrader on this machine.
export async function resumePlans(overrides = {}, options = {}) {
  return getDriver(overrides).resume(options)
}

// Starts the timer. Returns { stop, activePlans, report, tick, watch }.
// A machine with no MetaTrader, or none deployed, costs a few file lookups
// a minute.
//
// `awake` is the keep-awake request for a paired computer; null on a cloud
// machine, and for the mock terminal, which has nothing to keep running.
//
// `onProposal` is called when a proposal turns up that no heartbeat has
// been asked for yet; `watchMs` is how often the folder is looked at
// between ticks (0: only on the tick).
export function startBridgeKeeper({
  log = () => {}, everyMs = LIMITS_REFRESH_MS, overrides = {}, now = overrides.now || Date.now, awake,
  onProposal = null, watchMs = PROPOSAL_WATCH_MS
} = {}) {
  // A setting nobody can run with (an unknown CMA_MT_DRIVER) is said by the
  // first tick, not thrown at the companion's start.
  let mock = false
  try {
    mock = getDriver(overrides).mock
  } catch {
    mock = false
  }
  const hosted = overrides.hosted ?? isHosted()
  const keepAwake = awake === undefined ? (hosted || mock ? null : createAwake({ log })) : awake

  let lastProblem = null
  let last = null
  let lastAt = null
  let silentTicks = 0
  let restartedThisSilence = false
  let first = true

  const active = () => (last?.deployed || []).filter((plan) => !plan.stopped).length

  // Proposal ids an early heartbeat was already asked for. One that turns
  // up inside the gap is left unmarked, so the next look asks for it.
  const announced = new Set()
  let lastEarlyAt = null
  const notice = (proposals) => {
    const ids = (proposals || []).map((proposal) => String(proposal.id))
    for (const id of announced) if (!ids.includes(id)) announced.delete(id)
    const fresh = ids.filter((id) => !announced.has(id))
    if (fresh.length === 0 || !onProposal) return false
    if (lastEarlyAt !== null && now() - lastEarlyAt < EARLY_BEAT_GAP_MS) return false
    fresh.forEach((id) => announced.add(id))
    lastEarlyAt = now()
    // Never awaited and never thrown from: a heartbeat that fails is the
    // runner's to say, and the regular one carries the proposal anyway.
    Promise.resolve().then(onProposal).catch(() => {})
    return true
  }

  // Between ticks: only the proposals folder, and only while a plan is
  // deployed. What it finds is what report() sends.
  const watch = async () => {
    if (!onProposal || !last || active() === 0) return false
    try {
      const proposals = await getDriver(overrides).proposals()
      last = { ...last, proposals }
      return notice(proposals)
    } catch {
      return false
    }
  }

  const said = (resumed) => {
    if (!resumed?.resumed) return
    log(`  · MetaTrader was not running — started it again with ${resumed.plans === 1 ? "its plan" : `its ${resumed.plans} plans`}.`)
  }

  const run = async () => {
    try {
      if (first) {
        first = false
        said(await resumePlans(overrides))
      }
      last = await bridgeState(overrides)
      lastAt = now()
      lastProblem = null
      keepAwake?.sync(active() > 0)
      if (active() > 0) notice(last.proposals)

      if (active() > 0 && !last.alive) {
        silentTicks += 1
        if (silentTicks >= RESTART_AFTER_TICKS && !restartedThisSilence) {
          restartedThisSilence = true
          log(`! MetaTrader has not answered for ${silentTicks} minutes — starting it again.`)
          said(await resumePlans(overrides, { force: true }))
        }
      } else {
        silentTicks = 0
        restartedThisSilence = false
      }
    } catch (error) {
      // Said once per problem, not once a minute. Nothing else to do: the
      // limits run out on their own, which is the safe way to fail.
      if (error.message !== lastProblem) log(`! MetaTrader limits were not refreshed: ${error.message}`)
      lastProblem = error.message
    }
  }
  run()
  const timer = setInterval(run, everyMs)
  timer.unref?.()
  const watcher = onProposal && watchMs > 0 ? setInterval(watch, watchMs) : null
  watcher?.unref?.()

  return {
    tick: run,
    // One look at the proposals folder; true when it asked for a heartbeat.
    watch,
    // How many plans are deployed and not stopped, as of the last tick.
    activePlans: active,
    // For the companion's heartbeat. Null when there is no MetaTrader here
    // or nothing is deployed: the server then hears nothing about one.
    // The age is the bridge's own heartbeat, carried forward to now.
    report() {
      if (!last || active() === 0) return null
      const age = last.age_seconds === null ? null : last.age_seconds + Math.max(0, Math.round((now() - lastAt) / 1000))
      return {
        alive: age !== null && age <= ALIVE_FOR_S,
        age_seconds: age,
        plans: active(),
        mock,
        awake: keepAwake ? keepAwake.status() : null,
        // Orders the plans are asking about, and what came of answers
        // (confirm.js). The server takes each id once.
        proposals: last.proposals ?? [],
        confirm_results: last.confirm_results ?? [],
        // Each plan's own figures from state.txt (planStates), for its card.
        ...planStates(last.state)
      }
    },
    stop() {
      clearInterval(timer)
      if (watcher) clearInterval(watcher)
      keepAwake?.stop()
    }
  }
}
