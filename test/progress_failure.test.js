import assert from "node:assert/strict"
import test from "node:test"

import { logProgressFailure } from "../src/progress_failure.js"

test("logProgressFailure rate-limits to once per 30s per job", () => {
  const lines = []
  const log = (line) => lines.push(line)
  const error = Object.assign(new Error("nope"), { status: 503 })

  logProgressFailure("job-1", error, log)
  logProgressFailure("job-1", error, log)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /job=job-1/)
  assert.match(lines[0], /status=503/)
})
