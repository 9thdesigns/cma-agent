// Runs one terminal program and waits for it, with a clock.
//
// The clock is in JS on purpose: macOS has no `timeout` command (the guide
// wrapped the compile in perl for that reason), and Windows has a different
// one. A MetaEditor that hangs under Wine is killed with everything it
// started, and the caller is told it ran out of time.

import { spawn } from "node:child_process"

const MAX_CAPTURE = 64_000

function killGroup(child) {
  if (!child.pid) return
  try {
    // The child leads its own process group (detached below), so one signal
    // reaches Wine, wineserver's children and xvfb-run alike.
    if (process.platform === "win32") child.kill("SIGKILL")
    else process.kill(-child.pid, "SIGKILL")
  } catch {
    try { child.kill("SIGKILL") } catch { /* already gone */ }
  }
}

export function runProgram(command, args, { cwd, env, timeoutMs, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let output = ""
    let timedOut = false
    let child
    try {
      child = spawnImpl(command, args, {
        cwd, env, windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      })
    } catch (error) {
      return resolve({ code: null, output: "", timedOut: false, spawnError: error.message })
    }

    const keep = (chunk) => {
      if (output.length < MAX_CAPTURE) output += chunk.toString("utf8")
    }
    child.stdout?.on("data", keep)
    child.stderr?.on("data", keep)

    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true
          killGroup(child)
        }, timeoutMs)
      : null

    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ output, timedOut, ...result })
    }
    child.on("error", (error) => finish({ code: null, spawnError: error.message }))
    child.on("close", (code) => finish({ code, spawnError: null }))
  })
}
