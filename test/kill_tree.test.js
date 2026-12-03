// Stopping a run stops what the run started.
//
// The companion used to SIGKILL the CLI and nothing under it. Whatever the
// CLI had running at that moment — a test suite, a build, a dev server — was
// handed to init and carried on: after Stop on a laptop, a process nobody is
// waiting for kept running until it ended by itself, and a server never
// does. These drive the real engine against a fake `claude` that starts a
// long-lived tool and then sits there, the way a CLI does mid-tool-call.
//
// Run with: node --test "agent/test/*.test.js"

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { descendantsOf, runCompletion } from "../src/engine.js"

// A `claude` that starts a tool (sleep), writes down its pid, announces the
// session and then waits for a tool that is not coming back any time soon.
function fakeClaude(dir, pidFile) {
  const bin = path.join(dir, "claude")
  const script = `#!${process.execPath}
const fs = require("node:fs")
const { spawn } = require("node:child_process")
process.stdin.resume()
process.stdin.on("end", () => {
  const tool = spawn("sleep", ["120"], { stdio: "ignore" })
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(tool.pid))
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s-1", model: "claude-haiku-4-5" }) + "\\n")
  setInterval(() => {}, 1000)
})
`
  fs.writeFileSync(bin, script, { mode: 0o755 })
  return bin
}

// Running, as opposed to gone or a zombie nobody has collected yet.
function alive(pid) {
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z")
  } catch {
    return false
  }
}

async function goneWithin(pid, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!alive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return !alive(pid)
}

test("the process tree is read from ps: children, their children, and nobody else's", () => {
  const ps = ["  100     1", "  200   100", "  201   100", "  300   200", "  400     1", "  401   400", "garbage"].join("\n")

  assert.deepEqual(descendantsOf(100, ps).sort(), [200, 201, 300])
  assert.deepEqual(descendantsOf(300, ps), [])
  assert.deepEqual(descendantsOf(100, ""), [], "no ps output means nothing is known, so nothing extra is killed")
})

test("cancelling a run kills the tool the CLI had running, not only the CLI", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cma-killtree-"))
  const pidFile = path.join(dir, "tool.pid")
  const previous = process.env.CMA_CLAUDE_BIN
  process.env.CMA_CLAUDE_BIN = fakeClaude(dir, pidFile)

  let toolPid = null
  try {
    await assert.rejects(
      runCompletion(
        { id: "job-stop", runtime: "claude_code", messages: [{ role: "user", content: "run the tests" }] },
        {
          // The server's ack says the job was cancelled: the runner calls
          // cancel(), exactly as it does when somebody presses Stop.
          onProgress: (_note, { cancel } = {}) => {
            if (fs.existsSync(pidFile)) cancel?.()
            return Promise.resolve({ ok: true })
          }
        }
      ),
      /cancelled/
    )

    toolPid = Number(fs.readFileSync(pidFile, "utf8"))
    assert.ok(toolPid > 0)
    assert.ok(await goneWithin(toolPid, 3000), "the tool outlived the run that started it")
  } finally {
    if (toolPid) { try { process.kill(toolPid, "SIGKILL") } catch { /* already gone, as it should be */ } }
    if (previous === undefined) delete process.env.CMA_CLAUDE_BIN
    else process.env.CMA_CLAUDE_BIN = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
