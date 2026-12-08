import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs, { accessSync, constants } from "node:fs"
import path from "node:path"

import { HOME } from "./config.js"

import * as api from "./api.js"
import { probeProfile, runtimeVersion, spawnEnvFor } from "./engine.js"
import { buildSpawnEnv } from "./spawn_env.js"
import { runtimeCatalogue, scanProfiles, resolveSlug } from "./profiles.js"
import { getRuntime, isInstalled } from "./runtimes/index.js"
import { cliLoginPresent } from "./hosted_auth.js"
import { cliOwnLoginStatus, forgetAuthStatus } from "./auth_status.js"
import { BOOT_STAGES_PATH, classifySubscription, hostedRuntimeId, isHosted, LOGIN_KINDS } from "./hosted_status.js"
import { VERSION } from "./version.js"

export { BOOT_STAGES_PATH, isHosted, hostedRuntimeId, LOGIN_KINDS, runsWithoutCli } from "./hosted_status.js"

// ---------------------------------------------------------------------------
// Hosted mode: what the companion does differently on a machine Configure My
// AI runs, rather than one its owner sits at.
//
//   * It STOPS when idle. The boot script that started it treats the exit as
//     "stop the machine", which is what makes an idle machine cost nothing;
//     the server starts the machine again when work arrives. Where the
//     machine's profile allows it, the server SUSPENDS it instead: the
//     companion does not exit, it waits to be frozen, and picks up where it
//     was when the machine is resumed (see "Suspend and resume" below).
//   * It REPORTS its boot: when Fly started it, when boot.sh began, when the
//     packages checked out, when it began polling — or, after a resume, when
//     it noticed — so a slow first token can be blamed on the right stage.
//   * It signs in by RELAY. There is no browser here, so the vendor's
//     no-browser flow is driven under a pseudo-terminal and whatever it prints
//     — a link, a code — is posted to the server for the person to act on,
//     and the code they paste back is written to the flow's stdin.
//   * It UPDATES itself. Every time it starts, every time it wakes from a
//     suspend, and then daily, it asks the server whether the runtime or the
//     companion is behind, installs what is when the machine is quiet, and
//     exits with RESTART_EXIT_CODE so the boot script starts it again —
//     never under a sign-in, so an upgrade never costs anyone a login (see
//     createUpdater).
//
// Nothing here runs on a laptop: every entry point checks isHosted() first.
// ---------------------------------------------------------------------------

export const RESTART_EXIT_CODE = 75
export const IDLE_MS = Math.max(60000, Number(process.env.CMA_HOSTED_IDLE_MS || 10 * 60 * 1000))
export const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000
export const IDLE_TICK_MS = 30000
// Updates are never applied in the first minute after boot. A sign-in or a
// run queued while the machine was waking is claimed in those seconds, and
// an install that restarts the companion underneath it would kill it —
// which is what a person pasting a code into a flow that had just been
// restarted saw as "that sign-in is no longer running".
export const BOOT_UPDATE_DELAY_MS = Math.max(0, Number(process.env.CMA_HOSTED_BOOT_UPDATE_DELAY_MS ?? 60000))
// An install that left the companion reporting the same version is not run
// again for this long. Without it a package that installs but does not
// replace the binary on the PATH — or an installer script with no version to
// compare — restarted the companion on every boot, forever.
export const UPDATE_RETRY_AFTER_MS = 6 * 60 * 60 * 1000
export const UPDATE_STATE_PATH = path.join(HOME, "hosted-updates.json")
// The heartbeat can say "a newer companion is out"; that is answered with a
// full check at most this often, so a server that keeps saying it (the
// mirror has not published yet, say) costs one plan request per interval.
export const NUDGE_EVERY_MS = 10 * 60 * 1000
export const LOGIN_TIMEOUT_MS = 15 * 60 * 1000
// Once the person's code is in, the vendor has this long to finish. A flow
// that is still sitting there afterwards did not take the code (or took it
// and is asking something nobody can see); the person is told, with the
// flow's last lines, rather than left on "checking".
export const CODE_TIMEOUT_MS = Math.max(15000, Number(process.env.CMA_HOSTED_CODE_TIMEOUT_MS || 2 * 60 * 1000))
// How long the vendor's flow gets to print its link. A flow that has shown
// nothing by then is not going to — the CLI is missing, refused to start,
// or is asking a question nobody can see — and the person is told so
// rather than left watching "starting".
export const LINK_TIMEOUT_MS = Math.max(15000, Number(process.env.CMA_HOSTED_LINK_TIMEOUT_MS || 90 * 1000))
const OUTPUT_LIMIT = 64 * 1024

// ---------------------------------------------------------------------------
// The sign-in relay.
//
// One plan per runtime: the vendor's no-browser flow, whether a code comes
// BACK from the person (Claude Code) or only goes out to them, and whether
// the flow needs a terminal to draw in (Ink and Bubble Tea UIs refuse a
// pipe). Every flow is the CLI's OWN sign-in, which keeps its own
// credential in its own config directory; the companion captures nothing
// from what a flow prints beyond the link and code it relays.
// ---------------------------------------------------------------------------
//
// `logoutArgs` is how a FAILED sign-in is undone: the vendor's own logout,
// so a half-finished flow never leaves a credential the next run trips on.
//
// Claude Code runs `claude auth login` (it used to run `setup-token` and
// keep the printed token — see hosted_auth.js for how those logins keep
// working). `confirmWithStatus`: success is decided by asking the CLI
// (`claude auth status --json`, loggedIn) with every token variable removed,
// never by reading the flow's output. It has no logoutArgs on purpose: a
// failed or abandoned sign-in must never sign out a login that worked, the
// legacy token included.
export const LOGIN_PLANS = {
  claude_code: { args: ["auth", "login"], pasteCode: true, pty: true, confirmWithStatus: true },
  codex: { args: ["login", "--device-auth"], pasteCode: false, pty: false, logoutArgs: ["logout"] },
  cursor: { args: ["login"], pasteCode: false, pty: false, logoutArgs: ["logout"] },
  grok: { args: ["login", "--device-auth"], pasteCode: false, pty: true, logoutArgs: ["logout"] },
  antigravity: { args: [], pasteCode: false, pty: true }
}

const sessions = new Map()

// Terminal control sequences out, carriage returns to line breaks: a TUI
// redraws its frame many times, and only the words survive that.
export function stripAnsi(text) {
  return String(text || "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Z0-9]/g, "")
    .replace(/\r\n?/g, "\n")
}

const URL_PATTERN = /https:\/\/[^\s"'<>`)\]]+/g
const LOOKS_LIKE_SIGN_IN = /oauth|auth|login|sign|device|activate|verify|code=|claude\.ai|anthropic\.com|openai\.com|chatgpt\.com|cursor\.(com|sh)|x\.ai|grok\.com|accounts\.google|google\.com\/device/i
const NOT_A_SIGN_IN = /docs\.|documentation|github\.com|npmjs|status\.|\/help\b/i

// The sign-in link in what the vendor printed, or null. A URL wrapped by a
// narrow terminal is joined back together: a line that ends mid-URL is
// continued by the next one when that line is nothing but URL characters.
export function findLoginUrl(raw) {
  const text = stripAnsi(raw)
  const lines = text.split("\n")
  const candidates = []

  for (let i = 0; i < lines.length; i += 1) {
    URL_PATTERN.lastIndex = 0
    let match
    while ((match = URL_PATTERN.exec(lines[i])) !== null) {
      let url = match[0]
      const endsLine = match.index + url.length >= lines[i].length
      let next = i + 1
      while (endsLine && next < lines.length && /^[A-Za-z0-9%&=_.~+\/?#:-]{6,}$/.test(lines[next].trim())) {
        url += lines[next].trim()
        next += 1
      }
      candidates.push(url.replace(/[.,;:]+$/, ""))
    }
  }

  if (candidates.length === 0) return null
  return candidates.find((url) => LOOKS_LIKE_SIGN_IN.test(url) && !NOT_A_SIGN_IN.test(url)) ||
         candidates.find((url) => !NOT_A_SIGN_IN.test(url)) ||
         null
}

// A one-time code the person must TYPE on the vendor's page (device flows):
// "enter code: ABCD-EFGH". Searched only after the link appeared, so a code
// the vendor prints for some other reason before it cannot be mistaken.
export function findUserCode(raw) {
  const text = stripAnsi(raw)
  const match = text.match(/\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/) || text.match(/\b(?:code|enter)[:\s]+([A-Z0-9]{6,9})\b/i)
  return match ? match[1] : null
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function hasScript() {
  for (const candidate of ["/usr/bin/script", "/bin/script", "/usr/local/bin/script"]) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // try the next
    }
  }
  return null
}

// Spawn the vendor's flow, under a pseudo-terminal when the plan asks for
// one and `script` is on the machine (it is: the bootstrap installs
// bsdutils). Wide, so a long link is not wrapped into pieces.
function spawnLogin(runtime, plan, env) {
  const { bin } = runtime.resolveBin()
  const executable = bin || runtime.cli
  const script = plan.pty ? hasScript() : null

  if (script) {
    const command = `stty cols 400 rows 60 2>/dev/null; exec ${shellQuote(executable)}${plan.args.map((a) => ` ${shellQuote(a)}`).join("")}`
    return spawn(script, ["-qfec", command, "/dev/null"], { env, stdio: ["pipe", "pipe", "pipe"] })
  }
  return spawn(executable, plan.args, { env, stdio: ["pipe", "pipe", "pipe"] })
}

// Begin a sign-in for a runtime and login; resolves as soon as the child is
// running. What the flow prints is relayed to the server as it appears.
export async function startLogin({ runtime: runtimeId, profile, session }, { log = () => {}, install = installForLogin } = {}) {
  const runtime = getRuntime(runtimeId || hostedRuntimeId())
  if (!runtime) throw new Error(`Unknown runtime "${runtimeId}".`)
  const plan = LOGIN_PLANS[runtime.id]
  if (!plan) throw new Error(`${runtime.name} has no sign-in this machine can relay.`)
  if (!session) throw new Error("A sign-in needs a session id.")

  // Not against a half-installed runtime, and not into the restart an
  // install ends with. An install never STARTS under a sign-in, so the only
  // one this can meet is one that was already running: it finishes first,
  // and the restart it owes then waits for this sign-in (createUpdater).
  // Waiting rather than refusing, because the server reads a start that
  // failed as "this login needs a sign-in" and stops sending the machine
  // work — over a login that was fine.
  const release = await holdForInstall(() => {
    log(`  · An update is being installed — the ${runtime.name} sign-in starts when it is done.`)
  })
  try {
    // The provider's own app signs in, so it has to be here first. A machine
    // whose app went missing (a replaced volume, a failed first install)
    // installs it now and says so, rather than failing with "could not
    // start". Still counted as a sign-in in progress, so no update or
    // restart lands underneath it.
    if (runtime.id === hostedRuntimeId() && !isInstalled(runtime)) await install(runtime, { session, log })
    return beginLogin({ runtime, plan, profile, session, log })
  } finally {
    // Only once the flow is registered (or could not be): from here
    // loginInProgress() answers for it through its session.
    release()
  }
}

// Install the provider's official app ahead of its sign-in, with the
// command the server names for this machine's runtime (the same one the
// boot script and the daily check run — CloudCompanions::Catalog). The
// server is told first, so the page says "Installing <app>…" instead of
// waiting on a link. Throws, with the reason, when it cannot install; the
// sign-in then fails with that reason. `run` and `plan` are for the tests.
export async function installForLogin(runtime, { session, log = () => {}, run = sh, plan = checkForUpdates } = {}) {
  await api.hostedLogin({ event: "installing", session }).catch(() => {})
  log(`⚒ Installing ${runtime.name} before its sign-in…`)

  const updates = await plan()
  const command = updates?.runtime?.repair || updates?.runtime?.command
  if (!command) throw new Error(`${runtime.name} is not installed on this machine and no install command came back. Try again in a minute.`)

  const result = await run(command)
  if (result.code !== 0 || !isInstalled(runtime)) {
    const said = stripAnsi(result.output || "").trim().split("\n").slice(-2).join(" · ").slice(0, 300)
    throw new Error(`Installing ${runtime.name} failed${said ? `: ${said}` : ""}.`)
  }
  log(`✓ ${runtime.name} installed`)
}

// The flow itself, started in one synchronous pass so that nothing can slip
// in between "no install is running" and "this sign-in is in progress".
function beginLogin({ runtime, plan, profile, session, log }) {
  // One at a time per machine. A second start replaces the first: the
  // person pressed the button again, and the old flow is answering a
  // question nobody is asking any more.
  for (const [id, existing] of sessions) {
    if (!existing.finished) finish(id, { status: "cancelled", detail: "replaced by a newer sign-in", report: false })
  }

  const slug = resolveSlug(profile, runtime)
  const env = { ...spawnEnvFor(runtime, slug), TERM: "xterm-256color", BROWSER: "/bin/false", NO_BROWSER: "true" }
  // A legacy token in the environment must not make the flow think it is
  // already signed in. Only this child's environment loses it: the saved
  // entry is untouched and keeps serving runs until the new login exists.
  if (plan.confirmWithStatus) for (const name of runtime.authTokenEnv || []) delete env[name]

  const child = spawnLogin(runtime, plan, env)
  const state = {
    session, runtime, slug, plan, child, log, env,
    output: "", urlSent: false, finished: false, startedAt: Date.now()
  }
  sessions.set(session, state)
  log(`→ ${runtime.name} sign-in started (session ${session.slice(0, 6)})`)

  const onData = (chunk) => {
    state.output = (state.output + String(chunk)).slice(-OUTPUT_LIMIT)
    relayLink(state)
  }
  child.stdout.on("data", onData)
  child.stderr.on("data", onData)
  child.stdin.on("error", () => {})
  child.on("error", (error) => finish(session, { status: "failed", detail: `could not start ${runtime.name}: ${error.message}` }))
  child.on("close", (code) => {
    if (state.finished) return
    finish(session, code === 0 ? { status: "check" } : { status: "failed", detail: lastLines(state.output) })
  })
  state.timer = setTimeout(() => finish(session, { status: "failed", detail: "the sign-in was not completed in time" }), LOGIN_TIMEOUT_MS)
  state.linkTimer = setTimeout(() => {
    if (state.urlSent || state.finished) return
    const seen = lastLines(state.output)
    finish(session, { status: "failed", detail: seen ? `${runtime.name} did not show a sign-in link. It said: ${seen}` : `${runtime.name} did not show a sign-in link` })
  }, LINK_TIMEOUT_MS)

  return { started: true }
}

function relayLink(state) {
  if (state.urlSent) return
  const url = findLoginUrl(state.output)
  if (!url) return

  state.urlSent = true
  const after = stripAnsi(state.output).slice(stripAnsi(state.output).indexOf(url.slice(0, 40)))
  const userCode = state.plan.pasteCode ? null : findUserCode(after)
  state.log(`  · sign-in link ready${userCode ? ` (code ${userCode})` : ""} — sent to the web app`)
  api.hostedLogin({
    event: "url", session: state.session, url,
    code_required: state.plan.pasteCode, user_code: userCode
  }).catch((error) => state.log(`! Couldn't send the sign-in link: ${error.message}`))
}

function lastLines(output) {
  const lines = stripAnsi(output).split("\n").map((l) => l.trim()).filter(Boolean)
  return lines.slice(-3).join(" · ").slice(0, 300) || undefined
}

// The person pasted the vendor's code: hand it to the flow.
// What "Enter" is for a flow: a carriage return on a pseudo-terminal, where
// the vendor's text input reads raw keystrokes and a line feed is just a
// character it ignores (Claude Code's flow sat forever on the pasted code
// because of exactly that); a line feed on a pipe, where a line-reading
// flow expects one.
export function enterKeyFor(plan) {
  return plan && plan.pty ? "\r" : "\n"
}

export function submitLoginCode({ session, code }) {
  const state = sessions.get(session)
  if (!state || state.finished) throw new Error("That sign-in is no longer running. Start it again.")
  if (!state.plan.pasteCode) throw new Error(`${state.runtime.name} does not take a code here — approve the link instead.`)

  const text = String(code).trim()
  const enter = enterKeyFor(state.plan)
  // The code as one paste, then Enter as its own keystroke a beat later:
  // a raw-mode input that receives text and the return key in one chunk
  // can treat the whole thing as a paste and wait for more.
  state.child.stdin.write(text)
  setTimeout(() => { try { state.child.stdin.write(enter) } catch { /* flow ended */ } }, 150)
  state.log("  · code received — finishing the sign-in")

  if (state.plan.confirmWithStatus) watchOwnLogin(state)

  clearTimeout(state.codeTimer)
  state.codeTimer = setTimeout(() => {
    if (state.finished) return
    const seen = lastLines(state.output)
    finish(session, { status: "failed", detail: seen ? `${state.runtime.name} did not finish the sign-in after the code was entered. It said: ${seen}` : `${state.runtime.name} did not finish the sign-in after the code was entered` })
  }, CODE_TIMEOUT_MS)
  return { ok: true }
}

// After the code goes in, ask the CLI every few seconds whether it now holds
// its own login, so a flow that finishes but lingers is not left to time
// out. Asking is read-only; the flow itself is what signs in.
export const STATUS_POLL_MS = Math.max(500, Number(process.env.CMA_HOSTED_STATUS_POLL_MS || 3000))

function watchOwnLogin(state) {
  clearInterval(state.pollTimer)
  let asking = false
  state.pollTimer = setInterval(async () => {
    if (state.finished || asking) return
    asking = true
    try {
      if (await ownLoginStatus(state) === true) finish(state.session, { status: "ready", confirmed: true })
    } finally {
      asking = false
    }
  }, STATUS_POLL_MS)
}

function ownLoginStatus(state) {
  const { bin } = state.runtime.resolveBin()
  return cliOwnLoginStatus(state.runtime, { bin: bin || state.runtime.cli, env: state.env })
}

export function cancelLogin({ session }) {
  const state = sessions.get(session)
  if (state && !state.finished) finish(session, { status: "cancelled", detail: "cancelled from the web app", report: false })
  return { ok: true }
}

// Close out a session: keep what the flow produced, check the login really
// works, tell the server, and re-report the logins so the provider appears.
async function finish(session, { status, detail, report = true, confirmed = false }) {
  const state = sessions.get(session)
  if (!state || state.finished) return
  state.finished = true
  clearTimeout(state.timer)
  clearTimeout(state.linkTimer)
  clearTimeout(state.codeTimer)
  clearInterval(state.pollTimer)
  try { state.child.kill("SIGTERM") } catch { /* already gone */ }

  if (status === "cancelled") {
    state.log(`  · sign-in cancelled (${detail})`)
    return
  }

  // Still in progress until the probe has run and the server has been told:
  // the flow has ended, but a restart now would lose the verdict.
  state.settling = true
  let repairNeeded = false
  try {
    let verdict = status
    if ((status === "check" || status === "ready") && state.plan.confirmWithStatus) {
      // The CLI's own answer about its own login decides. A status check
      // that could not tell falls back to whether the CLI wrote its login
      // file — never to a probe, which a legacy token would pass.
      const own = confirmed ? true : await ownLoginStatus(state)
      const signedIn = own === true || (own === null && cliLoginPresent(state.runtime, state.slug))
      verdict = signedIn ? "ready" : "failed"
      if (signedIn) forgetAuthStatus(state.runtime, state.slug)
      else detail = detail || `${state.runtime.name} did not report a login after the sign-in`
    } else if (status === "check" || status === "ready") {
      const probe = await probeProfile(state.runtime, state.slug)
      // Only the probe's own DEFINITE verdicts overrule a flow that ended
      // well. An "unknown" probe — a timeout on a cold 512 MB machine, a
      // 529, a usage window — used to read as "failed", and the signOut
      // below then deleted the token the flow had just saved: a sign-in
      // that WORKED was thrown away over a probe that merely couldn't
      // tell. Keep the login; the first real run is the better probe, and
      // its failure carries its own verdict if the vendor refuses.
      verdict = probe.status === "ready" || probe.status === "unknown" ? "ready" : "failed"
      if (verdict === "failed") detail = probe.detail || detail || `${state.runtime.name} still reports ${String(probe.status).replace(/_/g, " ")}`
    }

    state.log(verdict === "ready" ? `✓ ${state.runtime.name} is signed in` : `✗ ${state.runtime.name} sign-in failed: ${detail || "unknown"}`)
    if (verdict !== "ready") await signOut(state)
    repairNeeded = verdict !== "ready" && loginFailureNeedsRepair(detail)
    if (report) {
      await api.hostedLogin({ event: "finished", session, status: verdict, detail }).catch(() => {})
      await api.syncProfiles(await scanProfiles(), await runtimeCatalogue()).catch(() => {})
    }
  } catch (error) {
    state.log(`! Finishing the sign-in failed: ${error.message}`)
    repairNeeded = repairNeeded || loginFailureNeedsRepair(error.message)
    if (report) await api.hostedLogin({ event: "finished", session, status: "failed", detail: error.message }).catch(() => {})
  } finally {
    state.settling = false
  }
  // A sign-in that failed because the CLI itself cannot start ("native
  // binary not installed", naming install.cjs) is not a login problem, and
  // nothing about the login fixes it. Repair the runtime now — the same
  // trigger the runner fires on a failed job — so the NEXT attempt meets a
  // binary that works, instead of every attempt failing the same way until
  // the daily check. After settling clears, so repairRuntime's own
  // loginInProgress() guard no longer sees this flow.
  if (repairNeeded) repairRuntime({ log: state.log }).catch(() => {})
}

// Did a sign-in fail because the runtime's own binary is broken? The same
// classification hosted_status.js applies to a failed run. Exported for the
// tests.
export function loginFailureNeedsRepair(detail) {
  return classifySubscription(detail)?.state === "runtime_broken"
}

// Undo what a failed sign-in left behind, so the next attempt — and the
// next run — starts from "signed out" rather than from a half-written
// credential the vendor refuses. Best effort and quick: a logout that
// hangs is killed, and a runtime with no logout is left alone — Claude
// Code among them, so a failed re-sign-in never costs a working login
// (its own, or a legacy token) anything.
async function signOut(state) {
  const { runtime, slug, plan } = state
  if (!plan.logoutArgs) return

  const { bin } = runtime.resolveBin()
  const env = spawnEnvFor(runtime, slug)
  await new Promise((resolve) => {
    let child
    try {
      child = spawn(bin || runtime.cli, plan.logoutArgs, { env, stdio: "ignore" })
    } catch {
      return resolve()
    }
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch { /* gone */ } }, 20000)
    child.on("error", () => { clearTimeout(timer); resolve() })
    child.on("close", () => { clearTimeout(timer); resolve() })
  })
  state.log(`  · signed ${runtime.name} out of the failed attempt`)
}

// Is a sign-in in flight? The idle timer waits for it, and so does an
// update — both its install and the restart after it. "In flight" runs from
// the moment one is asked for (even while it waits for an install to end)
// until its result has been checked and reported.
export function loginInProgress() {
  if (startsWaiting > 0) return true
  for (const state of sessions.values()) if (!state.finished || state.settling) return true
  return false
}

// An install that is running, as a promise that settles when it ends
// (whatever its outcome), and how many sign-ins are being started.
let installing = null
let startsWaiting = 0

export function installInProgress() {
  return installing !== null
}

// For a sign-in that is about to start: wait out an install that is running,
// and count as a sign-in in progress from this call until the returned
// `release` is called — which the caller does once its flow is registered.
// So an updater asking "is anyone signing in?" hears yes the whole way
// through, with no gap for a restart to fall into.
export async function holdForInstall(onWait = () => {}) {
  startsWaiting += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    startsWaiting -= 1
  }
  if (installing) {
    onWait()
    await installing
  }
  return release
}

// The three relay commands, as a job handler for the runner.
export async function handleLoginJob(job, log) {
  const params = job.params || {}
  switch (job.kind) {
    case "login.start": return startLogin(params, { log })
    case "login.code": return submitLoginCode(params)
    case "login.cancel": return cancelLogin(params)
    default: throw new Error(`Unknown sign-in command "${job.kind}".`)
  }
}

// ---------------------------------------------------------------------------
// Updates.
// ---------------------------------------------------------------------------

function sh(command, { timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { env: process.env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.stdout.on("data", (c) => (out = (out + c).slice(-4000)))
    child.stderr.on("data", (c) => (out = (out + c).slice(-4000)))
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: 1, output: error.message }) })
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, output: out }) })
  })
}

// What the last successful install put on this machine, and when — kept on
// the volume so it survives the restart the install ends with. Sent with
// every check so the server can decline to hand the same install back, and
// checked here too, so a server that does not know these fields yet cannot
// loop us either.
export function readUpdateState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(UPDATE_STATE_PATH, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export function saveUpdateState(state) {
  try {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
    fs.writeFileSync(UPDATE_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  } catch {
    // A state we could not write means one more retry later, not a failure now.
  }
}

// Ask the server whether this machine is behind. Never throws: a server we
// could not reach is a check that happens next time.
export async function checkForUpdates() {
  try {
    const runtime = getRuntime(hostedRuntimeId())
    const version = runtime ? await runtimeVersion(runtime) : null
    const last = readUpdateState()
    return await api.hostedUpdates({
      agentVersion: VERSION, runtime: runtime?.id || null, runtimeVersion: version,
      lastUpdateAt: last.applied_at || null,
      lastAgentTarget: last.agent_target || null,
      lastRuntimeTarget: last.runtime_target || null
    })
  } catch {
    return null
  }
}

// Does the plan name something installable that we have not just installed?
// `last` is what the previous install put here; a step whose target is the
// one we applied within the retry window is skipped, and an installer step
// (no target to compare) counts as the same install for that window.
export function updateWanted(plan, last = readUpdateState(), now = Date.now()) {
  if (!plan) return false
  const appliedAt = last && last.applied_at ? Date.parse(last.applied_at) : NaN
  const recent = Number.isFinite(appliedAt) && now - appliedAt < UPDATE_RETRY_AFTER_MS

  const agent = plan.agent && plan.agent.update && plan.agent.command &&
    !(recent && String(last.agent_target || "") === String(plan.agent.target || ""))
  const runtime = plan.runtime && plan.runtime.update && plan.runtime.command &&
    !(recent && String(last.runtime_target || "") === String(plan.runtime.target || ""))
  return Boolean(agent || runtime)
}

// Run the install commands the server named. True when something was
// installed and the process should restart; false when nothing was, or an
// install failed (the old build keeps running — a broken update is not a
// reason to stop taking work).
//
// The commands are the server's (`npm install -g …`, or a vendor's
// installer) and write under npm's prefix. Nothing here reads, moves or
// removes a login: not the vendor CLI's own files under HOME, not the tokens
// in hosted-auth.json, not this machine's pairing. The only file this
// function writes is hosted-updates.json.
export async function applyUpdates(plan, log = () => {}, { run = sh } = {}) {
  const steps = []
  if (plan?.agent?.update && plan.agent.command) steps.push(["the companion", plan.agent.command])
  if (plan?.runtime?.update && plan.runtime.command) steps.push([plan.runtime.key || "the runtime", plan.runtime.command])
  if (steps.length === 0) return false

  const work = (async () => {
    for (const [what, command] of steps) {
      log(`⬆ Updating ${what}…`)
      const result = await run(command)
      if (result.code !== 0) {
        log(`! Updating ${what} failed — keeping the current build. ${String(result.output || "").slice(-300).trim()}`)
        return false
      }
    }
    return true
  })()
  // Never rejects: a sign-in waiting on it only needs to know it is over.
  installing = work.then(() => {}, () => {})
  let installed = false
  try {
    installed = await work
  } finally {
    installing = null
  }
  if (!installed) return false

  saveUpdateState({
    applied_at: new Date().toISOString(),
    agent_target: plan?.agent?.update ? plan.agent.target || null : readUpdateState().agent_target || null,
    runtime_target: plan?.runtime?.update ? plan.runtime.target || null : readUpdateState().runtime_target || null,
    runtime_key: plan?.runtime?.key || null
  })
  log("✓ Updated.")
  return true
}

// ---------------------------------------------------------------------------
// Runtime health, and the repair.
//
// "Installed" everywhere else in this companion means "an executable file is
// where we looked" — which is the right question on a laptop, where a person
// installed the CLI and has run it. On a machine Configure My AI runs, npm
// put the CLI there unattended, and npm has a failure mode that passes every
// existence check: the platform-native binary ships as an OPTIONAL
// dependency, a failed optional dependency is skipped without failing the
// install, and what lands is a wrapper on the PATH that dies the moment it
// is spawned ("claude native binary not installed"). Nobody is at this
// terminal to notice, so every job sent here fails with the same error,
// forever.
//
// So on a hosted machine, health means RUNS, not exists: the runtime's own
// `--version`, which costs no tokens and no sign-in. A runtime that cannot
// answer it is repaired — with the force-reinstall command the server names
// in the update plan — and the verdict is reported either way, so the
// server can stop dispatching to a machine that would fail every turn.
// ---------------------------------------------------------------------------

// A repair that did not take is not retried sooner than this. The loop this
// guards against: a reinstall that "succeeds" (npm exit 0) without fixing
// anything, re-run on every failed job of a busy conversation.
export const REPAIR_RETRY_MS = 15 * 60 * 1000
const HEALTH_TIMEOUT_MS = 60000

// spawn with an argument array, unlike sh() above — a resolved binary path
// must never go through a shell.
function runBin(bin, args, { timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { env: buildSpawnEnv(null), stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      return resolve({ code: 1, output: error.message })
    }
    let out = ""
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch { /* gone */ } }, timeoutMs)
    child.stdout.on("data", (c) => (out = (out + c).slice(-4000)))
    child.stderr.on("data", (c) => (out = (out + c).slice(-4000)))
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: 1, output: error.message }) })
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, output: out }) })
  })
}

// Can the runtime actually start? `ok`, `missing` (no binary anywhere),
// `broken` (a binary that dies on `--version`), or `unknown` (no runtime to
// ask). The detail is the runtime's own last words, which is what the rule
// in hosted_status.js classifies and what a person reads on the Devices
// page.
export async function runtimeHealth(runtime = getRuntime(hostedRuntimeId())) {
  if (!runtime) return { status: "unknown", detail: null }
  if (!isInstalled(runtime)) {
    return { status: "missing", detail: `${runtime.name} is not installed on this machine.` }
  }
  // An HTTP runtime's "installed" is its server answering, which the
  // isAvailable check above already established. Nothing to spawn.
  if (!runtime.versionArgs || typeof runtime.resolveBin !== "function") return { status: "ok", detail: null }

  const { bin } = runtime.resolveBin()
  const result = await runBin(bin, runtime.versionArgs)
  if (result.code === 0) return { status: "ok", detail: null }

  const said = stripAnsi(result.output).split("\n").map((l) => l.trim()).filter(Boolean).join(" · ").slice(0, 300)
  return { status: "broken", detail: said || `${runtime.name} exited with code ${result.code} before saying anything.` }
}

// Was a repair attempted inside the retry window? Pure, for the tests.
export function repairTriedRecently(state = readUpdateState(), now = Date.now()) {
  const at = state && state.repair_at ? Date.parse(state.repair_at) : NaN
  return Number.isFinite(at) && now - at < REPAIR_RETRY_MS
}

let repairInFlight = false

// A reinstall is running. The idle clock reads this (with
// installInProgress) so it never asks to sleep under one.
export function repairInProgress() {
  return repairInFlight
}

// Put a runtime that cannot start back together, and say so either way.
//
// Called at boot, on the daily check, and by the runner the moment a job
// fails with the broken-install words — so a machine heals within a minute
// of the first failed turn instead of at tomorrow's check. Guards, in
// order: hosted machines only (a laptop's owner installs their own CLI),
// one at a time, never under a sign-in flow (the reinstall would yank the
// binary out from under it), and never twice within REPAIR_RETRY_MS.
//
// True only when the runtime was broken and now answers. Every other path
// returns false and leaves the verdict with the server: `runtime_broken`
// blocks dispatch there, so reporting is what stops the failed-turn loop
// even when the repair itself does not take.
export async function repairRuntime({ log = () => {} } = {}) {
  if (!isHosted() || repairInFlight || loginInProgress()) return false
  const runtime = getRuntime(hostedRuntimeId())
  if (!runtime) return false

  repairInFlight = true
  try {
    const health = await runtimeHealth(runtime)
    if (health.status === "ok" || health.status === "unknown") return false

    // Said before anything is attempted: dispatch must stop now, not after
    // a reinstall that may take minutes or fail.
    await api.hostedSubscription({
      runtime: runtime.id, profile: "default",
      state: "runtime_broken", detail: health.detail
    }).catch(() => {})

    const last = readUpdateState()
    if (repairTriedRecently(last)) {
      log(`! ${runtime.name} still cannot start and a repair was already tried in the last ${Math.round(REPAIR_RETRY_MS / 60000)} minutes — not retrying yet.`)
      return false
    }

    const plan = await checkForUpdates()
    const command = plan?.runtime?.repair || plan?.runtime?.command
    if (!command) {
      log(`! ${runtime.name} cannot start (${health.detail}) and the server named no repair command. It stays broken until the next update check.`)
      return false
    }

    log(`⚒ ${runtime.name} is ${health.status === "missing" ? "missing" : "installed but cannot start"} (${health.detail}) — reinstalling…`)
    saveUpdateState({ ...last, repair_at: new Date().toISOString() })
    const result = await sh(command)
    if (result.code !== 0) {
      log(`! Reinstalling ${runtime.name} failed. ${result.output.slice(-300).trim()}`)
      return false
    }

    const after = await runtimeHealth(runtime)
    if (after.status !== "ok") {
      log(`! ${runtime.name} still cannot start after reinstalling (${after.detail}). The machine stays blocked rather than failing every turn.`)
      await api.hostedSubscription({
        runtime: runtime.id, profile: "default",
        state: "runtime_broken", detail: after.detail
      }).catch(() => {})
      return false
    }

    log(`✓ ${runtime.name} starts again. Re-checking its sign-in…`)
    // The re-scan's probe is what clears the block: a login that answers
    // records `connected`, one that does not records its own verdict.
    await api.syncProfiles(await scanProfiles(), await runtimeCatalogue()).catch(() => {})
    return true
  } finally {
    repairInFlight = false
  }
}

// ---------------------------------------------------------------------------
// Boot stages.
//
// boot.sh stamps `boot_script_began` and `packages_ok` into a file on the
// root disk (fresh every cold boot); the companion adds when Fly started the
// machine (now minus the kernel's uptime) and when it began polling, and
// posts the lot once per boot. A restart after an update finds the
// `.reported` marker and says nothing — it was not a boot. A machine whose
// boot.sh predates the stamps still reports the two the companion knows.
// ---------------------------------------------------------------------------

const SCRIPT_STAGES = new Set(["boot_script_began", "packages_ok"])

// boot.sh's file — one "stage timestamp" per line — as { stage: iso }. The
// first stamp of a stage wins; anything else in the file is ignored.
export function parseBootStages(text) {
  const stages = {}
  for (const line of String(text || "").split("\n")) {
    const [stage, at] = line.trim().split(/\s+/)
    if (SCRIPT_STAGES.has(stage) && at && !stages[stage] && Number.isFinite(Date.parse(at))) stages[stage] = at
  }
  return stages
}

export function coldBootStages({ stagesText = "", uptimeSeconds = null, now = Date.now() } = {}) {
  const stages = {}
  if (Number.isFinite(uptimeSeconds) && uptimeSeconds >= 0) {
    stages.fly_state_started = new Date(now - uptimeSeconds * 1000).toISOString()
  }
  Object.assign(stages, parseBootStages(stagesText))
  stages.agent_listening = new Date(now).toISOString()
  return stages
}

function readUptimeSeconds() {
  try {
    return Number(fs.readFileSync("/proc/uptime", "utf8").split(/\s+/)[0])
  } catch {
    return null
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A report is worth a couple of tries — the first request after a resume can
// land on a socket that died while the machine was frozen — and never worth
// failing anything over.
async function postStages(post, stages, delays = [1000, 3000]) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await post({ stages, sentAt: new Date().toISOString() })
      return true
    } catch {
      if (attempt >= delays.length) return false
      await pause(delays[attempt])
    }
  }
}

export async function reportColdBoot({ post = api.hostedBoot, stagesPath = BOOT_STAGES_PATH, uptimeSeconds = readUptimeSeconds(), now = Date.now(), delays } = {}) {
  const marker = `${stagesPath}.reported`
  if (fs.existsSync(marker)) return false

  let text = ""
  try { text = fs.readFileSync(stagesPath, "utf8") } catch { /* an older boot.sh writes none */ }
  const reported = await postStages(post, coldBootStages({ stagesText: text, uptimeSeconds, now }), delays)
  if (reported) {
    try { fs.writeFileSync(marker, "") } catch { /* reported twice is harmless */ }
  }
  return reported
}

export function reportResume({ resumedAt, post = api.hostedBoot, delays } = {}) {
  return postStages(post, {
    fly_state_resumed: new Date(resumedAt).toISOString(),
    agent_listening: new Date().toISOString()
  }, delays)
}

// ---------------------------------------------------------------------------
// The boot script, kept current.
//
// The bootstrap writes /data/cma/boot.sh once, when the machine is made, and
// nothing used to rewrite it — so a better boot.sh (no apt-get on a healthy
// boot, no swap where a profile drops it, the stage stamps) reached new
// machines only. The update plan now carries the script this machine should
// have and its hash. When ours differs, the new one is written beside it,
// checked with `bash -n`, and renamed over the old: a rename is atomic, and
// the bash running the old file keeps reading the old file, so this is safe
// at any moment. It takes effect on the next cold boot; nothing restarts.
// ---------------------------------------------------------------------------

export const BOOT_SCRIPT_PATH = path.join(HOME, "boot.sh")

const sha256 = (data) => createHash("sha256").update(data).digest("hex")

function bashParses(file) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn("/bin/bash", ["-n", file], { stdio: "ignore" })
    } catch {
      return resolve(false)
    }
    child.on("error", () => resolve(false))
    child.on("close", (code) => resolve(code === 0))
  })
}

export async function syncBootScript(boot, { log = () => {}, target = BOOT_SCRIPT_PATH, parses = bashParses } = {}) {
  const script = boot?.script
  if (typeof script !== "string" || !boot.sha256) return false
  // A plan that is not a boot script, or arrived damaged, must never become
  // the one file that decides whether this machine can start at all.
  if (!script.startsWith("#!/bin/bash\n") || !script.includes("cma-agent start") || sha256(script) !== boot.sha256) return false

  let current
  try {
    current = fs.readFileSync(target)
  } catch {
    return false // no boot.sh: the bootstrap has not finished, and it writes one
  }
  // Trailing newlines aside: the bootstrap's heredoc adds one.
  if (String(current).trimEnd() === script.trimEnd()) return false

  const next = `${target}.next`
  try {
    fs.writeFileSync(next, script, { mode: 0o755 })
    if (!(await parses(next))) {
      fs.rmSync(next, { force: true })
      log("! The server's new boot script did not parse — keeping the current one.")
      return false
    }
    fs.renameSync(next, target)
  } catch (error) {
    try { fs.rmSync(next, { force: true }) } catch { /* nothing to clean */ }
    log(`! Could not update the boot script: ${error.message}`)
    return false
  }
  log("  · Updated the boot script — it takes effect the next time the machine starts cold.")
  return true
}

// ---------------------------------------------------------------------------
// Suspend and resume.
//
// The sleep endpoint answers one of three ways: `stay` (work is coming),
// `suspend` (do not exit: the server freezes this machine in a moment, and a
// later start resumes it from memory in seconds), or neither (exit, and the
// machine stops, as it always has). We offer to be frozen only when nothing
// stops it — a swap file does — and the server decides from the machine's
// profile.
//
// A frozen VM's timers simply stop. When it is resumed, the next look at the
// wall clock is minutes after the last one: that gap is how we know. Then the
// idle clock restarts (or the first tick would ask to sleep again at once),
// the long-polls the frozen sockets still hold are dropped so the job that
// woke us is claimed now rather than when they time out, and the resume is
// reported. A machine that was told to wait and is still running after
// SUSPEND_GRACE_MS was never frozen (the server's suspend failed and so did
// its stop); it stops itself, as before.
// ---------------------------------------------------------------------------

export const RESUME_WATCH_MS = 2000
// Far beyond any pause a busy event loop makes. A freeze shorter than this
// goes unnoticed, which is harmless: TCP's retransmits carry the poll it was
// frozen in across a pause that short, and the idle clock barely moved.
export const RESUME_GAP_MS = 30000
export const SUSPEND_GRACE_MS = 2 * 60 * 1000
// How long a woken machine with no job waits before it first asks whether it
// was an unused prewarm. The server decides; this only sets how early to ask.
export const UNUSED_ASK_AFTER_MS = 60 * 1000

export function sleepVerdict(answer) {
  if (answer?.stay) return "stay"
  if (answer?.suspend) return "suspend"
  return "stop"
}

// Two looks at the clock this far apart, when they were meant to be
// `expectedMs` apart, only happen to a machine that was frozen in between.
export function resumedAfter(gapMs, expectedMs = RESUME_WATCH_MS) {
  return gapMs > expectedMs + RESUME_GAP_MS
}

// No active swap. Unknown (no /proc/swaps) is a no: a machine we cannot see
// into is stopped, never frozen.
export function canBeSuspended(swaps = readProcSwaps()) {
  if (typeof swaps !== "string") return false
  return swaps.split("\n").slice(1).every((line) => line.trim() === "")
}

function readProcSwaps() {
  try {
    return fs.readFileSync("/proc/swaps", "utf8")
  } catch {
    return null
  }
}

// The idle side of the supervisor, with its clock and its calls passed in so
// the tests can drive it. `exit(code)` is the runner's way out.
//
// `busy` is true while an install or a runtime reinstall is running. Those
// raise no run count, and the update tick and this one are not serialized,
// so without it a quiet machine could be told to sleep with npm half way
// through: stopped, that is a broken companion on the next start; frozen,
// the install's connections are dead on resume. An unused prewarm asks from
// its first minute, which is exactly when a start or wake installs.
export function createIdleClock({
  activity, exit, log = () => {}, now = Date.now,
  askToSleep = (body) => api.hostedSleep(body), canSuspend = () => canBeSuspended(), onResume = () => {},
  busy = () => installInProgress() || repairInProgress(),
  keepAwake = () => false
}) {
  let stopping = false
  let suspendAskedAt = null
  let lastLookAt = now()
  // Since when this machine has been up with no job (boot or resume), and
  // the job clock as it stood then: a machine woken ahead of a message (the
  // composer's prewarm) that never got one asks to sleep early.
  let upSince = now()
  let jobClockAtUp = activity.lastJobAt

  const idle = () => activity.inflight === 0 && !loginInProgress() && now() - activity.lastJobAt >= IDLE_MS
  const unusedAskDue = () => activity.inflight === 0 && !loginInProgress() &&
    activity.lastJobAt === jobClockAtUp && now() - upSince >= UNUSED_ASK_AFTER_MS
  const minutes = Math.round(IDLE_MS / 60000)

  const clock = {
    get stopping() { return stopping },
    // Told to wait for the freeze, and not frozen yet.
    get suspending() { return suspendAskedAt !== null },

    stop(code) {
      stopping = true
      exit(code)
    },

    // True when this look at the clock found the machine had been frozen.
    watch() {
      const at = now()
      const gap = at - lastLookAt
      lastLookAt = at
      if (!resumedAfter(gap)) return false

      const wasSuspended = suspendAskedAt !== null
      suspendAskedAt = null
      activity.lastJobAt = at
      upSince = at
      jobClockAtUp = at
      log(`  · Back after ${Math.round(gap / 60000)} minutes${wasSuspended ? " suspended" : " with the clock stopped"} — taking work again.`)
      onResume({ wasSuspended, gapMs: gap, at })
      return true
    },

    async tick() {
      if (stopping) return
      clock.watch()

      if (suspendAskedAt !== null) {
        // Work arrived while we waited: the freeze was skipped (a wake beat
        // it), and this is an awake machine again.
        if (activity.inflight > 0 || activity.lastJobAt > suspendAskedAt) {
          suspendAskedAt = null
          return
        }
        if (now() - suspendAskedAt >= SUSPEND_GRACE_MS) {
          log("  · The machine was not suspended in time — stopping it instead.")
          clock.stop(0)
        }
        return
      }
      // "idle": nothing for IDLE_MS. "unused": woken, but no job has come
      // since — the server says stay unless this was a prewarm that went
      // unused past its short idle (CloudCompanions::Prewarm), so a machine
      // woken for any other reason keeps the normal idle.
      // Never under an install or a reinstall; the next tick asks again.
      if (busy()) return
      // A MetaTrader plan is running here (the server's keep_awake flag, or
      // a plan this machine knows it has deployed): the server is not even
      // asked. Counted as activity, so the machine gets a whole idle of its
      // own after the last plan stops.
      if (keepAwake()) {
        activity.lastJobAt = now()
        return
      }
      const reason = idle() ? "idle" : (unusedAskDue() ? "unused" : null)
      if (!reason) return

      let answer
      try {
        answer = await askToSleep({ reason, canSuspend: Boolean(canSuspend()) })
      } catch {
        // Could not tell the server. Stay up rather than vanish on it; the
        // next tick tries again.
        return
      }
      const why = reason === "idle" ? `Nothing to do for ${minutes} minutes` : "Woken ahead of a message that never came"
      switch (sleepVerdict(answer)) {
        case "stay":
          // Only the idle ask restarts the idle clock; an unused ask that is
          // told to stay leaves it running, so the normal idle still applies.
          if (reason === "idle") activity.lastJobAt = now()
          return
        case "suspend":
          suspendAskedAt = now()
          log(`  · ${why} — suspending the machine to save credits; it resumes in seconds.`)
          return
        default:
          log(`  · ${why} — stopping the machine to save credits.`)
          clock.stop(0)
      }
    }
  }
  return clock
}

// ---------------------------------------------------------------------------
// The update side of the supervisor, with its clock and its calls passed in
// so the tests can drive it.
//
//   check    ask the server what is current: every time the machine starts,
//            every time it wakes from a suspend, every 24 hours it stays
//            awake, and when a heartbeat says a newer companion is out.
//   install  when the machine is quiet — no run, no sign-in, not about to be
//            stopped or frozen — and not in the first minute after a start
//            or a wake: whatever the machine was woken FOR is claimed in
//            those seconds.
//   restart  when it is quiet AGAIN. An install takes a minute or more, and
//            a run or a sign-in that arrived meanwhile is finished first.
//
// Those two waits are what keep an upgrade from costing anyone a login. The
// install touches nothing a login lives in (see applyUpdates); the restart
// is the dangerous half, because a sign-in it kills is one the server later
// reads as failed, and a failed sign-in marks the login as needing one. So
// the restart never lands under a sign-in, from the moment one is asked for
// until its result has been reported (loginInProgress).
// ---------------------------------------------------------------------------
export function createUpdater({
  activity, restart, log = () => {}, now = Date.now,
  held = () => false, signingIn = loginInProgress,
  fetchPlan = checkForUpdates, install = applyUpdates, wanted = updateWanted,
  repair = (options) => repairRuntime(options), syncBoot = (boot, options) => syncBootScript(boot, options)
}) {
  let pending = null
  let restartOwed = false
  let upSince = now()
  let lastCheckAt = now()

  const busy = () => activity.inflight > 0 || signingIn()
  const justUp = () => now() - upSince < BOOT_UPDATE_DELAY_MS

  const restartWhenQuiet = () => {
    if (!restartOwed || busy() || held() || justUp()) return false
    restartOwed = false
    log("  · Restarting the companion on the new build.")
    restart()
    return true
  }

  // True when the companion is restarting.
  const tryUpdate = async () => {
    if (restartOwed) return restartWhenQuiet()
    // Never under a pending freeze: an install the snapshot cuts in half is
    // a broken companion on resume.
    if (!pending || busy() || held() || justUp()) return false
    const plan = pending
    pending = null
    if (!(await install(plan, log))) return false
    restartOwed = true
    if (restartWhenQuiet()) return true
    log("  · The new build starts once the run or sign-in in progress is done.")
    return false
  }

  const check = async () => {
    lastCheckAt = now()
    // Health before versions: an up-to-date wrapper whose native binary
    // never arrived is still a machine that fails every turn, and no
    // version compare will ever say so. A healthy runtime costs one
    // `--version` spawn.
    await Promise.resolve(repair({ log })).catch(() => {})
    const plan = await fetchPlan()
    if (plan?.note) log(`  · ${plan.note}`)
    await Promise.resolve(syncBoot(plan?.boot, { log })).catch(() => {})
    if (!restartOwed && wanted(plan)) {
      pending = plan
      log(`  · An update is available (${[plan.agent?.update && `cma-agent ${plan.agent.target}`, plan.runtime?.update && `${plan.runtime.key} ${plan.runtime.target || "latest"}`].filter(Boolean).join(", ")}) — installing when idle.`)
      await tryUpdate()
    }
    return plan
  }

  return {
    check,
    tryUpdate,
    get pending() { return pending !== null },
    get restartOwed() { return restartOwed },
    // The machine has just started, or has just been woken from a suspend.
    // Either way: ask now whether this is the latest companion — not at
    // tomorrow's check, and not only if a heartbeat happens to say so — and
    // give whatever it was woken for its minute before anything is
    // installed or restarted underneath it.
    woke() {
      upSince = now()
      return check()
    },
    // The heartbeat said a newer companion is out. Ask for the plan now
    // rather than at tomorrow's check — once per NUDGE_EVERY_MS, and not
    // while an update is already waiting for the machine to go quiet.
    nudge() {
      if (!nudgeDue(lastCheckAt, now()) || pending || restartOwed || held()) return false
      log("  · The server says a newer companion is out — checking now.")
      check().catch(() => {})
      return true
    }
  }
}

// ---------------------------------------------------------------------------
// The supervisor: idle sleep (stop or suspend), resume, the boot report and
// the update check, over the runner's activity counter. `exit(code)` is the
// runner's way out; it finishes what is in flight first.
// ---------------------------------------------------------------------------
export function supervise({ activity, log, exit, keepAwake = () => false }) {
  let updater = null

  const clock = createIdleClock({
    activity, log, exit, keepAwake,
    onResume: ({ wasSuspended, at }) => {
      api.abortLongPolls()
      if (wasSuspended) reportResume({ resumedAt: at }).catch(() => {})
      // A wake is a start as far as "is this the latest companion" goes.
      // boot.sh does not run on a resume and the daily timer was frozen with
      // everything else, so without this a machine that only ever suspends
      // would hear about a release from a heartbeat or not at all.
      updater?.woke().catch(() => {})
    }
  })

  updater = createUpdater({
    activity, log,
    held: () => clock.stopping || clock.suspending,
    restart: () => clock.stop(RESTART_EXIT_CODE)
  })

  const tick = async () => {
    if (clock.stopping) return
    if (await updater.tryUpdate()) return
    await clock.tick()
  }

  const idleTimer = setInterval(() => { tick().catch(() => {}) }, IDLE_TICK_MS)
  const watchTimer = setInterval(() => { clock.watch() }, RESUME_WATCH_MS)
  const updateTimer = setInterval(() => { updater.check().catch(() => {}) }, UPDATE_EVERY_MS)
  updater.woke().catch(() => {})

  return {
    stop() {
      clearInterval(idleTimer)
      clearInterval(watchTimer)
      clearInterval(updateTimer)
    },
    // The pollers are about to start: this boot is listening. Reported once
    // per boot, never awaited.
    listening() {
      reportColdBoot().catch(() => {})
    },
    // Waiting to be frozen. The runner holds its heartbeat meanwhile: the
    // server reads a heartbeat from a machine it marked asleep as "somebody
    // started it", which would restart the meter and cancel the suspend.
    suspending() {
      return clock.suspending
    },
    nudge() {
      return updater.nudge()
    }
  }
}

export function nudgeDue(lastCheckAt, now = Date.now()) {
  return now - lastCheckAt >= NUDGE_EVERY_MS
}
