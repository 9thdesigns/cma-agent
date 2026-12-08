import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"

import { handleInstallerJob, RECIPES, respawnSelf, runStep } from "../src/installer.js"

// A child process that prints `lines` and exits with `code`.
function fakeSpawn(calls, { code = 0, lines = [] } = {}) {
  return (file, args) => {
    calls.push([file, ...args])
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => {
      for (const line of lines) child.stdout.emit("data", `${line}\n`)
      child.emit("close", code)
    })
    return child
  }
}

test("only the five managed runtimes have recipes, each a fixed argument list", () => {
  assert.deepEqual(Object.keys(RECIPES).sort(), ["claude_code", "codex", "cursor", "gemini_cli", "grok"])
  for (const recipe of Object.values(RECIPES)) {
    for (const [file, args] of [...recipe.install, ...recipe.update]) {
      assert.equal(typeof file, "string")
      assert.ok(Array.isArray(args))
    }
  }
})

test("a runtime or kind outside the allowlist is refused without running anything", async () => {
  const calls = []
  await assert.rejects(handleInstallerJob({ kind: "runtime.install", params: { runtime: "ollama" } }, { spawn: fakeSpawn(calls) }),
    /can't install "ollama"/)
  await assert.rejects(handleInstallerJob({ kind: "shell.exec", params: { runtime: "codex" } }, { spawn: fakeSpawn(calls) }),
    /doesn't run "shell.exec"/)
  assert.deepEqual(calls, [])
})

test("a step that fails reports the tool's own reason, and EACCES gets the fix", async () => {
  await assert.rejects(runStep(["npm", ["install"]], { spawn: fakeSpawn([], { code: 1, lines: ["npm ERR! code EACCES"] }) }),
    /wasn't allowed to write/)
  await assert.rejects(runStep(["npm", ["install"]], { spawn: fakeSpawn([], { code: 1, lines: ["npm ERR! 404 Not Found"] }) }),
    /npm failed: npm ERR! 404 Not Found/)
})

test("each printed line is streamed as progress", async () => {
  const seen = []
  const last = await runStep(["npm", ["install"]], { spawn: fakeSpawn([], { lines: ["added 3 packages", "done"] }), onLine: (l) => seen.push(l) })
  assert.deepEqual(seen, ["added 3 packages", "done"])
  assert.equal(last, "done")
})

test("npm's closing boilerplate is skipped for the line that says what happened", async () => {
  const lines = ["npm error code SELF_SIGNED_CERT_IN_CHAIN", "npm error request to https://registry.npmjs.org failed, reason: self-signed certificate",
    "npm error A complete log of this run can be found in: /tmp/x.log"]
  await assert.rejects(runStep(["npm", ["install"]], { spawn: fakeSpawn([], { code: 1, lines }) }), /self-signed certificate$/)
})

test("a stop signal sent to the wrapper reaches the updated companion", async () => {
  const child = new EventEmitter()
  const sent = []
  child.kill = (signal) => { sent.push(signal); setImmediate(() => child.emit("close", 0)) }
  const signals = new EventEmitter()
  const exited = respawnSelf({ spawn: () => child, args: ["start"], signals })
  signals.emit("SIGTERM")
  assert.equal(await exited, 0)
  assert.deepEqual(sent, ["SIGTERM"])
  assert.equal(signals.listenerCount("SIGTERM"), 0, "the wrapper lets go of its handlers once the child is gone")
})
