// Installs and updates this machine's provider CLI, and the companion itself,
// when the Devices page asks.
//
// The page sends a KIND and a RUNTIME ID — never a command. Every command this
// module can run is written out below, as an argument array (no shell, except
// the one vendor installer that is a fixed `curl … | bash` string with nothing
// interpolated into it). A runtime or kind not in these tables is refused, so
// a server that is wrong — or not ours — cannot make this machine run anything
// else. The job itself is authenticated with this device's token like every
// other job, and the server audits who asked for it.
import { spawn as nodeSpawn } from "node:child_process"

import { getRuntime, isInstalled } from "./runtimes/index.js"
import { runtimeVersion } from "./engine.js"
import { VERSION } from "./version.js"

export const INSTALLER_KINDS = new Set(["runtime.install", "runtime.update", "runtime.select", "agent.update"])

const NPM_FLAGS = ["--no-fund", "--no-audit", "--loglevel=error"]
const npmGlobal = (pkg) => ["npm", ["install", "-g", ...NPM_FLAGS, `${pkg}@latest`]]

// One entry per runtime the page can install. `install` and `update` are lists
// of steps; each step is [file, args]. Taken from each vendor's own install
// documentation — the same commands a cloud machine is built with
// (CloudCompanions::Catalog on the server).
export const RECIPES = Object.freeze({
  claude_code: { install: [npmGlobal("@anthropic-ai/claude-code")], update: [npmGlobal("@anthropic-ai/claude-code")] },
  codex: { install: [npmGlobal("@openai/codex")], update: [npmGlobal("@openai/codex")] },
  gemini_cli: { install: [npmGlobal("@google/gemini-cli")], update: [npmGlobal("@google/gemini-cli")] },
  grok: { install: [npmGlobal("@xai-official/grok")], update: [npmGlobal("@xai-official/grok")] },
  cursor: {
    install: [["bash", ["-c", "curl -fsS https://cursor.com/install | bash"]]],
    // cursor-agent updates itself; the installer is the fallback when it
    // is missing.
    update: [["cursor-agent", ["update"]]],
    updateFallsBack: true
  }
})

// The companion's own update, by the channel it was installed with. The
// mirror's tarball rather than its git URL: npm installs it without git, which
// a Mac set up from the desktop app (no Xcode tools) does not have. A
// companion the desktop app installed has NPM_CONFIG_PREFIX pointing at its
// own folder, so this lands there too, with no sudo.
const AGENT_SOURCE = "https://github.com/9thdesigns/cma-agent/archive/HEAD.tar.gz"
const AGENT_STEPS = Object.freeze({
  brew: [["brew", ["update"]], ["brew", ["upgrade", "cma-agent"]]],
  npm: [["npm", ["install", "-g", ...NPM_FLAGS, AGENT_SOURCE]]]
})

// How long one step may run. A first install of a big CLI over a slow line
// takes minutes; anything past this is stuck, not slow.
const STEP_TIMEOUT_MS = 10 * 60 * 1000
// How often a long step says "still working" so the server's silence clock
// (three minutes) never mistakes it for a dead machine.
const BEAT_MS = 10 * 1000

// Run one step. Resolves with the last line it printed; rejects with a
// sentence a person can act on. `spawn` is injectable for the tests.
export function runStep([file, args], { onLine = () => {}, spawn = nodeSpawn, timeoutMs = STEP_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env })
    } catch (error) {
      reject(new Error(missingTool(file, error)))
      return
    }

    let last = ""
    let tail = []
    const take = (chunk) => {
      for (const raw of String(chunk).split(/\r?\n/)) {
        const line = raw.trim()
        if (!line) continue
        last = line
        tail = [...tail.slice(-11), line]
        onLine(line)
      }
    }
    child.stdout?.on("data", take)
    child.stderr?.on("data", take)

    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      reject(new Error(`${file} took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped. Try again.`))
    }, timeoutMs)

    child.on("error", (error) => {
      clearTimeout(timer)
      reject(new Error(missingTool(file, error)))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) return resolve(last)
      reject(new Error(failureSentence(file, tail)))
    })
  })
}

function missingTool(file, error) {
  if (error?.code !== "ENOENT") return `Couldn't start ${file}: ${error?.message || "unknown error"}`
  if (file === "npm") return "npm isn't installed on this computer. Install Node.js 20 or newer (nodejs.org), then try again."
  if (file === "brew") return "Homebrew isn't on this computer's PATH. Install it from brew.sh, then try again."
  if (file === "bash" || file === "curl") return `${file} isn't available on this computer.`
  return `${file} isn't installed on this computer.`
}

// The line from the tool's own output that says what went wrong, plus the fix
// for the one failure everybody meets: a global npm prefix they cannot write.
function failureSentence(file, tail) {
  const text = tail.join("\n")
  if (/EACCES|permission denied/i.test(text)) {
    return `${file} wasn't allowed to write its install folder. Fix npm's permissions ` +
      "(docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally), then try again."
  }
  // npm closes every failure with "A complete log of this run…" and spends
  // a line each on `code` and `errno`; the sentence before those is the one
  // that says what happened.
  const useful = tail.filter((line) => !/complete log of this run|^npm (?:error|ERR!) (?:code|errno)\b|^npm (?:error|ERR!)\s*$/i.test(line))
  const reason = [...useful].reverse().find((line) => /err|error|fail|not found|denied/i.test(line)) || useful.at(-1)
  return reason ? `${file} failed: ${reason}`.slice(0, 300) : `${file} failed.`
}

// Which channel the companion came from: Homebrew if brew knows it.
async function agentChannel(spawn) {
  try {
    await runStep(["brew", ["list", "--versions", "cma-agent"]], { spawn, timeoutMs: 30000 })
    return "brew"
  } catch (_error) {
    return "npm"
  }
}

// The version the freshly installed companion reports, asked of the binary on
// the PATH (this process is still the old build).
async function installedAgentVersion(spawn) {
  try {
    return (await runStep(["cma-agent", ["--version"]], { spawn, timeoutMs: 30000 })).trim()
  } catch (_error) {
    return null
  }
}

// One installer job, start to finish. Returns the `data` posted back as the
// result; throws with the reason. `progress(note)` is posted as the job's
// progress, so the Devices row shows each step as it happens.
export async function handleInstallerJob(job, { progress = () => {}, log = () => {}, spawn = nodeSpawn, versionOf = runtimeVersion } = {}) {
  const kind = job.kind
  if (!INSTALLER_KINDS.has(kind)) throw new Error(`This companion doesn't run "${kind}".`)

  // Liveness on a timer, whatever the tool is printing: a quiet npm is
  // still working.
  let note = "Starting…"
  const say = (text) => {
    note = String(text).slice(0, 180)
    progress(note)
  }
  const beat = setInterval(() => progress(note, { repeat: true }), BEAT_MS)

  try {
    if (kind === "agent.update") {
      const channel = await agentChannel(spawn)
      say(`Updating cma-agent with ${channel}…`)
      for (const step of AGENT_STEPS[channel]) {
        log(`  $ ${step[0]} ${step[1].join(" ")}`)
        await runStep(step, { spawn, onLine: (line) => say(line) })
      }
      const version = await installedAgentVersion(spawn)
      return { agent_version: version || VERSION, previous: VERSION, restart: !!version && version !== VERSION }
    }

    const runtimeId = String(job.params?.runtime || job.runtime || "")
    const recipe = RECIPES[runtimeId]
    const runtime = getRuntime(runtimeId)
    if (!recipe || !runtime) throw new Error(`This companion can't install "${runtimeId}" from the Devices page.`)

    const present = isInstalled(runtime)
    if (kind === "runtime.select") {
      say(`Checking ${runtime.name}…`)
      return { runtime: runtimeId, installed: present, version: present ? await versionOf(runtime) : null }
    }

    // Update on a machine without it is an install; install on one with it
    // brings it current — either way the person ends up on the newest build.
    const steps = present && kind === "runtime.update" ? recipe.update : recipe.install
    say(`${present ? "Updating" : "Installing"} ${runtime.name}…`)
    for (const step of steps) {
      log(`  $ ${step[0]} ${step[1].join(" ")}`)
      try {
        await runStep(step, { spawn, onLine: (line) => say(line) })
      } catch (error) {
        // cursor-agent's own updater missing or broken: its installer.
        if (steps === recipe.update && recipe.updateFallsBack) {
          say(`Reinstalling ${runtime.name}…`)
          for (const fallback of recipe.install) await runStep(fallback, { spawn, onLine: (line) => say(line) })
          break
        }
        throw error
      }
    }

    if (!isInstalled(runtime)) {
      throw new Error(`${runtime.name} installed, but this companion can't find it on the PATH. ` +
        "Open a new terminal and restart cma-agent (`cma-agent start`).")
    }
    const version = await versionOf(runtime)
    return { runtime: runtimeId, installed: true, version: version || null }
  } finally {
    clearInterval(beat)
  }
}

// Start the newly installed companion in this one's place, and resolve with
// its exit code. The parent stays as a thin wrapper so a terminal keeps its
// foreground process (Ctrl-C still stops it) and a service manager sees one
// process that keeps running. `cma-agent` from the PATH, not this file: after
// `brew upgrade` the old Cellar copy may be gone.
//
// A stop signal sent to the wrapper is passed on to the new build. Without
// that, `kill <pid>` (the desktop app's detached mode and its Uninstall
// stop the pid they started) ended the wrapper and left the updated
// companion running on its own, still taking work. The new build's stop is
// idempotent, so a Ctrl-C that reaches both through the terminal is harmless.
export const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"]

export function respawnSelf({ spawn = nodeSpawn, args = process.argv.slice(2), signals = process } = {}) {
  return new Promise((resolve) => {
    const child = spawn("cma-agent", args, { stdio: "inherit", env: process.env })
    const handlers = FORWARDED_SIGNALS.map((signal) => [signal, () => {
      try { child.kill(signal) } catch (_error) { /* already gone */ }
    }])
    for (const [signal, handler] of handlers) signals.on(signal, handler)
    let settled = false
    const done = (code) => {
      if (settled) return
      settled = true
      for (const [signal, handler] of handlers) signals.off(signal, handler)
      resolve(code)
    }
    child.on("error", () => done(1))
    child.on("close", (code) => done(code ?? 0))
  })
}
