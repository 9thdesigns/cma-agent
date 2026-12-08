// Keeping a paired computer awake while a MetaTrader plan runs on it.
//
// An EA only trades while its terminal is open and the computer is awake.
// So from the first plan deployed here to the last one stopped, this holds
// the gentlest "do not go to sleep for being idle" request the system
// offers. Each is tied to this process: if the companion goes, so does the
// request.
//
//   macOS    caffeinate -i -w <our pid>
//   Linux    systemd-inhibit --what=idle:sleep, around a tail that ends
//            with our pid
//   Windows  a PowerShell loop that resets the system idle timer
//            (SetThreadExecutionState ES_SYSTEM_REQUIRED) every 30 seconds
//
// What it never does: sudo, pmset, powercfg, or any setting that outlives
// this process. So it cannot keep a laptop awake with its lid closed (on a
// Mac that takes `sudo pmset disablesleep`, which only the owner may type),
// and the screens that offer "This computer" say so and prefer the cloud
// machine. A cloud machine does not use this at all: there the server's
// keep_awake flag stops the idle sleep (src/hosted.js).
//
// UNVERIFIED on all three systems. The only run so far was in a Linux
// container with no login manager, where systemd-inhibit exits at once and
// the "could not be held" path below was seen to work.

import { spawn } from "node:child_process"

const WHY = "A MetaTrader trading plan is running (Configure My AI)"
// After a request that could not be held (no such program, refused, killed
// by someone), how long before it is tried again.
export const RETRY_MS = 10 * 60_000

// ES_SYSTEM_REQUIRED alone: "the system is in use", which restarts the idle
// timer and leaves nothing set when the loop ends. The shortest sleep
// timeout Windows offers is a minute, so every 30 seconds is enough.
export function windowsScript(pid) {
  return [
    "$t = Add-Type -PassThru -Namespace Cma -Name Power -MemberDefinition",
    "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);';",
    `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)`,
    "{ [void]$t::SetThreadExecutionState([uint32]1); Start-Sleep -Seconds 30 }"
  ].join(" ")
}

// { command, args } for this system, or null where there is no way we use.
export function awakeCommand({ platform = process.platform, pid = process.pid } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return null
  switch (platform) {
    case "darwin":
      return { command: "caffeinate", args: ["-i", "-w", String(pid)] }
    case "linux":
      return {
        command: "systemd-inhibit",
        args: ["--what=idle:sleep", "--who=cma-agent", `--why=${WHY}`, "--mode=block", "tail", `--pid=${pid}`, "-f", "/dev/null"]
      }
    case "win32":
      return {
        command: "powershell.exe",
        // Encoded (UTF-16LE, base64) so no quote in the script depends on
        // how Windows splits a command line.
        args: [
          "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
          "-EncodedCommand", Buffer.from(windowsScript(pid), "utf16le").toString("base64")
        ]
      }
    default:
      return null
  }
}

// sync(true) while any plan is deployed, sync(false) when none is. Safe to
// call every minute: it starts the request once and stops it once.
export function createAwake({
  platform = process.platform, pid = process.pid, spawnImpl = spawn, log = () => {}, now = Date.now
} = {}) {
  let child = null
  let failedAt = null
  let problem = null

  const start = () => {
    const wanted = awakeCommand({ platform, pid })
    if (!wanted) {
      problem = `no keep-awake request is known for ${platform}`
      failedAt = now()
      return
    }
    let started
    try {
      started = spawnImpl(wanted.command, wanted.args, { stdio: "ignore", windowsHide: true })
    } catch (error) {
      started = null
      problem = error.message
    }
    if (!started) {
      failedAt = now()
      log(`! This computer could not be asked to stay awake (${problem}). Keep it awake yourself while plans run.`)
      return
    }
    child = started
    problem = null
    failedAt = null
    const gone = (why) => {
      if (child !== started) return
      // It ended while we still wanted it: said once, tried again later.
      child = null
      failedAt = now()
      problem = why
      log(`! The request to keep this computer awake ended (${why}). Keep it awake yourself while plans run.`)
    }
    started.once("error", (error) => gone(error.message))
    started.once("exit", (code) => gone(`${wanted.command} exited${code === null ? "" : ` with ${code}`}`))
    log("  · A MetaTrader plan is running — asking this computer not to sleep while idle. Closing a laptop's lid still sleeps it.")
  }

  const stop = () => {
    const running = child
    child = null
    failedAt = null
    problem = null
    if (!running) return false
    try { running.kill() } catch { /* already gone */ }
    return true
  }

  return {
    sync(wanted) {
      if (!wanted) {
        if (stop()) log("  · No MetaTrader plan is running — this computer may sleep again.")
        return
      }
      if (child) return
      if (failedAt !== null && now() - failedAt < RETRY_MS) return
      start()
    },
    // "held", "failed" (wanted and could not be held) or "off".
    status() {
      if (child) return "held"
      return failedAt === null ? "off" : "failed"
    },
    problem: () => problem,
    stop
  }
}
