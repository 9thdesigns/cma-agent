// Item 7/10 of the CLI health work: the pre-spawn auth check, the CLI's own
// error codes as subscription states, and one Codex job per login.
//
// Run with: node --test "agent/test/*.test.js"

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  AUTH_STATUS_TTL_MS, checkAuthStatus, forgetAuthStatus, parseAuthStatus, resetAuthStatusCache
} from "../src/auth_status.js"
import { classifyFailure, resetsAtFrom, stateFromError, statusFromError } from "../src/runtimes/shared.js"
import { claudeCode } from "../src/runtimes/claude-code.js"
import { codex } from "../src/runtimes/codex.js"
import { isProfileBusy, profileLockKey, withProfileLock } from "../src/profile_lock.js"
import { subscriptionFromError, WAITING_NOTE } from "../src/runner.js"

const runtime = { id: "claude_code", authStatusArgs: ["auth", "status", "--json"], authTokenEnv: ["CLAUDE_CODE_OAUTH_TOKEN"] }

function fakeExec(stdout) {
  const calls = []
  const exec = async (bin, args, env) => { calls.push({ bin, args, env }); return { stdout } }
  return { exec, calls }
}

// ── auth status ──────────────────────────────────────────────────────────────

test("parseAuthStatus reads only loggedIn", () => {
  assert.equal(parseAuthStatus('{"loggedIn":true,"email":"x@example.com"}'), true)
  assert.equal(parseAuthStatus('{"loggedIn":false}'), false)
  assert.equal(parseAuthStatus("error: unknown command 'auth'"), null)
  assert.equal(parseAuthStatus('{"loggedIn":"yes"}'), null)
  assert.equal(parseAuthStatus(""), null)
})

test("a signed-in answer is cached for 60s per profile", async () => {
  resetAuthStatusCache()
  const { exec, calls } = fakeExec('{"loggedIn":true}')
  let clock = 1_000_000
  const now = () => clock

  assert.equal(await checkAuthStatus(runtime, "work", { bin: "claude", exec, now }), true)
  assert.equal(await checkAuthStatus(runtime, "work", { bin: "claude", exec, now }), true)
  assert.equal(calls.length, 1, "second check within the TTL is served from the cache")
  assert.deepEqual(calls[0].args, ["auth", "status", "--json"])

  // Another profile is its own entry.
  await checkAuthStatus(runtime, "personal", { bin: "claude", exec, now })
  assert.equal(calls.length, 2)

  clock += AUTH_STATUS_TTL_MS + 1
  await checkAuthStatus(runtime, "work", { bin: "claude", exec, now })
  assert.equal(calls.length, 3, "an expired entry asks again")

  forgetAuthStatus(runtime, "work")
  await checkAuthStatus(runtime, "work", { bin: "claude", exec, now })
  assert.equal(calls.length, 4, "a forgotten entry asks again")
})

test("a signed-out answer is never cached, so a fresh sign-in is seen at once", async () => {
  resetAuthStatusCache()
  const out = fakeExec('{"loggedIn":false}')
  assert.equal(await checkAuthStatus(runtime, "", { bin: "claude", exec: out.exec }), false)
  const back = fakeExec('{"loggedIn":true}')
  assert.equal(await checkAuthStatus(runtime, "", { bin: "claude", exec: back.exec }), true)
})

test("unknown output, a failing check or an env token never reads as signed out", async () => {
  resetAuthStatusCache()
  assert.equal(await checkAuthStatus(runtime, "", { bin: "claude", exec: fakeExec("garbage").exec }), null)
  assert.equal(await checkAuthStatus(runtime, "", { bin: "claude", exec: async () => { throw new Error("boom") } }), null)
  const withToken = { bin: "claude", exec: fakeExec('{"loggedIn":false}').exec, env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } }
  assert.equal(await checkAuthStatus(runtime, "", withToken), null)
  // A runtime with no status command is not asked.
  assert.equal(await checkAuthStatus({ id: "codex" }, "", { bin: "codex", exec: fakeExec("{}").exec }), null)
})

test("Claude Code declares the read-only status command and nothing destructive", () => {
  assert.deepEqual(claudeCode.authStatusArgs, ["auth", "status", "--json"])
  assert.ok(!claudeCode.authStatusArgs.some((arg) => /logout|revoke|login/.test(arg)))
})

// ── error codes ──────────────────────────────────────────────────────────────

test("stream-json error codes and statuses map to subscription states", () => {
  assert.equal(stateFromError({ errorStatus: 401 }), "needs_login")
  assert.equal(stateFromError({ errorStatus: 402 }), "payment")
  assert.equal(stateFromError({ errorStatus: 429 }), "quota")
  assert.equal(stateFromError({ errorStatus: 529 }), "rate_limited")
  assert.equal(stateFromError({ errorCode: "authentication_failed" }), "needs_login")
  assert.equal(stateFromError({ errorCode: "billing_error" }), "payment")
  assert.equal(stateFromError({ errorCode: "rate_limit" }), "quota")
  assert.equal(stateFromError({ errorCode: "overloaded" }), "rate_limited")
  assert.equal(stateFromError({ detail: "API Error: 529 {\"type\":\"overloaded_error\"}" }), "rate_limited")
  assert.equal(stateFromError({ errorStatus: 500 }), null)
  assert.equal(stateFromError({ errorStatus: "something broke" }), null)
  // The code wins over a contradicting status.
  assert.equal(statusFromError({ errorCode: "billing_error", errorStatus: 429 }), 402)
})

test("classifyFailure tags the error with the state and a reset time", () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600
  const error = claudeCode.classifyFailure("API Error: 429 usage limit", {
    profileSlug: "work", errorStatus: 429,
    planUsage: { five_hour: { utilization: 1, resets_at: resetsAt }, seven_day: { utilization: 0.4, resets_at: resetsAt + 86400 } }
  })
  assert.equal(error.subscriptionState, "quota")
  assert.equal(error.resetsAt, resetsAt)
  assert.match(error.message, /out of included usage/)
  assert.match(error.message, /resets in about 2 h/)

  const login = claudeCode.classifyFailure("Invalid bearer token", { profileSlug: "work", errorCode: "authentication_failed" })
  assert.equal(login.subscriptionState, "needs_login")
  assert.match(login.message, /--profile work/)
})

test("the regex stays only as the fallback for errors with no code", () => {
  const error = classifyFailure("You have hit your usage limit", { name: "Claude", loginHint: null })
  assert.equal(error.subscriptionState, undefined)
  assert.match(error.message, /rate limited/)
})

test("resetsAtFrom prefers the window that is full", () => {
  assert.equal(resetsAtFrom({ five_hour: { utilization: 0.2, resets_at: 10 }, seven_day: { utilization: 1, resets_at: 99 } }), 99)
  assert.equal(resetsAtFrom({ five_hour: { utilization: 0.2, resets_at: 10 }, seven_day: { utilization: 0.5, resets_at: 99 } }), 10)
  assert.equal(resetsAtFrom(null), null)
})

test("collapseEvents keeps the assistant error code and the result status", () => {
  const output = claudeCode.collapseEvents([
    { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "API Error: 429" }] } },
    { type: "result", is_error: true, api_error_status: 429, result: "API Error: 429" }
  ])
  assert.equal(output.errorCode, "rate_limit")
  assert.equal(output.errorStatus, 429)
})

test("the runner prefers the structured state over the words", () => {
  const error = new Error("whatever the words say about a login")
  error.subscriptionState = "quota"
  error.resetsAt = 1234
  assert.deepEqual(subscriptionFromError(error, error.message),
    { state: "quota", detail: "whatever the words say about a login", resets_at: 1234 })
  assert.equal(subscriptionFromError(new Error("x"), "Your plan hit its rate limit").state, "rate_limited")
})

// ── one Codex job per login ──────────────────────────────────────────────────

test("Codex runs one job at a time per login", async () => {
  assert.equal(codex.oneJobPerProfile, true)
  const key = profileLockKey(codex, "work")
  const order = []
  let releaseFirst
  const first = withProfileLock(key, () => new Promise((resolve) => {
    order.push("first:start")
    releaseFirst = () => { order.push("first:end"); resolve("a") }
  }))
  let waited = false
  const second = withProfileLock(key, async () => { order.push("second:start"); return "b" }, {
    onWait: () => { waited = true }
  })
  // Another login is never held up.
  assert.equal(await withProfileLock(profileLockKey(codex, "personal"), async () => "c"), "c")

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(waited, true)
  assert.deepEqual(order, ["first:start"])
  releaseFirst()
  assert.deepEqual(await Promise.all([first, second]), ["a", "b"])
  assert.deepEqual(order, ["first:start", "first:end", "second:start"])
  assert.equal(isProfileBusy(key), false)
})

test("a waiting job gives up after its timeout, plainly, without running", async () => {
  const key = profileLockKey(codex, "slow")
  let releaseFirst
  const first = withProfileLock(key, () => new Promise((resolve) => { releaseFirst = resolve }))
  let ran = false
  await assert.rejects(
    withProfileLock(key, async () => { ran = true }, { timeoutMs: 20 }),
    /Another job was still using this login/
  )
  assert.equal(ran, false)
  // A third job still waits for the first, not for the one that gave up.
  let thirdRan = false
  const third = withProfileLock(key, async () => { thirdRan = true })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(thirdRan, false)
  releaseFirst()
  await Promise.all([first, third])
  assert.equal(thirdRan, true)
  assert.equal(isProfileBusy(key), false)
})

test("a waiting job stops when the server ends it", async () => {
  const key = profileLockKey(codex, "cancel")
  let releaseFirst
  const first = withProfileLock(key, () => new Promise((resolve) => { releaseFirst = resolve }))
  await assert.rejects(
    withProfileLock(key, async () => {}, { abort: Promise.resolve(new Error("Cancelled from the web app")) }),
    /Cancelled from the web app/
  )
  releaseFirst()
  await first
  // The slot the cancelled job held opens one tick after the job ahead ends.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(isProfileBusy(key), false)
  assert.match(WAITING_NOTE, /Waiting for the other job/)
})
