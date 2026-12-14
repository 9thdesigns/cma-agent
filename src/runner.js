import os from "node:os"

import * as api from "./api.js"
import { readConfig } from "./config.js"
import { probeProfile, runCompletion, spawnEnvFor } from "./engine.js"
import { checkAuthStatus, forgetAuthStatus } from "./auth_status.js"
import { profileLockKey, withProfileLock } from "./profile_lock.js"
import {
  DEFAULT_PROFILE, defaultProfileSlug, describeAccount, listProfiles, resolveSlug, runtimeCatalogue,
  runtimeVersions, scanProfiles
} from "./profiles.js"
import { getRuntime, installedRuntimes, isInstalled, RUNTIMES } from "./runtimes/index.js"
import { browserTurnWorkspace } from "./runtimes/cursor.js"
import { loginCommand, signedOutError } from "./runtimes/shared.js"
import { resolveRepo, runCommand, COMMANDS } from "./repos.js"
import { MT_DISK_COMMANDS } from "./mt/commands.js"
import { startBridgeKeeper } from "./mt/keeper.js"
import { holdWorkdirs, keepDays, saveDeviceKeepDays, tidyMachine, TIDY_EVERY_MS } from "./tidy.js"
import { createDiskGuard } from "./disk.js"
import * as hosted from "./hosted.js"
import { classifySubscription, isHosted, LOGIN_KINDS } from "./hosted_status.js"
import { logProgressFailure } from "./progress_failure.js"
import { partialStream } from "./partial_delta.js"
import { VERSION } from "./version.js"
import { handleInstallerJob, INSTALLER_KINDS, respawnSelf } from "./installer.js"

const HEARTBEAT_MS = 30000
// Re-scan occasionally so a login that expired in the background shows as
// "signed out" in the web UI before someone tries to use it.
const RESCAN_MS = 10 * 60 * 1000

// Backoff for a server we can't reach. Capped low: this is a laptop closing
// its lid and reopening, not a service outage to ride out, and a user who
// reopens their machine expects it working within seconds.
const BACKOFF_START_MS = 2000
const BACKOFF_MAX_MS = 30000

// ---------------------------------------------------------------------------
// How many things at once.
//
// This loop used to be strictly serial: claim a job, run it to completion,
// claim the next. Anyone with three chat sessions open therefore had two of
// them sitting in a queue that expired after three minutes — and the error
// they were shown said the machine was offline, while the terminal in front of
// them was visibly working. Serial execution was the bug; the misleading error
// was only how it surfaced.
//
// The number comes from the Devices page, on the heartbeat, because that is
// where the person deciding is looking — and because a laptop is often not the
// machine they are sitting at. It applies without a restart: the pollers read
// it on every pass.
//
// Three by default, five at most: a coding turn is mostly waiting (on the
// model, on a network call, on a test suite) so three rarely means three busy
// cores, and the sixth is where a laptop stops being pleasant to use.
const DEFAULT_MAX_JOBS = 3
const MAX_JOBS_CEILING = 5

// Commands (list repos, ensure a checkout, push a branch) get their own
// allowance and their own poller. They spawn no model, cost no tokens and
// finish in seconds — but every coding turn OPENS with one, so putting them in
// the same queue as the runs they precede is a deadlock waiting to happen: the
// fourth session's `repo.ensure` waits behind three long completions, times
// out, and that session silently loses its working directory.
const MAX_COMMAND_JOBS = 4

function usable(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 1) return null
  return Math.min(Math.trunc(parsed), MAX_JOBS_CEILING)
}

// What this machine will actually run at once, given what the server asked for.
//
// Three inputs, in this order, and the order is the point:
//
//   CMA_MAX_JOBS   an explicit override for debugging. Wins outright.
//   the server     the "Jobs at once" setting on the Devices page — the one
//                  people use, and the only one they can reach from a browser.
//   local config   `cma-agent max-jobs <n>`, a ceiling the machine keeps for
//                  itself. Applied as a MINIMUM with the server's number, not
//                  as an alternative to it: an old laptop that says "two" must
//                  not be talked up to five from a web page, and a machine
//                  that says "five" must not override an account that wants
//                  fewer.
export function maxJobs(serverValue = null) {
  const override = usable(process.env.CMA_MAX_JOBS)
  if (override) return override

  const candidates = [usable(serverValue), usable(readConfig().maxJobs)].filter(Boolean)
  return candidates.length ? Math.min(...candidates) : DEFAULT_MAX_JOBS
}

export async function start({ log = console.log } = {}) {
  let installed = installedRuntimes()
  // A MetaTrader machine drives a trading terminal through the mt.* commands
  // and has no coding CLI by design, so there is none to reinstall and none
  // to stop for.
  const wantsCli = isHosted() && !hosted.runsWithoutCli()
  if (installed.length === 0 && wantsCli) {
    // On a laptop, exiting with the install links is right: a person is
    // there to follow them. On a machine Configure My AI runs, exiting just
    // stops the machine — the server wakes it, it stops again, and every
    // turn in between times out. Reinstall the runtime this machine was
    // built for instead, and report `runtime_broken` so dispatch waits.
    log("! The runtime this cloud machine was built for is missing — reinstalling it…")
    await hosted.repairRuntime({ log }).catch(() => {})
    installed = installedRuntimes()
  }
  if (installed.length === 0 && wantsCli) {
    log("! No coding CLI this companion can drive is installed on this machine.")
    for (const runtime of RUNTIMES) log(`    ${runtime.name}: ${runtime.install}`)
    return 1
  }
  // A laptop with nothing installed yet keeps running: the Devices page
  // picks its provider and installs it from there (src/installer.js).
  if (installed.length === 0 && hosted.runsWithoutCli()) {
    log("· MetaTrader machine: no coding CLI here, by design.")
  } else if (installed.length === 0) {
    log("· No coding CLI installed yet. Pick a provider for this computer on the Devices page and press Install.")
  }

  let versions = await runtimeVersions()
  // What this machine can run that the server could not have known — the
  // models somebody pulled themselves. Refreshed on every rescan below, so
  // `ollama pull` shows up in the web app's picker within ten minutes without
  // anyone restarting anything.
  let models = await runtimeCatalogue()

  // Say it even on success: a service started by launchd will be running the
  // copy we resolved, not whatever the user's terminal finds, and the two
  // disagreeing is worth seeing in the log before it causes confusion.
  for (const runtime of installed) {
    const advice = runtime.advice()
    if (advice) log(`  ${advice}`)
  }

  const summary = installed.map((r) => `${r.name} ${versions[r.id] || "?"}`).join(" · ")
  log(`cma-agent ${VERSION}${summary ? ` · ${summary}` : ""}`)
  log(`Host: ${os.hostname()}`)
  if (isHosted()) {
    log(`Hosted by Configure My AI — sleeps after ${Math.round(hosted.IDLE_MS / 60000)} idle minutes, checks for updates daily.`)
  }

  // Which accounts this process is holding, before it runs anything on them.
  //
  // The label is what someone typed months ago; the account is what the CLI
  // resolves right now, and the whole point of two logins is that spending the
  // wrong subscription must not be a thing you discover from a bill. Printed
  // from files rather than probes so startup stays instant — `cma-agent
  // accounts` is the same picture with the sign-in state checked.
  logAccounts(installed, log)

  let running = true
  // What the process ends with. A hosted machine ends with 0 to stop the
  // machine (idle) or RESTART_EXIT_CODE to be started again (updated).
  let exitCode = 0
  const stop = () => {
    running = false
    log("\nStopping — finishing anything in flight first.")
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)

  // How busy this machine is, for the hosted supervisor: how many runs are
  // in flight across both lanes, and when the last one started or ended.
  const activity = { inflight: 0, lastJobAt: Date.now() }
  // MetaTrader plans on this machine (src/mt/keeper.js, started below), and
  // whether the server says one is running here. Either one keeps a cloud
  // machine from idling to sleep: an EA only trades while its terminal is up.
  let mtKeeper = null
  let serverKeepAwake = false
  let supervisor = null
  if (isHosted()) {
    supervisor = hosted.supervise({
      activity, log,
      keepAwake: () => serverKeepAwake || (mtKeeper?.activePlans() ?? 0) > 0,
      exit: (code) => {
        exitCode = code
        running = false
      }
    })
  }

  // Mutable on purpose: the heartbeat below rewrites it when the Devices page
  // changes, and the pollers read it on every pass. That is what makes "run
  // four at once" take effect within one heartbeat instead of at the next
  // restart of a process someone may not be sitting in front of.
  const limits = { jobs: maxJobs(), paused: false }

  // Old files, and on a cloud machine the disk they sit on — see src/tidy.js
  // for what is removed and the proofs required first, and src/disk.js for
  // the three marks (warn, tidy now, refuse). A laptop gets the tidy pass
  // and no guard: its disk is its owner's.
  const runTidy = () => tidyMachine({ log }).catch(() => {})
  const diskGuard = isHosted() ? createDiskGuard({ tidy: runTidy, log }) : null

  const beat = async () => {
    // A cloud machine waiting to be suspended says nothing: to the server a
    // heartbeat from a machine it marked asleep means somebody started it.
    if (supervisor?.suspending()) return
    try {
      const data = await api.heartbeat({
        agentVersion: VERSION, runtimeVersions: versions, runtimeModels: models,
        // How full a cloud machine's disk is, so its page can say so before
        // a job has to be refused over it. One statfs call.
        diskUsedPct: diskGuard ? diskGuard.usedPct() : null,
        // What the trading terminal last said, when plans are deployed
        // here. The server marks the machine when this goes quiet.
        mt: mtKeeper?.report() ?? null
      })
      applySettings(data?.device, limits, log)
      serverKeepAwake = data?.device?.keep_awake === true
      // A cloud machine hears about a newer companion here, within a
      // heartbeat of the release, instead of at its next daily check.
      if (data?.companion?.update) supervisor?.nudge()
    } catch (error) {
      if (error.status === 409) {
        log("! This machine's session lapsed after two weeks of silence. Run `cma-agent verify`.")
      } else if (error.status === 401) {
        log("! This machine is no longer paired. Run `cma-agent pair`.")
        running = false
      }
    }
  }

  // Returns what the scan found, so startup can SAY it. A report that only
  // ever went to the server is why a signed-out login could sit here looking
  // healthy: the terminal listed its account and never mentioned that every
  // run sent to it would fail.
  const rescan = async () => {
    let profiles = null
    try {
      profiles = await scanProfiles()
      // Re-read rather than reuse: a model pulled since startup is the whole
      // reason this runs on a timer, and the list is two lines of JSON.
      models = await runtimeCatalogue()
      await api.syncProfiles(profiles, models)
    } catch (_error) {
      // Nothing to do about a failed scan report — the next one will carry it,
      // and a scan that succeeded before the report failed is still worth
      // printing.
    }
    return profiles
  }

  // After the Devices page installs or updates a CLI: the new version and
  // its logins reach the server now, not at the next rescan. After a
  // companion update: stop taking work, and hand over to the new build.
  let restartRequested = false
  installerHooks.afterJob = async (data) => {
    versions = await runtimeVersions().catch(() => versions)
    await rescan()
    await beat()
    if (data?.restart && !isHosted()) {
      log(`· cma-agent ${data.agent_version} is installed — restarting into it once the work in flight finishes.`)
      restartRequested = true
      running = false
    }
  }

  await beat()
  warnSignedOut(await rescan(), log)
  const heartbeatTimer = setInterval(beat, HEARTBEAT_MS)
  const rescanTimer = setInterval(rescan, RESCAN_MS)

  // Old workspaces are what makes a laptop that ran local sessions for
  // months slower than the day it was paired. Once at startup (a laptop may
  // never stay up a whole day) and then daily; never awaited, because a
  // disk sweep must not delay the first job. After the first heartbeat on
  // purpose: that is what carries "Clean up old files" from the Devices
  // page, and a machine set to Off must hear so before anything is swept.
  const tidy = () => (diskGuard ? diskGuard.sweep().catch(() => {}) : runTidy())
  tidy()
  const tidyTimer = setInterval(tidy, TIDY_EVERY_MS)

  // MetaTrader plans on this machine may only trade while this process is
  // alive: each minute their limits file gets a new expiry (src/mt/keeper.js).
  // Starting it also brings back a terminal whose plans were deployed
  // before this machine restarted, and keeps a paired computer awake
  // while they run.
  // An order a plan is asking about goes to the server now, not at the next
  // heartbeat (the keeper spaces these out).
  mtKeeper = startBridgeKeeper({ log, onProposal: beat })

  log(`Waiting for work — up to ${limits.jobs} at a time. Leave this running.`)
  // A cloud machine reports how this boot went, now that it is listening.
  supervisor?.listening()

  // Two independent pollers over the same queue. Both stop when `running`
  // goes false, and either one hitting "you are not paired" stops both — an
  // unpaired machine has nothing useful for the other lane to do either.
  const unpaired = () => {
    log("! This machine is no longer paired. Run `cma-agent pair`.")
    running = false
  }

  try {
    await Promise.all([
      // Read through a function, not captured: the Devices page can change it
      // mid-run, and a poller holding yesterday's number would ignore that
      // until the process restarted.
      poll({ lane: "completions", limit: () => limits.jobs, log, isRunning: () => running, onUnpaired: unpaired, activity, diskGuard }),
      poll({ lane: "commands", limit: () => MAX_COMMAND_JOBS, log, isRunning: () => running, onUnpaired: unpaired, activity, diskGuard })
    ])
  } finally {
    clearInterval(heartbeatTimer)
    clearInterval(rescanTimer)
    clearInterval(tidyTimer)
    mtKeeper.stop()
    supervisor?.stop()
    installerHooks.afterJob = null
  }

  if (restartRequested) {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    return respawnSelf()
  }
  return exitCode
}

// One lane's claim loop.
//
// Claims while there is a free slot and hands each job off WITHOUT awaiting
// it, which is the whole change: the next claim happens while the last run is
// still going. When every slot is taken it waits on the first one to free
// rather than polling — a claimed job we have no capacity for would be a job
// nobody is running, which is worse than one still queued on the server.
async function poll({ lane, limit, log, isRunning, onUnpaired, activity = null, diskGuard = null }) {
  const inflight = new Set()
  let backoff = BACKOFF_START_MS
  // Said once per stretch, not once per pass. A lane with every slot taken
  // stops claiming, and until it said so that was indistinguishable from a
  // lane with nothing to do — which is how a machine could sit here looking
  // idle and healthy while every coding turn sent to it expired in the queue.
  // The two lanes have separate slots, so one wedged lane leaves the other
  // visibly answering, and a terminal that says nothing cannot tell you that.
  let saturated = false

  while (isRunning()) {
    if (inflight.size >= limit()) {
      if (!saturated) {
        saturated = true
        log(`· Running ${inflight.size} at once — waiting for one to finish before taking more ${lane}.`)
      }
      await Promise.race(inflight)
      continue
    }
    if (saturated) {
      saturated = false
      log(`· A slot freed up — taking ${lane} again.`)
    }

    let claimed = null
    try {
      claimed = await api.claimJob({ wait: 25, lane })
      backoff = BACKOFF_START_MS
    } catch (error) {
      if (error.status === 401) {
        onUnpaired()
        break
      }
      if (error.status === 409) {
        // Session lapsed. Keep heartbeating so `cma-agent verify` from
        // another terminal brings us straight back without a restart.
        await sleep(HEARTBEAT_MS)
        continue
      }
      await sleep(backoff)
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
      continue
    }

    const job = claimed.job
    if (!job) {
      // An empty poll may carry a pause: the server is crowded and asked us
      // to breathe before polling again. Sleeping here is what turns "every
      // companion holds a server thread at all times" into a duty cycle the
      // server sized itself — dispatch merely waits for our next poll, which
      // the cap keeps close. Zero (the usual case) polls again immediately,
      // exactly as before.
      if (claimed.pauseMs > 0) await sleep(Math.min(claimed.pauseMs, 60000))
      continue
    }

    if (activity) {
      activity.inflight += 1
      activity.lastJobAt = Date.now()
    }
    // Every failure inside handleJob is already reported to the server there;
    // catching again is only so one bad run can never reject this loop.
    const task = handleJob(job, prefixed(log, job, limit()), { diskGuard }).catch(() => {})
    inflight.add(task)
    task.finally(() => {
      inflight.delete(task)
      if (activity) {
        activity.inflight = Math.max(0, activity.inflight - 1)
        activity.lastJobAt = Date.now()
      }
    })
  }

  // Stopping means "finish what's in flight", so the process doesn't exit with
  // a half-run turn the server will later report as a machine that died.
  await Promise.allSettled([...inflight])
}

// Logins that are signed out, and the command that fixes each one.
//
// The scan already probes every login at startup — it just had nowhere to say
// so. A machine whose "9th" login had expired printed `· Claude Code · 9th
// [9th] — account: you@acme.com  ← work with no login named lands here`, which
// reads as healthy, and the first failure arrived minutes later in a browser.
//
// Deduplicated by the directory each row actually probes: when `cma-agent use`
// points the ambient row at a named login, both rows describe the same
// credential and warning twice about one expired session is noise. The named
// row wins because its slug is what the fix command needs.
//
// Exported for the tests: the dedup and the profile in the command are the
// whole point, and neither should be reachable only by starting a companion.
export function signedOutLogins(profiles) {
  const rows = [...(profiles || [])].sort((a, b) => Number(a.slug === "default") - Number(b.slug === "default"))
  const seen = new Set()
  const out = []

  for (const profile of rows) {
    if (profile.status !== "logged_out") continue

    // "default" is the wire's word for the ambient row, and the ambient row
    // probes wherever `cma-agent use` pointed it.
    const slug = profile.slug === "default" ? defaultProfileSlug(profile.runtime) : profile.slug
    const key = `${profile.runtime}:${slug}`
    if (seen.has(key)) continue
    seen.add(key)

    // Not every runtime's sign-in is one we can drive: Gemini, Antigravity and
    // CodeWhale are signed in by running their own CLI once, and they say so
    // on their adapter. Printing `cma-agent runtimes:login` for those would be
    // a command that refuses — the exact failure mode this whole change is
    // about, one runtime over.
    const runtime = getRuntime(profile.runtime)
    const drivable = runtime?.loginArgs?.()?.length > 0

    out.push({
      runtime: profile.runtime,
      slug,
      label: profile.label,
      detail: profile.detail || null,
      command: drivable || !runtime ? loginCommand(profile.runtime, slug) : runtime.loginHint
    })
  }

  return out
}

function warnSignedOut(profiles, log) {
  for (const login of signedOutLogins(profiles)) {
    const name = getRuntime(login.runtime)?.name || login.runtime
    log(`! The ${name} login "${login.label}" is signed out — work sent to it will fail.`)
    if (login.detail) log(`    ${login.detail}`)
    log(`    Sign it in with: ${login.command}`)
  }
}

// Take what the Devices page says, and say so when it changes.
//
// Announced rather than applied silently: somebody watching this terminal
// while their laptop suddenly runs four things at once deserves to know why,
// and "this machine is paused" is the answer to "why has nothing arrived for
// twenty minutes". An older server sends neither field and nothing here fires.
//
// Exported for the tests: precedence between the page, the local ceiling and
// the environment override is exactly the kind of thing that looks obvious and
// is wrong.
export function applySettings(device, limits, log = () => {}) {
  if (!device) return limits

  const next = maxJobs(device.max_jobs)
  if (next !== limits.jobs) {
    log(`  · Now taking up to ${next} ${next === 1 ? "job" : "jobs"} at once (set on the Devices page).`)
    limits.jobs = next
  }

  const paused = device.paused === true
  if (paused !== limits.paused) {
    log(paused
      ? "  · Paused from the Devices page — no new work will be sent until you resume it."
      : "  · Taking work again.")
    limits.paused = paused
  }

  // "Clean up old files". Saved rather than held in memory (tidy.js reads it
  // back), so the next start honours it even with no network. An older
  // server sends no field, and a cloud machine is sent none: it keeps its
  // own, shorter windows.
  if (saveDeviceKeepDays(device.tidy_days)) {
    const days = Number(device.tidy_days)
    const said = days === 0
      ? "  · No longer cleaning up old files (set on the Devices page)."
      : `  · Now cleaning up files not used in ${days} days (set on the Devices page).`
    // The environment wins over the page; say so rather than appear to obey.
    log(keepDays() === days ? said : `${said} CMA_TIDY_DAYS is set on this machine and takes precedence.`)
  }

  return limits
}

// With one job at a time the terminal reads as a story. With three it reads as
// three stories interleaved, so each line gets the job's first four characters
// in front of it — enough to follow one run down the page.
function prefixed(log, job, limit) {
  if (limit <= 1) return log
  const tag = String(job.id || "").slice(0, 4) || "job"
  return (message) => log(`[${tag}] ${message}`)
}

// Every login this machine holds, and the account each one resolves to.
//
// Reads files only — no probe, no spawn — so it costs nothing at startup and
// can never delay the first job. A login whose account we cannot read still
// prints: "we can't tell" is a real state and hiding it would make an empty
// line look like a missing login.
function logAccounts(runtimes, log) {
  for (const runtime of runtimes) {
    const preferred = defaultProfileSlug(runtime)

    for (const profile of [DEFAULT_PROFILE, ...listProfiles(runtime)]) {
      const slug = profile.slug || "default"
      // The ambient row reports where "default" actually lands, so the account
      // beside it is the account a run will spend rather than the one that
      // happens to be signed in.
      const account = describeAccount(runtime, profile.slug || preferred, profile.slug ? profile : null)
      const mark = (profile.slug || "") === preferred ? "  ← work with no login named lands here" : ""
      log(`  · ${runtime.name} · ${profile.label} [${slug}] — ${account || "account unknown"}${mark}`)
    }

    if (!preferred && listProfiles(runtime).length > 0) {
      log(`    (\`cma-agent use <login>\` sends unnamed work to one of the others)`)
    }
  }
}

// The commands that put files on the disk. The rest only read, and a full
// disk is no reason to refuse someone a look at their own branches.
const DISK_COMMANDS = new Set(["repo.ensure", "workspace.ensure", ...MT_DISK_COMMANDS])

// Does this kind of job need room on the disk? Every model turn does (a CLI
// writes as it works); a sign-in never does, and must keep working on a
// machine that can do nothing else. Exported for the tests.
export function needsDisk(kind) {
  if (LOGIN_KINDS.has(kind)) return false
  return kind in COMMANDS ? DISK_COMMANDS.has(kind) : true
}

// What start() wants to hear after an installer job (see there). A module
// slot rather than an argument so handleJob keeps its signature.
export const installerHooks = { afterJob: null }

// One claimed job, start to finish. Exported for the tests: what a job is
// refused with has to be checked where it is actually posted.
export async function handleJob(job, log, { diskGuard = null } = {}) {
  const started = Date.now()

  // The Devices page managing this computer's provider: install, update or
  // check a CLI, or update the companion. A fixed recipe per runtime
  // (src/installer.js); the server only names which. A cloud machine is
  // built and updated by its own path (src/hosted.js), never this one.
  if (INSTALLER_KINDS.has(job.kind)) {
    log(`→ ${job.kind}${job.params?.runtime ? ` ${job.params.runtime}` : ""}…`)
    let data = null
    try {
      if (isHosted()) throw new Error("A cloud machine installs its own runtime; this runs on a computer you paired.")
      data = await handleInstallerJob(job, {
        log,
        progress: (note, options = {}) => api.reportProgress(job.id, note, options).catch(() => {})
      })
      await api.submitResult(job.id, { data })
      log(`✓ ${job.kind} in ${Math.round((Date.now() - started) / 1000)}s${data?.version ? ` · ${data.version}` : ""}`)
    } catch (error) {
      try {
        await api.submitResult(job.id, { error: error.message })
      } catch (_reportError) {
        log(`! Couldn't report the failure for job ${job.id}`)
      }
      log(`✗ ${error.message}`)
    }
    if (installerHooks.afterJob) await installerHooks.afterJob(data).catch(() => {})
    return
  }

  // A cloud machine's sign-in relay: start the vendor's no-browser flow,
  // hand it the code the person pasted, or stop it. Refused on a laptop,
  // where the vendor's own sign-in in a real terminal is the right tool.
  const kind = job.kind || "completion"
  if (LOGIN_KINDS.has(kind)) {
    log(`→ ${kind}…`)
    try {
      if (!isHosted()) throw new Error("Sign-in by relay only runs on a cloud machine. Sign in here with `cma-agent runtimes:login`.")
      const data = await hosted.handleLoginJob(job, log)
      await api.submitResult(job.id, { data })
    } catch (error) {
      try {
        await api.submitResult(job.id, { error: error.message })
      } catch (_reportError) {
        log(`! Couldn't report the failure for job ${job.id}`)
      }
      log(`✗ ${error.message}`)
    }
    return
  }

  // A cloud machine whose disk is all but full refuses the job here, in one
  // plain sentence, rather than starting it and failing halfway through a
  // clone or an install with ENOSPC. The guard tidies first when the disk is
  // past 90%, so a refusal means there was nothing left it could safely
  // remove. Null on a laptop.
  if (diskGuard && needsDisk(kind)) {
    const refusal = await diskGuard.check()
    if (refusal) {
      try {
        await api.submitResult(job.id, { error: refusal })
      } catch (_reportError) {
        log(`! Couldn't report the failure for job ${job.id}`)
      }
      log(`✗ ${refusal}`)
      return
    }
  }

  // Git and repository questions don't involve Claude at all — they are this
  // machine answering about itself. Handled first so a runtime mismatch on the
  // Claude side can't block someone from seeing their own branches.
  if (kind in COMMANDS) {
    log(`→ ${kind}…`)
    try {
      const data = await runCommand(kind, job.params || {})
      await api.submitResult(job.id, { data })
      log(`✓ ${kind} in ${Math.round((Date.now() - started) / 1000)}s`)
    } catch (error) {
      try {
        await api.submitResult(job.id, { error: error.message })
      } catch (_reportError) {
        log(`! Couldn't report the failure for job ${job.id}`)
      }
      log(`✗ ${error.message}`)
    }
    return
  }

  // A kind this build has never heard of is refused, not run as a model
  // turn: a newer server's command must never become a prompt.
  if (kind !== "completion") {
    const message = `This companion (cma-agent ${VERSION}) doesn't know how to run "${kind}". Update cma-agent.`
    log(`✗ ${message}`)
    try {
      await api.submitResult(job.id, { error: message })
    } catch (_error) {
      log(`! Couldn't report the refusal for job ${job.id}`)
    }
    return
  }

  // The server may know about runtimes this build can't drive, or name one
  // whose CLI isn't installed here. Refusing with a clear reason beats running
  // the job under the wrong CLI, which would spend the wrong subscription.
  //
  // Different failures, different messages: "update the companion", "install
  // the CLI" and "this machine repairs itself" send someone to three
  // different places — and only the first two have a person at the machine.
  const runtime = job.runtime ? getRuntime(job.runtime) : getRuntime(null)
  if (!runtime || !isInstalled(runtime)) {
    const { message, subscription } = installRefusal(runtime, job)

    log(`✗ ${message}`)
    try {
      await api.submitResult(job.id, subscription ? { error: message, subscription } : { error: message })
    } catch (_error) {
      log(`! Couldn't report the mismatch for job ${job.id}`)
    }
    // Start putting the runtime back before the next job arrives; the
    // verdict above has already stopped the server dispatching meanwhile.
    if (subscription) hosted.repairRuntime({ log }).catch(() => {})
    return
  }

  // A coding turn against a local repository runs Claude Code *in* that
  // directory, with its own tools. That is the difference between describing
  // a change and making one — and it is why this path exists rather than
  // flattening the repo into a prompt. The path is still validated against the
  // shared-folder allowlist here; the server asking is not authorization.
  let workdir = null
  if (job.workdir) {
    try {
      workdir = resolveRepo(job.workdir)
    } catch (error) {
      try {
        await api.submitResult(job.id, { error: error.message })
      } catch (_reportError) {
        log(`! Couldn't report the failure for job ${job.id}`)
      }
      log(`✗ ${error.message}`)
      return
    }
  }

  if (!workdir && job.browser?.token) {
    workdir = browserTurnWorkspace(job)
  }

  // The OTHER repositories a multi-repo session prepared on this machine,
  // named per entry in the job's github.repos. Each is validated against the
  // same allowlist as the primary — the server naming a path is a request,
  // not authorization — and a path that fails validation drops that
  // directory, never the run: a turn in the primary alone is still a turn
  // worth having. The runtime grants the run access to these (Claude Code's
  // --add-dir), which is what lets one session edit every repository it is
  // linked to instead of only the one it starts in.
  const extraWorkdirs = []
  if (workdir && Array.isArray(job.github?.repos)) {
    for (const entry of job.github.repos) {
      const dir = entry && typeof entry.workdir === "string" ? entry.workdir.trim() : ""
      if (!dir) continue
      try {
        const real = resolveRepo(dir)
        if (real !== workdir && !extraWorkdirs.includes(real)) extraWorkdirs.push(real)
      } catch (_error) {
        // Not shared from this machine and not one of our managed checkouts —
        // the run simply doesn't get it.
      }
    }
  }

  // Which account is about to be spent, on the line that opens the run.
  //
  // "Claude Code: claude-opus-5 on \"9th\"" named the login's LABEL, which is
  // the one fact here nobody can be wrong about and the one that says nothing
  // about which subscription pays. The account resolved from the profile's own
  // config directory is the answer to "did that just come out of work or
  // personal", and it belongs where you are already looking.
  const slug = resolveSlug(job.profile_slug, runtime)
  const account = describeAccount(runtime, slug)
  // When "default" has been pointed somewhere by `cma-agent use`, say so on
  // this line rather than only in the account. Someone reading their own
  // terminal should not have to know the redirect exists to understand why a
  // run the web app labelled "default" spent the other subscription.
  const asked = job.profile_slug || "default"
  const routed = slug && slug !== asked ? `"${asked}" → "${slug}"` : `"${asked}"`
  // Set from the progress ack when the SERVER ends the run, so the failure
  // line below reports what actually happened rather than the engine's one
  // guess about why its child was killed.
  let stoppedBy = null
  log(
    `→ ${runtime.name}${account ? ` (${account})` : ""}: ${job.model || "default model"} ` +
    `on ${routed}${workdir ? ` in ${workdir}` : ""}…`
  )

  // Held for as long as the run lasts: the tidy pass never removes a
  // directory a run is working in, whatever its clock says.
  const releaseWorkdirs = holdWorkdirs([workdir, ...extraWorkdirs])
  const stream = partialStream()

  try {
    // A login the CLI itself says is signed out is reported now, not after a
    // full start-up and a refused request. Read-only: never signs anything
    // in or out. A check that cannot tell lets the run go ahead.
    await preflightAuth(runtime, slug)

    const output = await oneJobPerLogin(runtime, slug, job, log, (reason) => { stoppedBy = reason }, () => runCompletion(
      { ...job, runtime: runtime.id, workdir, extraWorkdirs, profileSlug: slug },
      {
        // Two jobs at once: keep the server's wait alive, and give the person
        // watching the web app the same running ticker they would see in a
        // terminal. A failed heartbeat is logged (rate-limited) so a run that
        // dies at the server's silence timeout has a visible cause.
        // `repeat` means this is a liveness beat for something already
        // reported, not a new action. Still posted — the server is waiting on
        // it — but not printed, so the terminal shows what happened rather
        // than how often we said so.
        // `partial` is the answer so far; it rides every post so the web app
        // can stream a local run. `cancel` SIGKILLs the running CLI — invoked
        // only when the server's ack says the job is cancelled, i.e. the
        // person pressed Stop and the answer is unwanted. An older server
        // never says so, and this build just runs to completion as before.
        // Returned, never rejecting: the engine holds the next text post
        // until this one settles, so a slow server paces the stream instead
        // of collecting overlapping posts.
        // The text goes as deltas once the server can append them
        // (partial_delta.js); `stream.ack` reads its answer for gaps.
        onProgress: (note, { repeat, partial, cancel } = {}) => {
          if (!repeat) log(`  · ${note}`)
          const fields = stream.encode(partial)
          return api.reportProgress(job.id, note, {
            repeat,
            partial: fields.partial,
            partialDelta: fields.partial_delta,
            partialOffset: fields.partial_offset
          })
            .then((data) => {
              stream.ack(data, partial)
              const reason = serverStopReason(data)
              if (!reason || !cancel) return
              // Remembered so the line that ENDS the run says the same thing
              // as the line that stopped it. The engine can only report that
              // it was killed, which it renders as "cancelled from the web
              // app" — the one sentence we now know may be untrue.
              stoppedBy = reason
              log(`  · ${reason} — stopping ${runtime.name}.`)
              cancel()
            })
            .catch((error) => logProgressFailure(job.id, error, log))
        }
      }
    ))

    await api.submitResult(job.id, {
      content: output.content,
      model: output.model,
      stop_reason: output.stopReason,
      usage: output.usage,
      // The documents this run produced, read back off disk so they exist
      // somewhere other than this machine. An older server ignores the key; a
      // run that wrote none sends an empty list.
      files: output.files || [],
      // What the CLI reported about the workspace tools, and the verdict when
      // they never arrived (claude-code.js workspaceToolsFrom). An older
      // server ignores both keys.
      ...(output.mcp ? { mcp: output.mcp } : {}),
      ...(output.toolsUnavailable ? { error_code: "tools_unavailable" } : {})
    })

    log(`✓ Done in ${Math.round((Date.now() - started) / 1000)}s`)
  } catch (error) {
    // Report the failure rather than dropping it: the person waiting in the
    // browser gets the real reason, instead of a request that hangs until the
    // server's own timeout and then says nothing useful.
    //
    // `stoppedBy` wins when the server is the one that ended this run: the
    // engine only knows its child was killed and says so in the words of the
    // one cause it used to assume, which is the report that sent people
    // looking for a Stop button nobody had pressed.
    const reported = stoppedBy || error.message
    // On a cloud machine, what this failure says about the plan — a rate
    // limit, an expired sign-in, a billing refusal — rides with it, so the
    // web app can show a status and a button instead of a sentence.
    let subscription = isHosted() && !stoppedBy ? subscriptionFromError(error, reported) : null
    // A cached "signed in" is wrong once the API itself said otherwise.
    if (error?.subscriptionState === "needs_login") forgetAuthStatus(runtime, slug)
    // "Signed out" is the one verdict that stops every later run on this
    // machine, so it is confirmed before it is said: one probe of the same
    // login, and only a probe that itself reads logged_out keeps the verdict.
    // A run can fail with sign-in words for other reasons — a GitHub 403 in
    // its output, a token of ours that expired — and reporting that as the
    // subscription blocked bots mid-conversation over a login that worked.
    // The CLI's own `auth status` saying so needs no second opinion.
    if (subscription?.state === "needs_login" && !error?.preflight) {
      const probe = await probeProfile(runtime, slug).catch(() => ({ status: "unknown" }))
      subscription = confirmLoginVerdict(subscription, probe)
      if (!subscription) log(`· the login still answers; "${reported.slice(0, 80)}" was not a sign-in problem`)
    }
    try {
      await api.submitResult(job.id, subscription ? { error: reported, subscription } : { error: reported })
    } catch (_reportError) {
      log(`! Couldn't report the failure for job ${job.id}`)
    }
    // A CLI that dies at launch needs no confirming probe — the probe would
    // die the same way — it needs reinstalling, now rather than at the next
    // daily check. The verdict above has already blocked further dispatch,
    // and repairRuntime re-checks health itself before touching anything.
    if (subscription?.state === "runtime_broken") hosted.repairRuntime({ log }).catch(() => {})
    log(`✗ ${reported}`)
  } finally {
    releaseWorkdirs()
  }
}

// What a job for a runtime this machine cannot run is refused with.
//
// On a laptop the person at the machine installs the CLI, so the message
// hands them the installer and the rescan command. On a cloud machine
// NOBODY can run either — the old message sent its owner to a terminal
// that does not exist — so the message says what is actually true (the
// machine reinstalls the runtime itself) and the refusal carries a
// `runtime_broken` verdict so the server stops dispatching to a machine
// that would fail every turn. Exported for the tests.
export function installRefusal(runtime, job) {
  if (!runtime) {
    return {
      message: `This companion can't drive "${job.runtime}". Update cma-agent, or point that provider at a different runtime.`,
      subscription: null
    }
  }
  if (isHosted()) {
    const detail = `${runtime.name} is missing from this cloud machine.`
    return {
      message: `${detail} It reinstalls itself — retry in a few minutes, or press "Update the companion" on this machine's page under Devices.`,
      subscription: { state: "runtime_broken", detail }
    }
  }
  return {
    message: `${runtime.name} isn't installed on this machine. Install it from ${runtime.install}, then run \`cma-agent runtimes:scan\`.`,
    subscription: null
  }
}

// A needs_login verdict survives only when a fresh probe of the same login
// agrees. `ready` means the failure was something else wearing sign-in words;
// anything short of `logged_out` (a timeout, an overloaded vendor) is not
// grounds to block a machine either — the next run will say. Exported for
// the tests.
// The verdict a failed run carries. The adapter's structured state (from the
// CLI's error codes, or the pre-spawn auth check) wins; the words are read
// only when there is none.
export function subscriptionFromError(error, reported) {
  const state = error?.subscriptionState
  if (!state) return classifySubscription(reported)
  const verdict = { state, detail: String(reported || "").replace(/\s+/g, " ").trim().slice(0, 300) }
  if (error.resetsAt) verdict.resets_at = error.resetsAt
  return verdict
}

async function preflightAuth(runtime, slug) {
  if (!Array.isArray(runtime.authStatusArgs)) return
  const { bin } = runtime.resolveBin()
  const loggedIn = await checkAuthStatus(runtime, slug, { bin, env: spawnEnvFor(runtime, slug) })
    .catch(() => null)
  if (loggedIn !== false) return
  const error = signedOutError({ name: runtime.name, loginHint: loginCommand(runtime.id, slug) })
  error.preflight = true
  throw error
}

// How often a waiting job tells the server it is still there.
const WAIT_BEAT_MS = 15000
export const WAITING_NOTE = "Waiting for the other job on this login to finish"

// One job at a time on a login, for the runtimes that need it (Codex: two
// runs refreshing the same token sign the login out — see profile_lock.js).
// A waiting job keeps its server wait alive with a plain status line, and
// stops waiting if the server ends it meanwhile.
async function oneJobPerLogin(runtime, slug, job, log, onStopped, fn) {
  if (!runtime.oneJobPerProfile) return fn()

  let beat = null
  let stop
  const abort = new Promise((resolve) => { stop = resolve })
  const tell = (repeat) => api.reportProgress(job.id, WAITING_NOTE, { repeat })
    .then((data) => {
      const reason = serverStopReason(data)
      if (!reason) return
      onStopped(reason)
      stop(new Error(reason))
    })
    .catch((error) => logProgressFailure(job.id, error, log))

  try {
    return await withProfileLock(profileLockKey(runtime, slug), () => {
      clearInterval(beat)
      return fn()
    }, {
      abort,
      onWait: () => {
        log(`  · ${WAITING_NOTE}`)
        tell(false)
        beat = setInterval(() => tell(true), WAIT_BEAT_MS)
      }
    })
  } finally {
    clearInterval(beat)
  }
}

export function confirmLoginVerdict(subscription, probe) {
  if (!subscription || subscription.state !== "needs_login") return subscription
  return probe?.status === "logged_out" ? subscription : null
}

// States the SERVER can reach while this machine is still running, and what
// each one means to the person watching this terminal.
//
// Only "claimed" means "keep going". A run the server has already settled is
// one whose answer nobody will read, so continuing spends the user's own
// subscription producing output that is thrown away on arrival — which is what
// happened to every `expired` run, because this loop only ever looked for
// "cancelled".
//
// The fallbacks are for a server too old to send a reason. A newer one composes
// the sentence itself, because the reason is not derivable here: `cancelled` is
// what a person pressing Stop produces AND what the server produces when it
// gives up waiting, and reporting the second as the first told people they had
// cancelled a run they never touched.
const SERVER_STOPPED = {
  cancelled: "Cancelled from the web app",
  expired: "The server gave up on this run",
  failed: "The server recorded this run as failed"
}

// Exported for the tests: the mapping between a server state and what this
// terminal says about it is the whole point of the change, and it should not
// only be reachable by running a job against a live server.
export function serverStopReason(data) {
  const state = data?.state
  // hasOwn, not `in`: every object answers to "constructor" and "toString",
  // and a state we did not write must never read as a reason to kill a run.
  if (!state || !Object.hasOwn(SERVER_STOPPED, state)) return null
  return String(data.reason || "").trim() || SERVER_STOPPED[state]
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
