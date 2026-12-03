import { execFile, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"

import { ensureProfileDir } from "./config.js"
import { hostedAuthEnv } from "./hosted_auth.js"
import { collectDocuments } from "./documents.js"
import { DEFAULT_RUNTIME, getRuntime, isHttpRuntime, isInstalled } from "./runtimes/index.js"
import { isScratchWorkspace } from "./repos.js"
import { isHosted } from "./hosted_status.js"
import { profileLockKey, withProfileLock } from "./profile_lock.js"
import { buildSpawnEnv } from "./spawn_env.js"

// ---------------------------------------------------------------------------
// The part of running a coding CLI that is the same whatever the vendor.
//
// Spawning, the NDJSON reader, the idle contract, the heartbeat, the partial
// text accumulation, the cancel path. Everything vendor-specific — flags,
// event shapes, permissions, login — lives in src/runtimes/<name>.js, and this
// file never names one.
//
// ── Two transports, one contract ──────────────────────────────────────────
//
// Most runtimes are a subprocess: spawn it, read NDJSON off stdout, kill it to
// cancel. One (Ollama) is an HTTP endpoint on the same machine: POST, read
// NDJSON off the response body, abort to cancel. The difference is confined to
// `runStreaming` vs `runStreamingHttp`, which resolve to the SAME result shape
// — events, exit code, stderr, why it ended — so every line after the call
// site is transport-blind. That is deliberate: the idle watchdog, the
// heartbeat, partial text and cancellation are the hard parts, and there is no
// version of this file where they exist twice.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Why there is no "how long may a run take" setting.
//
// Every total-duration ceiling we picked was wrong. 150s killed healthy work;
// 450s just moved the wall. The number cannot be right, because "a coding turn"
// is anywhere from four seconds to forty minutes and nothing about the request
// tells you which.
//
// These CLIs never face this question themselves, because they stream: the
// socket produces tokens continuously, and a read timeout measures the GAP
// between bytes rather than the total. A forty-minute turn is just a long
// series of short gaps. We were invoking a buffered format — not one byte
// until the whole run finishes — so a duration guess was the only instrument
// we had.
//
// So we stream too, and the question changes from "is this taking too long?"
// to "is this still alive?". IDLE_TIMEOUT_MS is the real contract: silence,
// not duration. MAX_RUN_MS exists only to reap a wedged process that is
// somehow still emitting; it is deliberately far beyond any real run.
// ---------------------------------------------------------------------------
// 120s was too tight even with partial messages, and the reason is tool
// execution rather than generation. While a shell tool runs the project's test
// suite, these CLIs emit nothing at all — there is no token to stream — and
// their own command timeouts allow up to ten minutes. So the silence budget
// has to clear the longest single tool call, or we kill healthy runs again,
// just later. Ten minutes of genuine silence really is stuck.
//
// This does not delay noticing a slept machine: the heartbeat below is on a
// timer, so the SERVER stops hearing from us within seconds of the process
// dying, whatever this value is.
const IDLE_TIMEOUT_MS = Number(process.env.CMA_IDLE_TIMEOUT_MS || 600000)
const MAX_RUN_MS = Number(process.env.CMA_MAX_RUN_MS || 4 * 60 * 60 * 1000)

// How long a dead process's pipes get to deliver what is still in them.
//
// `exit` says the process is gone. `close` says the process is gone AND every
// stdio stream it held has closed — and those are not the same event, because
// anything the CLI spawned inherits those pipes and keeps them open after the
// CLI itself is dead. A run we SIGKILL (cancelled from the web app, or past
// the idle ceiling) is precisely when that happens: the CLI dies, whatever it
// had running does not, and a promise waiting only on `close` never settles.
//
// It never settling is not a slow run. The runner holds a concurrency slot per
// job in flight and blocks when they are all taken, so one leaked slot is one
// less job this machine can run and enough of them stop it claiming work at
// all — silently, while the git-command lane beside it goes on answering. That
// is a companion that looks healthy in its own terminal while every coding turn
// sent to it sits in the queue until it expires.
//
// So: finish on `exit`, but give the pipes a moment first, because a clean run
// has real output still in flight and `close` is microseconds behind. A normal
// run never waits this out — `close` arrives and cancels the timer.
const PIPE_DRAIN_MS = 2000

// Let go of a settled run's pipes.
//
// Our end of them is a live handle on the event loop, and after the drain
// window nothing reads it — the promise has already resolved. Keeping it means
// a companion that has finished with a run still holds file descriptors open
// for as long as the orphan on the other end lives, which on a machine that
// cancels a few runs is a slow leak of exactly the resource a long-running
// daemon must not leak.
function releasePipes(child) {
  for (const stream of [child.stdout, child.stderr, child.stdin]) {
    try { stream?.destroy() } catch { /* already gone */ }
  }
}
const PROBE_TIMEOUT_MS = 20000

// Every process under `rootPid`, from `ps -A -o pid=,ppid=` output. Pure, for
// the tests.
export function descendantsOf(rootPid, psOutput) {
  const children = new Map()
  for (const line of String(psOutput || "").split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number)
    if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(pid)
  }

  const found = []
  const seen = new Set([rootPid])
  const queue = [rootPid]
  while (queue.length > 0) {
    for (const pid of children.get(queue.shift()) || []) {
      if (seen.has(pid)) continue
      seen.add(pid)
      found.push(pid)
      queue.push(pid)
    }
  }
  return found
}

// End a run and everything it started.
//
// child.kill() reaches the CLI and nothing under it. Whatever the CLI had
// running — a test suite, a dev server, a build — is handed to init the
// moment its parent dies and carries on: after Stop on a laptop, a process
// nobody is waiting for keeps the fans on until it ends by itself, and one
// that never ends (a server) stays for good. So the processes under the CLI
// are listed FIRST, while the tree still names them, and then all of it is
// killed together.
//
// One `ps`, only on this path (a cancel, the idle ceiling, a timeout) — a
// run that ends by itself is never looked at. If `ps` cannot be run the CLI
// is still killed, which is what happened before. Windows has no process
// tree to read this way and keeps the plain kill.
//
// Nothing is looked up for a child that has already exited: its number may
// belong to something else by now, and what it left behind can no longer be
// found under it anyway.
function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return

  const kill = (pids) => {
    try { child.kill("SIGKILL") } catch { /* already gone */ }
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
    }
  }
  if (!child.pid || process.platform === "win32") return kill([])

  execFile("ps", ["-A", "-o", "pid=,ppid="], { timeout: 2000 }, (error, stdout) => {
    kill(error ? [] : descendantsOf(child.pid, stdout).filter((pid) => pid !== process.pid))
  })
}

let resolvedSpawnCwd = null

// macOS can leave a terminal session in a directory the user no longer has
// permission to traverse. Node still inherits that cwd for every spawn, which
// surfaces as shell-init/getcwd noise and failed login probes even when the
// runtime itself is fine. Fall back to a directory we know is reachable.
export function spawnCwd(requested) {
  if (requested) return requested
  if (resolvedSpawnCwd) return resolvedSpawnCwd

  const fallbacks = [os.homedir(), os.tmpdir()].filter(Boolean)
  try {
    fs.accessSync(process.cwd(), fs.constants.X_OK)
    resolvedSpawnCwd = process.cwd()
    return resolvedSpawnCwd
  } catch {
    for (const dir of fallbacks) {
      try {
        fs.accessSync(dir, fs.constants.X_OK)
        resolvedSpawnCwd = dir
        return resolvedSpawnCwd
      } catch {
        /* try the next fallback */
      }
    }
    resolvedSpawnCwd = fallbacks[0] || "/tmp"
    return resolvedSpawnCwd
  }
}

// Node bootstrap and login probes should not dump cwd recovery noise into the
// operator's terminal when the real failure is elsewhere.
export function scrubProbeNoise(text) {
  return String(text || "")
    .split("\n")
    .filter((line) => !/shell-init: error retrieving current directory|getcwd: cannot access parent|cachedCwd = rawMethods|does_own_process_state/i.test(line))
    .join("\n")
    .trim()
}

// A progress post does two jobs, and they want different rates.
//
// As a heartbeat it only has to beat the server's silence budget, so every 10s
// is plenty and one dropped post costs nothing. Crucially it fires on a TIMER,
// not on events: during a long tool call there are no events, and a run that
// only heartbeats when the model speaks would be reaped by the server halfway
// through its own test suite.
//
// As a ticker it is what someone is reading, and "Starting up" left on screen
// while the model is already three files in is a worse lie than no ticker.
// So it also posts the moment the note CHANGES, rate-limited to once a second
// so a burst of tool calls can't flood the endpoint.
const MIN_NOTE_INTERVAL_MS = 1000
const HEARTBEAT_EVERY_MS = 10000
// The answer text has a cadence of its own, and it is not the note's.
//
// It used to share the once-a-second ceiling AND the note's clock, and only
// ever posted from inside an event. A warm Claude Code reply is a second of
// text_deltas right after the "Starting up" note, so every delta landed inside
// that note's second and nothing was posted until the result: the web app got
// the first word, if anything, then the whole answer in one chunk. So text has
// its own clock, a shorter one, and a trailing post when the window closes, so
// the last words of a burst go out without waiting for an event that may never
// come. At most one text post is in flight at a time: a slow server sets the
// pace instead of collecting a pile of overlapping posts.
export const PARTIAL_EVERY_MS = 300
// Extension browser turns must learn about Stop quickly so Cursor stops
// issuing MCP tool calls; the default 10s heartbeat leaves the CLI alive too long.
const BROWSER_EXTENSION_HEARTBEAT_EVERY_MS = 1000

// Feed the prompt and close the pipe, without ever taking the process down.
//
// A failed spawn (the CLI moved, PATH changed under a service) still hands
// back a child whose stdin errors on write. Unhandled, that EPIPE is an
// uncaught exception in the companion — a crashed daemon instead of one failed
// job. The spawn error handler that follows is what reports the real cause.
function feedStdin(child, input) {
  try {
    child.stdin.on("error", () => {})
    if (input !== undefined && input !== null) child.stdin.write(input)
    child.stdin.end()
  } catch {
    // Nothing to do: the 'error' event on the child carries the real reason.
  }
}

// `env` is the child's WHOLE environment, here and in runStreaming: nothing
// is added from the companion's own. Build it with spawnEnvFor.
function run(bin, args, { env, timeoutMs = IDLE_TIMEOUT_MS, input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: env || buildSpawnEnv(null),
      cwd: spawnCwd(cwd),
      stdio: ["pipe", "pipe", "pipe"]
    })

    let stdout = ""
    let stderr = ""
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)

    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))

    // One settle, whichever of the three gets here first. See PIPE_DRAIN_MS:
    // `close` can never arrive, and this promise is somebody's job slot.
    let settled = false
    let drain = null
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(drain)
      releasePipes(child)
      resolve(result)
    }

    child.on("error", (error) =>
      finish({ code: -1, stdout, stderr: error.message, timedOut: false, spawnError: error }))

    child.on("close", (code) => finish({ code, stdout, stderr, timedOut }))

    child.on("exit", (code) => {
      drain = setTimeout(() => finish({ code, stdout, stderr, timedOut }), PIPE_DRAIN_MS)
    })

    feedStdin(child, input)
  })
}

// Spawn a runtime in streaming mode and consume its NDJSON.
//
// Resolves with every event we saw plus how the process ended. The idle clock
// resets on ANY byte from either pipe — a tool running for three minutes is
// silent on stdout but the run is plainly alive, so stderr counts too.
//
// `control`, when given, is handed a `kill()` the caller may invoke to end
// the run deliberately (the server said the job was cancelled). SIGKILL, not
// SIGTERM: mid-tool-call these CLIs can linger on a polite signal, and a
// cancelled run has nothing worth a graceful exit — and the whole tree, not
// only the CLI (see killTree). The result carries `killed: true` so the
// caller can tell "we stopped it" from "it died".
function runStreaming(bin, args, { env, cwd, input, onEvent, onTick, control, heartbeatEveryMs = HEARTBEAT_EVERY_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: env || buildSpawnEnv(null),
      cwd: spawnCwd(cwd),
      stdio: ["pipe", "pipe", "pipe"]
    })

    // Closed immediately whether or not we had anything to send: with stdin
    // left open, a build that reads from it waits forever for input that is
    // never coming.
    feedStdin(child, input)

    const events = []
    const startedAt = Date.now()
    let lastActivity = Date.now()
    let buffer = ""
    let stderr = ""
    let idleOut = false
    let overran = false
    let killed = false
    const counters = { badLines: 0 }

    if (control) {
      control.kill = () => {
        killed = true
        killTree(child)
      }
    }

    const watchdog = setInterval(() => {
      const now = Date.now()
      if (now - lastActivity > IDLE_TIMEOUT_MS) {
        idleOut = true
        killTree(child)
      } else if (now - startedAt > MAX_RUN_MS) {
        overran = true
        killTree(child)
      }
    }, 1000)

    // Independent of events, and that is the point: while a shell tool runs the
    // project's test suite there are no events for minutes, but the run is
    // plainly alive and the server has to keep hearing so.
    const heartbeat = onTick
      ? setInterval(() => { try { onTick() } catch { /* ignore */ } }, heartbeatEveryMs)
      : null

    let settled = false
    let drain = null

    const finish = (code, spawnError) => {
      if (settled) return
      settled = true
      clearInterval(watchdog)
      clearTimeout(drain)
      if (heartbeat) clearInterval(heartbeat)
      releasePipes(child)
      resolve({
        code, events, stderr, badLines: counters.badLines, idleOut, overran, killed, spawnError,
        elapsedMs: Date.now() - startedAt
      })
    }

    child.stdout.on("data", (chunk) => {
      lastActivity = Date.now()
      buffer += chunk
      // NDJSON: one complete event per line. The trailing fragment stays in
      // the buffer until its newline arrives.
      let newline
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        consumeLine(line, { events, onEvent, counters })
      }
    })

    child.stderr.on("data", (chunk) => {
      lastActivity = Date.now()
      stderr += chunk
    })

    child.on("error", (error) => finish(-1, error))
    child.on("close", (code) => finish(code))
    // The backstop. See PIPE_DRAIN_MS — this is the one that keeps a killed run
    // from taking a concurrency slot to the grave.
    child.on("exit", (code) => { drain = setTimeout(() => finish(code), PIPE_DRAIN_MS) })
  })
}

// One NDJSON line, parsed and dispatched. Shared by both transports so a
// malformed line is counted the same way whether it came off a pipe or a
// socket — `badLines` is what tells "the CLI printed a banner" apart from "the
// CLI printed nothing".
function consumeLine(line, { events, onEvent, counters }) {
  const trimmed = line.trim()
  if (!trimmed) return

  try {
    const event = JSON.parse(trimmed)
    events.push(event)
    if (onEvent) {
      // A throwing callback is the caller's problem, not a reason to abandon
      // a run that is going fine.
      try { onEvent(event) } catch { /* ignore */ }
    }
  } catch {
    counters.badLines += 1
  }
}

// The HTTP twin of runStreaming.
//
// Same promise, same resolved shape, same three ways to end: idle too long,
// ran past the ceiling, or killed on purpose. `code` is 0 or 1 rather than a
// real exit status because there is no process — what matters downstream is
// only whether the runtime finished cleanly, and every adapter reads its own
// events for the actual outcome.
//
// A non-2xx response is not thrown: the body is the runtime's own error text
// ({"error":"model 'x' not found"}), and reporting that beats reporting the
// status code it arrived under. It lands in `stderr`, which is exactly where
// the CLI path puts the same information.
function runStreamingHttp(request, { onEvent, onTick, control, heartbeatEveryMs = HEARTBEAT_EVERY_MS } = {}) {
  return new Promise((resolve) => {
    const events = []
    const counters = { badLines: 0 }
    const startedAt = Date.now()
    const controller = new AbortController()

    let lastActivity = Date.now()
    let idleOut = false
    let overran = false
    let killed = false
    let noAnswer = false
    let stderr = ""
    let settled = false

    if (control) {
      control.kill = () => {
        killed = true
        controller.abort()
      }
    }

    const watchdog = setInterval(() => {
      const now = Date.now()
      if (now - lastActivity > IDLE_TIMEOUT_MS) {
        idleOut = true
        controller.abort()
      } else if (now - startedAt > MAX_RUN_MS) {
        overran = true
        controller.abort()
      }
    }, 1000)

    // Independent of events, for the same reason it is on the CLI path: the
    // server is waiting on liveness, and a model that is still loading its
    // weights produces nothing for a minute while being perfectly alive.
    const heartbeat = onTick
      ? setInterval(() => { try { onTick() } catch { /* ignore */ } }, heartbeatEveryMs)
      : null

    const finish = (code, spawnError) => {
      if (settled) return
      settled = true
      clearInterval(watchdog)
      if (heartbeat) clearInterval(heartbeat)
      resolve({
        code, events, stderr, badLines: counters.badLines,
        idleOut, overran, killed, spawnError,
        elapsedMs: Date.now() - startedAt
      })
    }

    // The connect timeout covers ONLY the round trip to response headers — it
    // is cleared the moment fetch settles, below. It must not outlive that: a
    // large model can take a minute to produce its first token, and a
    // first-token deadline would kill exactly the runs this feature exists for.
    // Once headers are in, the idle watchdog owns the clock.
    const connectTimer = request.connectTimeoutMs
      ? setTimeout(() => {
          noAnswer = true
          controller.abort()
        }, request.connectTimeoutMs)
      : null

    ;(async () => {
      let response
      try {
        response = await fetch(request.url, {
          method: request.method || "POST",
          headers: request.headers || { "Content-Type": "application/json" },
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
          signal: controller.signal
        })
      } catch (error) {
        // An abort here is ours: the watchdog, a cancel, or the connect timer.
        // Anything else is the machine saying nobody is listening — and the
        // adapter's classifier turns that into an address and a command.
        if (killed || idleOut || overran) return finish(1)
        if (noAnswer) {
          return finish(-1, new Error(
            `Nothing answered within ${Math.round(request.connectTimeoutMs / 1000)}s. ECONNREFUSED`
          ))
        }
        return finish(-1, error)
      } finally {
        if (connectTimer) clearTimeout(connectTimer)
      }

      lastActivity = Date.now()

      if (!response.ok) {
        stderr = (await response.text().catch(() => "")).slice(0, 2000) ||
                 `The runtime answered ${response.status}.`
        return finish(1)
      }

      if (!response.body) {
        stderr = "The runtime answered with an empty body."
        return finish(1)
      }

      const decoder = new TextDecoder()
      let buffer = ""

      try {
        for await (const chunk of response.body) {
          lastActivity = Date.now()
          buffer += decoder.decode(chunk, { stream: true })

          let newline
          while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            consumeLine(line, { events, onEvent, counters })
          }
        }
        // A stream that ends without a trailing newline still has one event in
        // it, and for a short answer that event is the whole result.
        consumeLine(buffer, { events, onEvent, counters })
      } catch (error) {
        // Aborted mid-answer. Everything already read stays — a cancelled run
        // still shows the user what it had written by the time they stopped it.
        if (!(killed || idleOut || overran)) {
          stderr = String(error?.message || error).slice(0, 500)
          return finish(1)
        }
        return finish(1)
      }

      finish(0)
    })()
  })
}

// What a failure needs to know about the run that produced it.
//
// One fact so far, and it is the one that made "sign in again" a dead end: an
// expired login has to be named, because on a machine with two of them the
// generic command signs the wrong one in. See loginCommand in
// runtimes/shared.js.
//
// And, when the run produced them, its own structured failure: the API status
// and error code the CLI reported in-band, and the plan's last rate-limit
// event (for a reset time). The adapter reads those before any words.
function failureContext(job, output = null) {
  const context = { profileSlug: job?.profileSlug || "" }
  if (output?.errorStatus) context.errorStatus = output.errorStatus
  if (output?.errorCode) context.errorCode = output.errorCode
  if (output?.usage?.plan_usage) context.planUsage = output.usage.plan_usage
  return context
}

// A runtime's per-profile environment.
//
// The empty slug is the ambient login — the one you get by running the CLI
// with no override set. Most people have exactly that and nothing else, and it
// should work with no setup at all. Cursor is the exception (`ambientProfile:
// false`): its allowance is a file we have to own, so even "default" is a
// directory we manage. See src/runtimes/cursor.js.
//
// On a cloud machine a LEGACY Claude login is a token an older sign-in
// captured (`setup-token`) rather than a file the CLI keeps; hostedAuthEnv
// hands it back as the environment variable the CLI reads until the CLI has
// its own login for that profile, and is {} everywhere else. It is the only
// source of that token in a spawn's environment — see src/hosted_auth.js.
export function envForProfile(runtime, slug) {
  const auth = hostedAuthEnv(runtime, slug)
  if (!runtime.configDirEnvVar) return auth
  if (!slug && runtime.ambientProfile !== false) return auth

  return { ...auth, [runtime.configDirEnvVar]: ensureProfileDir(runtime, slug) }
}

// The WHOLE environment a provider's app is started with, built here and
// nowhere else: every spawn of a provider CLI — a run, a probe, the sign-in
// check before a run, a sign-in — gets this and nothing from the companion's
// own environment beyond it.
//
//   * the inherited part: on a cloud machine an allowlist (PATH, HOME, the
//     locale, proxy and certificate variables, the runtime's own config
//     directory variable — see src/spawn_env.js); on a laptop the owner's
//     environment minus the companion's credentials;
//   * the login: the profile's config directory and, for a legacy cloud
//     login only, the saved token (envForProfile);
//   * the turn: what the runtime declares for this job (its envFor) — the
//     GitHub and web channels its tool servers and git read. The bot-tools
//     token is not among them: it goes to the tool server alone.
//
// `job` is absent for anything that is not a turn. `options` is for the tests.
export function spawnEnvFor(runtime, slug, job, { filesDir, ...options } = {}) {
  const extra = { ...envForProfile(runtime, slug) }
  if (job && typeof runtime.envFor === "function") Object.assign(extra, runtime.envFor(job, { filesDir }))
  return buildSpawnEnv(runtime, extra, options)
}

// The directory a runtime's own config lands in for this profile, or null when
// the runtime is running ambient. Adapters that write files need it; the rest
// ignore it.
function configDirFor(runtime, slug) {
  if (!slug && runtime.ambientProfile !== false) return null
  return ensureProfileDir(runtime, slug)
}

// Which account a login actually resolves to, for the runtimes that can say.
//
// The label on a profile is what someone typed; this is what the CLI resolved,
// and they are different claims. On macOS especially they can disagree without
// anything looking wrong — see the note on claudeCode.readAccount — so this is
// the difference between "we think Work pays" and "Work pays".
//
// Never fatal. A runtime with no answer, an unreadable file or a build that
// moved the field all mean "we can't tell", which costs a line of display and
// nothing else.
export function profileAccount(runtime, slug) {
  if (typeof runtime?.readAccount !== "function") return null

  try {
    return runtime.readAccount({ configDir: configDirFor(runtime, slug) })
  } catch (_error) {
    return null
  }
}

export async function runtimeVersion(runtime) {
  // An HTTP runtime knows how to ask its own server. There is no binary whose
  // `--version` would be the right answer anyway: the CLI on this machine and
  // the server it talks to can be different builds, and the one doing the work
  // is the server.
  if (runtime.version) return runtime.version()

  const { bin } = runtime.resolveBin()
  if (!bin) return null

  const result = await run(bin, runtime.versionArgs, { env: spawnEnvFor(runtime), timeoutMs: 10000 })
  if (result.code !== 0) return null
  return result.stdout.trim().split("\n")[0] || null
}

// What this runtime can actually run, when only the machine knows.
//
// Every hosted vendor has a catalogue we can hold as a constant. A model the
// user pulled onto their own disk has no catalogue anywhere but that disk, so
// the runtime reports it and the server stores it per device. A runtime that
// doesn't declare `reportsModels` has a curated list and contributes nothing
// here.
export async function runtimeModels(runtime) {
  if (!runtime.reportsModels || typeof runtime.listModels !== "function") return []

  try {
    return await runtime.listModels()
  } catch {
    // A model list we couldn't read is not a reason to fail a scan. The stored
    // catalogue simply stays as it was until the next one succeeds.
    return []
  }
}

// Is this profile signed in and usable? The cheapest possible real request: if
// it answers at all, the login works.
export async function probeProfile(runtime, slug) {
  // Runtimes with no login have their own idea of "usable" — for Ollama it is
  // "the server answers and has a model", which no spawn could establish.
  if (runtime.probe) return runtime.probe(slug)

  const { bin } = runtime.resolveBin()
  if (!bin) return { status: "not_installed" }

  const probe = async () => probeVerdict(await run(bin, runtime.probeArgs(), {
    env: spawnEnvFor(runtime, slug),
    timeoutMs: PROBE_TIMEOUT_MS
  }))
  // A probe is a real request, so on a login whose token is single-use it
  // refreshes like a run does and must take its turn (profile_lock.js). A
  // probe that cannot get a turn soon says "could not tell", not signed out.
  if (!runtime.oneJobPerProfile) return probe()
  return withProfileLock(profileLockKey(runtime, slug), probe, { timeoutMs: PROBE_TIMEOUT_MS })
    .catch(() => ({ status: "unknown", detail: "busy with another job" }))
}

// The vendors' own "you are signed out" sentences, and nothing looser. The
// first version of this matched bare `auth` (which "author" and "authority"
// contain), `expired`, `credential` and `api key`, so a probe that failed for
// any other reason — a 529 whose body mentioned authorization headers, a
// usage window, a cold machine timing out — read as logged_out, and on a
// cloud machine that is the verdict that blocks every run.
const SIGNED_OUT_RE = /not logged in|\blog ?in\b|please (run )?\/login|sign ?in (again|required|to continue)|unauthori[sz]ed|\b401\b|authenticat|invalid (api[ -]?key|x-api-key)|api[ -]?key (is )?(invalid|missing|required|not set)|oauth|token (is |was |has )?(invalid|expired|revoked|missing)|credentials? (are |is |have |has )?(invalid|expired|revoked|missing)/

// A probe's exit and output as a login status. Exported for the tests: the
// line between "signed out" and "could not tell" decides whether a cloud
// machine takes work, and it should not be reachable only by spawning a CLI.
export function probeVerdict(result) {
  if (result.code === 0) return { status: "ready" }

  const stderr = scrubProbeNoise(result.stderr)
  const stdout = scrubProbeNoise(result.stdout)
  const message = `${stderr}\n${stdout}`.toLowerCase()
  if (SIGNED_OUT_RE.test(message)) return { status: "logged_out" }
  // Genuinely unknown — a timeout, an overloaded vendor, a usage window —
  // and said so, never reported as a login problem the user cannot find.
  const detail = scrubProbeNoise(`${result.stderr || ""}\n${result.stdout || ""}`).slice(0, 200)
  return detail ? { status: "unknown", detail } : { status: "unknown" }
}

// Interactive sign-in for a profile. stdio is inherited so the user sees the
// vendor's own login flow — we are handing over, not proxying, and the
// credential it writes is never something we read.
export function loginProfile(runtime, slug, options = {}) {
  return new Promise((resolve) => {
    // Options reach the adapter rather than the argv directly: a sign-in flag
    // is the vendor's own vocabulary (Grok Build spells the no-browser flow
    // `--device-auth`), and an adapter that has no such flow ignores the
    // argument entirely.
    const args = runtime.loginArgs(options)
    if (!args) return resolve(false)

    const child = spawn(runtime.resolveBin().bin || runtime.cli, args, {
      env: spawnEnvFor(runtime, slug),
      cwd: spawnCwd(),
      stdio: "inherit"
    })
    child.on("close", (code) => resolve(code === 0))
    child.on("error", () => resolve(false))
  })
}

// Flatten a conversation into one prompt.
//
// These CLIs take a single prompt rather than a message array, so prior turns
// are rendered inline. That is a real difference from calling a Messages API
// directly, and it is why a long conversation costs more here than it would
// with prompt caching on the API path.
function renderConversation(messages) {
  return messages
    .map((message) => {
      const role = message.role === "assistant" ? "Assistant" : "User"
      const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content)
      return `${role}: ${content}`
    })
    .join("\n\n")
    .concat("\n\nAssistant:")
}

// Some failures mean "this build is older than these flags" rather than "the
// run failed". Detected so we can retry a reduced invocation instead of
// telling the user their perfectly good machine is broken.
function looksUnsupported(stderr) {
  return /unknown option|unrecognized option|unknown argument|invalid( value for)? --output-format|requires --verbose|unknown arguments?:/i
    .test(String(stderr || ""))
}

// The flags that buy capability rather than correctness. If a build rejects one
// of these, the right outcome is a turn that runs with less — the model edits
// files and says it cannot ship — not a turn that dies. Losing the whole run to
// a flag we added is the failure mode this codebase has already produced twice.
const CAPABILITY_FLAGS = new Set([
  "--mcp-config", "--strict-mcp-config", "--setting-sources", "--allowedTools", "--disallowedTools", "--permission-mode",
  "--allowed-tools", "--exclude-tools", "--approval-mode", "--force", "--workspace",
  // codex: the sandbox/approval composite and the trust-check bypass.
  "--full-auto", "--sandbox", "--skip-git-repo-check",
  // antigravity: the edits-only auto-approval (one token, spelled with `=`).
  "--mode=accept-edits",
  // codewhale: run-without-asking; its --sandbox is already covered above.
  "--auto",
  // grok: the automation hygiene flag only. `--yolo`, `--allow` and `--deny`
  // are deliberately absent — dropping those on a degraded retry would leave a
  // run auto-approving tool calls with no deny list behind it, which is worse
  // than the failed run that a rejected flag otherwise causes.
  "--no-auto-update",
  // claude_code: the effort dial. A build older than the flag runs the turn
  // at its default effort rather than not at all. `--resume` is deliberately
  // NOT here: stripping it would leave a resumed turn's prompt — the new
  // message alone — with no history behind it; a resume that fails is
  // retried by the adapter's fallbackJob instead, with the full history.
  "--effort",
  // grok (and claude_code): the composer's step cap. A Grok build older than
  // the flag would otherwise fail EVERY turn on an option we added; without
  // it the turn runs uncapped, still bounded by the server's run deadline
  // and this companion's silence timeout.
  "--max-turns"
])

function rejectedCapabilityFlag(stderr) {
  const text = String(stderr || "")
  if (!looksUnsupported(text)) return null

  for (const flag of CAPABILITY_FLAGS) {
    if (text.includes(flag)) return flag
  }
  return null
}

// Drop every capability flag and the values that belong to it. The variadic
// ones own every word up to the next flag; the rest own exactly one, and a
// boolean flag (`--force`) owns none — which is why the loop peeks rather than
// assuming.
//
// Exported so the degraded argv can be asserted rather than assumed.
export function withoutCapabilityFlags(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (!CAPABILITY_FLAGS.has(args[i])) { out.push(args[i]); continue }
    while (i + 1 < args.length && !args[i + 1].startsWith("-")) i++
  }
  return out
}

// The end of the last complete sentence in `text`: the index just past its
// punctuation (and any closing quote), or -1 when there is none. A sentence
// end is punctuation followed by whitespace, so "v1.2" and "e.g.Foo" are not.
export function lastSentenceEnd(text) {
  let cut = -1
  for (const match of String(text).matchAll(/[.!?…]["')\]]*(?=\s)/g)) cut = match.index + match[0].length
  return cut
}

// `text` as pieces of at most `max` characters, each ending where a sentence
// does, or at a word when one sentence alone is longer than `max`. Nothing is
// dropped: the pieces joined by single spaces are `text`.
export function splitNarration(text, max) {
  let rest = String(text || "").replace(/\s+/g, " ").trim()
  const pieces = []
  while (rest.length > max) {
    const head = rest.slice(0, max + 1)
    let cut = lastSentenceEnd(head.slice(0, max))
    if (cut < max * 0.3) cut = head.lastIndexOf(" ", max)
    if (cut <= 0) cut = max
    pieces.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) pieces.push(rest)
  return pieces
}

// Everything about telling the server what a run is doing, in one place.
//
// It has to be one place because the two transports would otherwise each grow
// their own answer to the same four questions: what is it doing, how much has
// it written, how do I stop it, and how often may I say so. Those answers are
// tuned (see MIN_NOTE_INTERVAL_MS and HEARTBEAT_EVERY_MS) and drift between
// two copies is invisible until a local run stops streaming in the web app.
//
// `control` is filled in later by whichever runner is used — with a kill() for
// a child process, or an abort() for a request. Handed to the caller on every
// post so it can stop the run the moment the server answers a heartbeat with
// "this job was cancelled".
export function progressTracker(runtime, onProgress, control, { heartbeatEveryMs = HEARTBEAT_EVERY_MS } = {}) {
  let lastNote = null      // the newest thing we know it is doing
  let postedNote = null    // the newest thing we have told the server
  let lastPost = 0         // any post: the heartbeat's clock
  let lastNotePost = 0     // a post that carried a new note: the ticker's clock
  let lastPartialPost = 0  // a post that carried text: the stream's clock
  let partialText = ""     // every answer token seen so far, in order
  let postedPartial = ""   // how much of it the server has been sent
  let textInFlight = 0     // text posts the server has not answered yet
  let textTimer = null     // the trailing post for text that arrived mid-window
  let stopped = false
  // Reasoning tokens, buffered until they make a sentence (or a tool call
  // arrives). Posted as a thinking-log line rather than the ticker word
  // "Thinking", which is what used to fill a Grok turn and say nothing.
  let thoughtBuf = ""
  // The answer text the model wrote since its last tool call. On a runtime
  // that narrates between calls (`interimTextToTrace`) this is not the answer
  // but a note to the trace: it goes there when the next call starts, and
  // only what follows the LAST call stays the answer.
  let segmentBuf = ""
  // Is the unposted `lastNote` a piece of reasoning (true), or a tool step?
  let lastNoteIsThought = false

  // Every path this run wrote, in order, deduped by the Set. Read back at the
  // end and sent with the result, so a document produced on this machine
  // exists somewhere other than this machine. See documents.js.
  const written = new Set()

  const cancel = () => { try { control.kill?.() } catch { /* already gone */ } }

  // `repeat` distinguishes the two reasons we post. A note the server has
  // already seen is liveness only and must not be appended to the visible
  // trace again — that is what turned the ticker into "Reading foo.rb" six
  // times in a row when the model was doing one thing slowly.
  //
  // `partial` rides along on every post — heartbeats included, since the
  // answer keeps growing while the note stands still. Null when there is no
  // text yet, so a run that never streams posts exactly what it always did.
  //
  // Only a non-repeat post counts the note as told: the server ignores the
  // note on a repeat, so a text post that went out while a new note waited
  // out its second must leave that note pending, not mark it delivered.
  //
  // `onProgress` may return a promise (the runner returns its POST). When it
  // does, a text post holds the next one until it settles; when it doesn't,
  // nothing is gated, so a plain callback behaves as it always did.
  const post = (repeat) => {
    if (!onProgress) return
    const now = Date.now()
    lastPost = now
    if (!repeat) {
      lastNotePost = now
      postedNote = lastNote
    }
    const carriesText = !!partialText
    if (carriesText) {
      lastPartialPost = now
      postedPartial = partialText
    }
    const sent = onProgress(lastNote || "Working", { repeat, partial: partialText || null, cancel })
    if (carriesText && sent && typeof sent.then === "function") {
      textInFlight += 1
      const settled = () => {
        textInFlight -= 1
        flushText()
      }
      sent.then(settled, settled)
    }
  }

  // A new note that has waited out its second and still not been told.
  const noteDue = () =>
    lastNote !== null && lastNote !== postedNote && Date.now() - lastNotePost >= MIN_NOTE_INTERVAL_MS

  // Post the answer so far if it has grown: now, if its window is open and no
  // text post is waiting on the server; otherwise once the window closes (a
  // timer) or the post in flight settles (its callback lands back here). A
  // note that has come due rides the same post rather than waiting for one.
  const flushText = () => {
    if (!onProgress || stopped || partialText === postedPartial || textInFlight > 0) return
    const wait = PARTIAL_EVERY_MS - (Date.now() - lastPartialPost)
    if (wait <= 0) {
      if (textTimer) { clearTimeout(textTimer); textTimer = null }
      post(!noteDue())
      return
    }
    if (textTimer) return
    textTimer = setTimeout(() => { textTimer = null; flushText() }, wait)
    // A pending text post must never be what keeps the process alive.
    textTimer.unref?.()
  }

  // One whole narration note is at most this long; the server keeps 2,000.
  const THOUGHT_NOTE_MAX = 1900
  // A buffer this long is posted at its last sentence end rather than held
  // until the next tool call, so a long think still reaches the trace.
  const THOUGHT_FLUSH_AT = 600

  // Reasoning goes to the log as WHOLE sentences. It used to be cut at 160
  // characters (or any newline) and `slice(0, 180)`ed, which split sentences
  // across log lines mid-word-run, and a second note landing inside the
  // first one's one-second window replaced it outright, so words vanished
  // between fragments. Now a note that is still waiting to be posted is
  // joined with the next piece of narration instead of overwritten, a tool
  // step waiting its turn is posted before narration may take its place, and
  // anything too long for one note is split at sentence (then word) ends and
  // posted piece by piece, none of it dropped.
  const queueThought = (snippet) => {
    if (!snippet) return
    const waiting = lastNote !== null && lastNote !== postedNote
    if (waiting && !lastNoteIsThought && onProgress) post(false)
    if (waiting && lastNoteIsThought) {
      if (`${lastNote} ${snippet}`.length <= THOUGHT_NOTE_MAX) {
        lastNote = `${lastNote} ${snippet}`
        return
      }
      if (onProgress) post(false)
    }
    lastNote = snippet
    lastNoteIsThought = true
  }

  const flushThought = ({ all = true } = {}) => {
    let text = thoughtBuf.replace(/\s+/g, " ").trimStart()
    if (!all) {
      // Hold the unfinished tail (its trailing space included: the next
      // chunk may start a new word): only text up to the last sentence end goes.
      const cut = lastSentenceEnd(text)
      if (cut <= 0) return
      thoughtBuf = text.slice(cut).trimStart()
      text = text.slice(0, cut).trim()
    } else {
      text = text.trim()
      thoughtBuf = ""
    }
    for (const piece of splitNarration(text, THOUGHT_NOTE_MAX)) queueThought(piece)
  }

  // The model's own narration between tool calls, for runtimes that say so.
  const flushSegment = () => {
    const text = segmentBuf.replace(/\s+/g, " ").trim()
    segmentBuf = ""
    for (const piece of splitNarration(text, THOUGHT_NOTE_MAX)) queueThought(piece)
  }

  return {
    written,

    // The run is over: no trailing text post after the result. The answer
    // itself replaces whatever the preview showed.
    stop: () => {
      stopped = true
      if (textTimer) { clearTimeout(textTimer); textTimer = null }
    },

    // Timer-driven: keeps the run alive in the server's eyes even when the
    // model has been silent for minutes inside a single tool call. A note
    // that arrived inside the previous note's second (the tool call that
    // started the silence) goes out as a note here, not as liveness.
    onTick: () => { if (Date.now() - lastPost >= heartbeatEveryMs) post(!noteDue()) },

    onEvent: (event) => {
      const text = runtime.partialTextFrom ? runtime.partialTextFrom(event) : null
      if (text) {
        partialText += text
        if (runtime.interimTextToTrace) segmentBuf += text
      }

      const thought = runtime.partialThoughtFrom ? runtime.partialThoughtFrom(event) : null
      if (thought) thoughtBuf += thought

      // A runtime that has not taught us how to spot a write simply reports
      // no documents — the run is unaffected.
      const wrote = runtime.writtenPathFrom ? runtime.writtenPathFrom(event) : null
      if (wrote) written.add(wrote)

      const note = runtime.describeEvent(event)
      if (note) {
        // A real action: land any buffered reasoning first so the log reads
        // "why, then what it did" — Claude's thought process then its tool
        // step — rather than dropping the reasoning on the floor.
        if (thoughtBuf.trim()) flushThought()
        if (segmentBuf.trim()) {
          // Text that a tool call followed was narration, not the answer. It
          // lives in the trace, and the paragraph break keeps the preview of
          // what remains from running the next beat into the last one.
          flushSegment()
          if (partialText && !/\n\s*$/.test(partialText)) partialText += "\n\n"
        }
        if (onProgress && lastNote !== null && lastNote !== postedNote) post(false)
        lastNote = note
        lastNoteIsThought = false
      } else if (/\n\s*\n/.test(thoughtBuf)) {
        flushThought()
      } else if (thoughtBuf.length >= THOUGHT_FLUSH_AT) {
        flushThought({ all: false })
      }
      if (!onProgress) return

      if (noteDue()) {
        post(false)
      } else {
        // Fresh answer text under an unchanged note (or a note still waiting
        // out its second). Posted as a repeat so the ticker doesn't grow a
        // duplicate line, on the text's own PARTIAL_EVERY_MS cadence — see
        // there for why it is not the note's.
        flushText()
      }
    }
  }
}

// A tool_call whether the projector flattened it or nested it. Salvage used
// to count only the top-level `type`, so a run whose calls sat one object
// down looked like it had done nothing — and was reported as a failure.
function isToolCallEvent(event) {
  if (!event || typeof event !== "object") return false
  if (event.type === "tool_call" || event.sessionUpdate === "tool_call") return true
  const update = event.params?.update
  if (update?.sessionUpdate === "tool_call" || update?.type === "tool_call") return true
  const nested = event.data || event.payload || event.update
  return !!(nested && typeof nested === "object" &&
    (nested.type === "tool_call" || nested.sessionUpdate === "tool_call" || nested.toolCall))
}

// A turn that DID the work and never said so.
//
// The case is real and it has now cost a user twice: a Grok run edited a file,
// pushed a branch and opened a pull request, and the web app showed "Error"
// because the adapter never saw a closing message. The work existed on GitHub;
// the session recorded a failure. That is the worst of both — the person
// believes nothing happened, and the turn's documents are thrown away on the
// way out.
//
// So a run that FINISHED (its own `end` event, no in-band error) and visibly
// DID something is salvaged rather than failed. What comes back is not an
// invented answer: it says plainly that the closing message did not arrive, and
// then states only what the run's own events prove. A missing answer stays
// visible — which is what surfaced the parsing bug in the first place — while
// the turn, the spend and the files survive it.
//
// null when there is nothing to salvage: no `end`, an error, or a run with no
// tool call to its name, which is a run that genuinely did nothing.
export function salvagedAnswer(runtime, result, output, written) {
  if (output?.isError || !output?.sawResult) return null

  const events = result?.events || []
  const tools = events.filter((event) => isToolCallEvent(event)).length
  const paths = [...(written || [])].filter(Boolean)
  if (tools === 0 && paths.length === 0) return null

  const lines = [
    `${runtime.name} finished its turn without a closing message, so there is no answer to show — ` +
    "but the run did do work, and it is listed below rather than lost."
  ]

  if (tools > 0) lines.push("", `Tool calls: ${tools}.`)
  if (paths.length > 0) {
    lines.push("", "Files it wrote:", ...paths.slice(0, 20).map((path) => `- ${path}`))
    if (paths.length > 20) lines.push(`- …and ${paths.length - 20} more`)
  }
  if (output.stopReason) lines.push("", `It stopped with "${output.stopReason}".`)
  for (const warning of (output.warnings || []).slice(0, 2)) lines.push("", warning)

  lines.push(
    "",
    "Check the run's own output (a diff, a branch, a pull request) before asking for it again — " +
    "repeating the request would repeat the work, not recover the answer."
  )
  return lines.join("\n")
}

// A run that spent a whole turn and produced no answer. This used to be the
// bare sentence, and the bare sentence is unactionable: the person sees
// "finished without producing an answer" and nobody — them, us, or the next
// reader of the log — can tell a model that stopped at its turn limit from a
// refusal from an adapter that no longer recognises the build's event shape.
// Those need different fixes, and the run already knows which it was.
//
// So the message carries the run's own evidence: why it stopped, and a tally of
// the event types it did emit. A tally of `thought` and `tool_call` with no
// `text` in it is an adapter that read the stream and missed the answer; a
// tally with `end` and a stop reason is the model's own decision; an empty
// tally is a CLI that wrote nothing we could parse.
export function noAnswerError(runtime, result, output) {
  const tally = new Map()
  for (const event of result?.events || []) {
    const type = String(event?.type || event?.sessionUpdate || "untyped")
    tally.set(type, (tally.get(type) || 0) + 1)
  }

  const parts = [`${runtime.name} finished without producing an answer.`]
  if (output?.stopReason) parts.push(`It stopped with "${output.stopReason}".`)

  if (tally.size === 0) {
    parts.push("It emitted no events this adapter could read.")
  } else {
    const seen = [...tally.entries()].map(([type, n]) => (n > 1 ? `${type}×${n}` : type)).join(", ")
    parts.push(`The run reported: ${seen}.`)
  }

  // The adapter's own warnings say the most useful thing of all when they are
  // there — a turn limit reached, a compaction that failed.
  for (const warning of (output?.warnings || []).slice(0, 2)) parts.push(warning)

  return new Error(parts.join(" "))
}

export async function runCompletion(job, { onProgress } = {}) {
  const runtime = getRuntime(job.runtime || DEFAULT_RUNTIME)
  if (!runtime) {
    throw new Error(`This companion can't drive "${job.runtime}". Update cma-agent.`)
  }

  // "Present" is the adapter's question, not this file's: a binary for the
  // CLIs, a server that answers for Ollama — which may not even be on this
  // host.
  if (!isInstalled(runtime)) {
    throw new Error(`${runtime.name} isn't installed on this machine, or isn't on PATH.`)
  }

  if (isHttpRuntime(runtime)) return runHttpCompletion(runtime, job, { onProgress })

  // Whatever an adapter wrote for this one turn (prepare) is removed when the
  // turn ends, however it ends.
  try {
    return await runCliCompletion(runtime, job, { onProgress })
  } finally {
    try { runtime.cleanup?.(job) } catch { /* best effort */ }
  }
}

async function runCliCompletion(runtime, job, { onProgress } = {}) {
  const { bin } = runtime.resolveBin()

  const conversation = renderConversation(job.messages || [])
  // Runtimes with no system-prompt flag fold it into the prompt instead. The
  // ones that have a flag return the conversation untouched.
  const prompt = runtime.renderPrompt ? runtime.renderPrompt(job, conversation) : conversation

  const configDir = configDirFor(runtime, job.profileSlug)
  // Where an adapter may put files of its own, handed as a thunk so the
  // directory is only created for runtimes that actually ask. For Cursor and
  // Codex it is the managed config directory itself; for Gemini and CodeWhale
  // it is our profile directory even on the ambient login, because their MCP
  // wiring is a file an environment variable points at rather than anything
  // the vendor CLI finds on its own. A thunk from HERE rather than an import
  // THERE, deliberately: config.js resolves its home once at import time, and
  // an adapter importing it would drag that resolution into the runtime
  // registry's static import chain — the exact trap accounts.test.js
  // documents staging its home around.
  const filesDir = () => configDir || ensureProfileDir(runtime, job.profileSlug)

  // Adapters that need files on disk write them here, before anything is
  // spawned. Called for the ambient login too — which used to be skipped, and
  // that was right while the only prepared files lived inside a managed
  // config directory (Cursor's permissions, Codex's config.toml; neither has
  // an ambient mode). Gemini's and CodeWhale's MCP files changed that.
  if (runtime.prepare) runtime.prepare(job, { configDir, filesDir })

  const env = spawnEnvFor(runtime, job.profileSlug, job, { filesDir })
  const args = runtime.streamingArgs(job, runtime.promptOnStdin ? undefined : prompt)
  const stdin = runtime.promptOnStdin ? prompt : undefined

  // ── Streaming. This is the path that makes a long run survivable: events
  // arrive continuously, so we can distinguish "still working" from "stopped
  // responding" instead of guessing a duration.
  const control = {}
  const heartbeatEveryMs = job.browser ? BROWSER_EXTENSION_HEARTBEAT_EVERY_MS : HEARTBEAT_EVERY_MS
  const tracker = progressTracker(runtime, onProgress, control, { heartbeatEveryMs })
  const written = tracker.written
  // When this run began, for document discovery: a .docx a script makes has
  // no Write tool call to track, but it does have an mtime inside the run.
  const startedAt = Date.now()

  const result = await runStreaming(bin, args, {
    env,
    cwd: job.workdir,
    input: stdin,
    control,
    heartbeatEveryMs,
    onTick: tracker.onTick,
    onEvent: tracker.onEvent
  })
  tracker.stop()

  if (result.spawnError && result.spawnError.code === "ENOENT") {
    throw new Error(`${runtime.name} isn't installed on this machine, or isn't on PATH.`)
  }

  // Nothing parseable and a non-zero exit → almost certainly a build that
  // doesn't take these flags. Degrade rather than fail.
  if (result.events.length === 0 && result.code !== 0 && looksUnsupported(result.stderr)) {
    const rejected = rejectedCapabilityFlag(result.stderr)
    if (rejected) {
      // Say it plainly in the companion's log: the run continues, but without
      // the tools, so "it edited files and then couldn't push" has a stated
      // cause instead of looking like the feature is broken again.
      process.stderr.write(
        `! This ${runtime.name} build rejected ${rejected}. Retrying without the tool allowance — ` +
        `this turn can answer but may not be able to ship its work. Upgrade ${runtime.name} to restore it.\n`
      )
      return runDegraded(runtime, bin, job, { args, env, stdin, prompt })
    }
    if (runtime.supportsBuffered) return runBuffered(runtime, bin, job, { env, stdin, prompt })
  }

  // Deliberate stop, not a failure of the machine. The server has already
  // marked the job cancelled — reporting is a courtesy for its logs, and an
  // older server just acks a result for a finished job and moves on.
  if (result.killed) throw new Error("The run was cancelled from the web app.")

  if (result.idleOut) {
    throw new Error(
      `${runtime.name} produced no output for ${Math.round(IDLE_TIMEOUT_MS / 1000)}s and was stopped. ` +
      "The machine may have slept, or the run is genuinely stuck."
    )
  }
  if (result.overran) throw new Error(`${runtime.name} ran past the safety ceiling and was stopped.`)

  // An adapter may answer a failed run with a different job to run instead
  // — Claude Code's --resume of a transcript this machine no longer holds is
  // retried as an ordinary full-history turn. The adapter decides (and hands
  // back a job that cannot ask again), this file only re-runs it: the whole
  // pipeline, prompt rendering included, since the prompt is what changed.
  // Below the cancel/idle/ceiling checks on purpose: a run the web app
  // stopped is not one to run again.
  if (result.code !== 0 && typeof runtime.fallbackJob === "function") {
    const retry = runtime.fallbackJob(job, result)
    if (retry) {
      process.stderr.write(`! ${runtime.name} could not continue the previous session on this machine — ` +
                           "running this turn with the full conversation instead.\n")
      return runCompletion(retry, { onProgress })
    }
  }

  const output = runtime.collapseEvents(result.events)

  if (result.code !== 0 && !output.sawResult) {
    throw runtime.classifyFailure(
      (result.stderr || "").trim().slice(0, 500) || `${runtime.name} exited with an error.`,
      failureContext(job, output)
    )
  }

  // A zero exit does not mean success: every one of these CLIs surfaces API
  // errors, refusals and rate limits in-band. Without this check the error
  // text would be stored and rendered as the assistant's answer, which is both
  // wrong and confusing to debug.
  if (output.isError) {
    throw runtime.classifyFailure(
      output.content || output.errorStatus || `${runtime.name} reported an error.`,
      failureContext(job, output)
    )
  }

  // Collected before the check below, not after it: a run that finished without
  // a closing message may still have produced the deliverable, and throwing
  // first is what used to discard it.
  const files = safeCollect(job, written, startedAt)

  if (!output.content) {
    const salvaged = salvagedAnswer(runtime, result, output, written)
    if (!salvaged) throw noAnswerError(runtime, result, output)

    process.stderr.write(`! ${runtime.name} produced no closing message; reporting what the run did instead.\n`)
    return { ...output, content: salvaged, files }
  }

  // Last, and never fatal. The answer is already written and the run
  // succeeded; a file that cannot be read back is a missing card in the web
  // app, not a failed turn.
  return { ...output, files }
}

// The HTTP path, end to end.
//
// Shorter than the CLI path by everything the CLI path exists to survive:
// there is no argv to have rejected, so no degraded retry; no buffered
// fallback, because an endpoint that streams has always streamed; and no
// documents to collect, because a runtime reached this way has no filesystem
// (see `filesystem: false` on the adapter). What is left is the part that
// matters — stream it, watch for silence, and read the outcome out of the
// runtime's own events rather than out of a status code.
async function runHttpCompletion(runtime, job, { onProgress } = {}) {
  const control = {}
  const tracker = progressTracker(runtime, onProgress, control)
  const request = runtime.buildRequest(job)

  // Where we actually knocked. Threaded into every failure below so a message
  // that names an address names THIS run's address, rather than whatever the
  // environment would resolve to by the time the error is built.
  const at = { url: request.url }

  const result = await runStreamingHttp(request, {
    control,
    onTick: tracker.onTick,
    onEvent: tracker.onEvent
  })
  tracker.stop()

  if (result.killed) throw new Error("The run was cancelled from the web app.")

  if (result.idleOut) {
    throw new Error(
      `${runtime.name} produced no output for ${Math.round(IDLE_TIMEOUT_MS / 1000)}s and was stopped. ` +
      "The machine may have slept, or the model is genuinely stuck."
    )
  }
  if (result.overran) throw new Error(`${runtime.name} ran past the safety ceiling and was stopped.`)

  // Nothing arrived at all. That is the connection, not the model — and the
  // adapter's classifier is what turns it into an instruction.
  if (result.spawnError) {
    throw runtime.classifyFailure(String(result.spawnError.message || result.spawnError).slice(0, 500), at)
  }

  const output = runtime.collapseEvents(result.events)

  // An in-band error (a model that isn't pulled, a machine out of memory)
  // arrives as an event with a 200 around it, so this check is not a fallback
  // for the status code — it is the primary one.
  if (output.isError) {
    throw runtime.classifyFailure(output.errorStatus || output.content || `${runtime.name} reported an error.`, at)
  }

  if (result.code !== 0 && !output.sawResult) {
    throw runtime.classifyFailure(
      (result.stderr || "").trim().slice(0, 500) || `${runtime.name} stopped without finishing.`, at
    )
  }

  if (!output.content) throw noAnswerError(runtime, result, output)

  // Some of what an adapter reports is only knowable after the answer —
  // Ollama reads the window the model actually ran with off /api/ps once the
  // run is over. Optional, and never the reason a finished run fails.
  const settled = typeof runtime.afterRun === "function"
    ? await Promise.resolve().then(() => runtime.afterRun(output, job)).catch(() => output)
    : output

  // No files, always. Said explicitly rather than left to a falsy default, so
  // the shape a caller receives is the same one the CLI path returns.
  return { ...settled, files: [] }
}

function safeCollect(job, written, startedAt) {
  // No early-out on an empty `written` any more: a run whose only deliverable
  // was made by a script (a .docx out of python-docx, say) reports no Write
  // calls at all, and discovery-by-mtime is how that file gets home.
  if (!job.workdir) return []

  try {
    // A scratch workspace on a machine we run sends every text file it
    // wrote — code included — because the platform is the only place those
    // files exist for the user. A checkout, and any laptop, sends documents
    // as before: code there lives in git.
    const allText = isHosted() && isScratchWorkspace(job.workdir)
    return collectDocuments(job.workdir, written, { since: startedAt, allText })
  } catch (error) {
    process.stderr.write(`! Couldn't collect this run's documents: ${error.message}\n`)
    return []
  }
}

// Same transport, fewer flags. Used when a build rejects a capability flag we
// added: the turn runs with less rather than not at all.
async function runDegraded(runtime, bin, job, { args, env, stdin }) {
  const result = await runStreaming(bin, withoutCapabilityFlags(args), {
    env, cwd: job.workdir, input: stdin
  })

  const output = runtime.collapseEvents(result.events)
  if (result.code !== 0 && !output.sawResult) {
    throw runtime.classifyFailure((result.stderr || "").trim().slice(0, 500), failureContext(job))
  }
  if (output.isError) throw runtime.classifyFailure(output.content || output.errorStatus, failureContext(job, output))
  if (!output.content) throw noAnswerError(runtime, result, output)
  return output
}

// The original buffered invocation, kept for a Claude Code that predates
// stream-json. It still cannot tell a long run from a dead one — that
// limitation is inherent to buffering, which is exactly why it is the fallback
// and not the default, and why only the runtime that needs it declares it.
async function runBuffered(runtime, bin, job, { env, stdin, prompt }) {
  const args = runtime.bufferedArgs(job, runtime.promptOnStdin ? undefined : prompt)
  const result = await run(bin, args, {
    env, input: stdin, cwd: job.workdir, timeoutMs: MAX_RUN_MS
  })

  if (result.spawnError && result.spawnError.code === "ENOENT") {
    throw new Error(`${runtime.name} isn't installed on this machine, or isn't on PATH.`)
  }
  if (result.timedOut) {
    throw new Error(`${runtime.name} didn't finish in time. The machine may have slept mid-run.`)
  }
  if (result.code !== 0) {
    throw runtime.classifyFailure((result.stderr || result.stdout).trim().slice(0, 500), failureContext(job))
  }

  const output = runtime.parseBuffered(result.stdout)
  if (output.isError) {
    throw runtime.classifyFailure(
      output.content || output.errorStatus || `${runtime.name} reported an error.`,
      failureContext(job, output)
    )
  }
  return output
}
