// Starting and stopping the terminal that trades.
//
// Unlike a compile or a backtest, this one is not waited for: it runs for
// days. It is started in its own process group, its id is written beside
// the copy (<root>/trade.pid), and stopping it is killing that group. Only
// a terminal this companion started is ever stopped: one the person opened
// themselves has no pid file and is left alone.
//
// UNVERIFIED on a real terminal (docs/mt4-spikes.md): whether killing the
// group takes every Wine process of the terminal with it has not been
// watched.

import { spawn } from "node:child_process"
import fs from "node:fs"

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function readPid(pidFile) {
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim())
    return Number.isInteger(pid) && pid > 1 ? pid : null
  } catch {
    return null
  }
}

export function terminalRunning(pidFile) {
  const pid = readPid(pidFile)
  return pid !== null && alive(pid)
}

// Returns true when a terminal we had started was running and was stopped.
export function stopTerminal(pidFile, { platform = process.platform, spawnImpl = spawn } = {}) {
  const pid = readPid(pidFile)
  fs.rmSync(pidFile, { force: true })
  if (pid === null || !alive(pid)) return false
  try {
    if (platform === "win32") spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    else process.kill(-pid, "SIGKILL")
  } catch {
    try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
  }
  return true
}

// Starts it and comes straight back with { pid } or { spawnError }.
export function startTerminal(command, args, { cwd, env, pidFile, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(command, args, { cwd, env, windowsHide: true, detached: true, stdio: "ignore" })
    } catch (error) {
      return resolve({ pid: null, spawnError: error.message })
    }
    child.once("error", (error) => resolve({ pid: null, spawnError: error.message }))
    child.once("spawn", () => {
      fs.writeFileSync(pidFile, `${child.pid}\n`)
      // The companion may exit and start again (an update) without taking
      // the terminal, and the plans on it, down with it.
      child.unref()
      resolve({ pid: child.pid, spawnError: null })
    })
  })
}
