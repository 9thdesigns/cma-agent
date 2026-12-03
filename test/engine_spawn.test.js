import assert from "node:assert/strict"
import os from "node:os"
import test from "node:test"

import { probeVerdict, scrubProbeNoise, spawnCwd } from "../src/engine.js"

test("scrubProbeNoise drops shell-init getcwd bootstrap lines", () => {
  const noisy = [
    "shell-init: error retrieving current directory: getcwd: cannot access parent directories: Operation not permitted",
    "node:internal/bootstrap/switches/does_own_process_state:142",
    "    cachedCwd = rawMethods.cwd();",
    "Not logged in · Please run /login"
  ].join("\n")

  assert.equal(scrubProbeNoise(noisy), "Not logged in · Please run /login")
})

test("probeVerdict ignores getcwd noise when deciding signed-out vs unknown", () => {
  const verdict = probeVerdict({
    code: 1,
    stderr: "shell-init: error retrieving current directory: getcwd: cannot access parent directories: Operation not permitted\nNot logged in · Please run /login",
    stdout: ""
  })

  assert.equal(verdict.status, "logged_out")
  assert.equal(verdict.detail, undefined)
})

test("spawnCwd uses an explicit directory when one is passed", () => {
  const dir = os.tmpdir()
  assert.equal(spawnCwd(dir), dir)
})
