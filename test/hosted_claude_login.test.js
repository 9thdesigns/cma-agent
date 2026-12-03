// A cloud machine's Claude sign-in: the CLI's own `claude auth login`, and
// the legacy setup-token logins that keep working until they sign in again.
//
// What is pinned here:
//   * a new sign-in runs `claude auth login` through the relay, and success
//     is read from `claude auth status --json`, never from the output;
//   * nothing is captured, and hosted-auth.json is never written;
//   * a legacy token is still injected while the CLI has no login of its
//     own, and stops being injected (left in place, inert) once it does;
//   * the pre-spawn auth check is right in both modes;
//   * nothing is ever deleted or signed out, even by a failed sign-in;
//   * each login maps to its own CLI config directory.
//
// The CLI is a small shell script standing in for `claude`, and the server
// is a local HTTP listener; no real sign-in or network call happens.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cma-claude-login-"))
const HOME = path.join(ROOT, "cma")
const AMBIENT = path.join(ROOT, "ambient-claude")
fs.mkdirSync(HOME, { recursive: true })
process.env.CMA_AGENT_HOME = HOME
process.env.CMA_HOSTED = "1"
process.env.CMA_HOSTED_RUNTIME = "claude_code"
process.env.CLAUDE_CONFIG_DIR = AMBIENT
process.env.CMA_DEVICE_TOKEN = "device-token-for-tests"
process.env.CMA_HOSTED_STATUS_POLL_MS = "500"
delete process.env.CLAUDE_CODE_OAUTH_TOKEN

// The stand-in CLI. `auth login` prints a link, reads the pasted code and,
// for the right one, writes its own credential file in its config directory;
// `auth status --json` reports from that file (or from an env token, as the
// real CLI does). Anything else — a probe — fails fast.
const FAKE_LOG = path.join(ROOT, "fake.log")
const FAKE = path.join(ROOT, "claude")
fs.writeFileSync(FAKE, `#!/bin/sh
dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
if [ "$1" = auth ] && [ "$2" = login ]; then
  if [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo "login-saw-token" >> "${FAKE_LOG}"; fi
  echo "login-dir $dir" >> "${FAKE_LOG}"
  echo "Browser didn't open? Use the url below to sign in:"
  echo "https://claude.ai/oauth/authorize?code=true&state=fixture"
  printf "Paste code here if prompted > "
  read code
  if [ "$code" = good ]; then mkdir -p "$dir"; echo '{"fixture":true}' > "$dir/.credentials.json"; echo "Login successful."; exit 0; fi
  echo "Invalid code"; exit 1
fi
if [ "$1" = auth ] && [ "$2" = status ]; then
  if [ -s "$dir/.credentials.json" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'
  elif [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo '{"loggedIn":true,"authMethod":"oauth_token"}'
  else echo '{"loggedIn":false,"authMethod":"none"}'; fi
  exit 0
fi
echo "not a real CLI"; exit 1
`, { mode: 0o755 })
process.env.CMA_CLAUDE_BIN = FAKE

const hostedAuth = await import("../src/hosted_auth.js")
const { AUTH_PATH, hostedAuthEnv, hostedAuthMode, cliLoginPresent, loginConfigDir } = hostedAuth
const { LOGIN_PLANS, startLogin, submitLoginCode, loginInProgress, installForLogin } = await import("../src/hosted.js")
const { getRuntime } = await import("../src/runtimes/index.js")
const { envForProfile, spawnEnvFor } = await import("../src/engine.js")
const { claudeCode } = await import("../src/runtimes/claude-code.js")
const { checkAuthStatus, cliOwnLoginStatus, resetAuthStatusCache } = await import("../src/auth_status.js")

const LEGACY = "sk-ant-oat01-legacy-fixture"

function saveLegacyToken(slug, value = LEGACY) {
  let current = {}
  try { current = JSON.parse(fs.readFileSync(AUTH_PATH, "utf8")) } catch { /* none yet */ }
  current[`claude_code:${slug || "default"}`] = { env: "CLAUDE_CODE_OAUTH_TOKEN", value, saved_at: "2026-10-01T00:00:00Z" }
  fs.writeFileSync(AUTH_PATH, JSON.stringify(current), { mode: 0o600 })
}

function credentialsFile(slug) {
  return path.join(loginConfigDir(claudeCode, slug) || AMBIENT, ".credentials.json")
}

function writeCliLogin(slug) {
  fs.mkdirSync(path.dirname(credentialsFile(slug)), { recursive: true })
  fs.writeFileSync(credentialsFile(slug), '{"fixture":true}', { mode: 0o600 })
}

function reset() {
  fs.rmSync(AUTH_PATH, { force: true })
  fs.rmSync(AMBIENT, { recursive: true, force: true })
  fs.rmSync(path.join(HOME, "claude-profiles"), { recursive: true, force: true })
  fs.rmSync(FAKE_LOG, { force: true })
  resetAuthStatusCache()
}

// A server that records what the companion posts.
async function withServer(fn) {
  const events = []
  const waiters = []
  const server = http.createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => { body += chunk })
    request.on("end", () => {
      let parsed = {}
      try { parsed = JSON.parse(body || "{}") } catch { /* not JSON */ }
      events.push({ path: request.url, body: parsed })
      for (const waiter of waiters.splice(0)) waiter()
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end("{}")
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  process.env.CMA_SERVER_URL = `http://127.0.0.1:${server.address().port}`
  const waitFor = async (predicate, ms = 15000) => {
    const deadline = Date.now() + ms
    for (;;) {
      const found = events.find(predicate)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(events.map((e) => [e.path, e.body.event, e.body.status]))}`)
      await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 200) })
    }
  }
  try {
    return await fn({ events, waitFor })
  } finally {
    // Let the sign-in finish its bookkeeping before the listener goes.
    for (let i = 0; i < 100 && loginInProgress(); i += 1) await new Promise((r) => setTimeout(r, 100))
    await new Promise((resolve) => server.close(resolve))
    delete process.env.CMA_SERVER_URL
  }
}

const isLogin = (event) => event.path === "/api/agent/v1/hosted/login"

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

test("Claude's relay runs the CLI's own `auth login`, scrapes nothing and has no logout", () => {
  const plan = LOGIN_PLANS.claude_code
  assert.deepEqual(plan.args, ["auth", "login"])
  assert.equal(plan.pty, true)
  assert.equal(plan.pasteCode, true)
  assert.equal(plan.confirmWithStatus, true)
  assert.equal(plan.tokenPattern, undefined)
  assert.equal(plan.tokenEnv, undefined)
  assert.equal(plan.logoutArgs, undefined, "a failed sign-in never signs anyone out")
  // Nothing that writes or deletes the legacy file is left to call.
  assert.equal(hostedAuth.saveAuth, undefined)
  assert.equal(hostedAuth.forgetAuth, undefined)
})

// ---------------------------------------------------------------------------
// A new sign-in, end to end
// ---------------------------------------------------------------------------

test("a new sign-in relays the link, takes the code, and is confirmed by `auth status` — nothing captured", async () => {
  reset()
  await withServer(async ({ waitFor }) => {
    await startLogin({ runtime: "claude_code", profile: "default", session: "sess-new-login-1" })
    const url = await waitFor((e) => isLogin(e) && e.body.event === "url")
    assert.match(url.body.url, /^https:\/\/claude\.ai\/oauth\/authorize/)
    assert.equal(url.body.code_required, true)

    submitLoginCode({ session: "sess-new-login-1", code: "good" })
    const done = await waitFor((e) => isLogin(e) && e.body.event === "finished")
    assert.equal(done.body.status, "ready")
  })

  assert.ok(fs.existsSync(credentialsFile("")), "the CLI kept its own login in its config directory")
  assert.equal(fs.existsSync(AUTH_PATH), false, "nothing was written to hosted-auth.json")
  assert.equal(hostedAuthMode(claudeCode, ""), "cli_login")
  assert.deepEqual(hostedAuthEnv(claudeCode, ""), {})
})

test("a wrong code fails the sign-in and leaves a legacy login exactly as it was", async () => {
  reset()
  saveLegacyToken("")
  const before = fs.readFileSync(AUTH_PATH, "utf8")

  await withServer(async ({ waitFor }) => {
    await startLogin({ runtime: "claude_code", profile: "default", session: "sess-bad-code-1" })
    await waitFor((e) => isLogin(e) && e.body.event === "url")
    submitLoginCode({ session: "sess-bad-code-1", code: "wrong" })
    const done = await waitFor((e) => isLogin(e) && e.body.event === "finished")
    assert.equal(done.body.status, "failed")
  })

  assert.equal(fs.readFileSync(AUTH_PATH, "utf8"), before, "the legacy token was not deleted or changed")
  assert.deepEqual(hostedAuthEnv(claudeCode, ""), { CLAUDE_CODE_OAUTH_TOKEN: LEGACY }, "and still serves runs")
  const log = fs.readFileSync(FAKE_LOG, "utf8")
  assert.doesNotMatch(log, /login-saw-token/, "the legacy token is kept out of the sign-in's own environment")
})

test("a legacy login that signs in again switches to the CLI's login; the old entry stays, inert", async () => {
  reset()
  saveLegacyToken("")
  const before = fs.readFileSync(AUTH_PATH, "utf8")
  assert.equal(hostedAuthMode(claudeCode, ""), "legacy_token")

  await withServer(async ({ waitFor }) => {
    await startLogin({ runtime: "claude_code", profile: "default", session: "sess-resign-1" })
    await waitFor((e) => isLogin(e) && e.body.event === "url")
    submitLoginCode({ session: "sess-resign-1", code: "good" })
    const done = await waitFor((e) => isLogin(e) && e.body.event === "finished")
    assert.equal(done.body.status, "ready")
  })

  assert.equal(fs.readFileSync(AUTH_PATH, "utf8"), before, "the legacy entry is left in place for a later cleanup")
  assert.equal(hostedAuthMode(claudeCode, ""), "cli_login")
  assert.equal(envForProfile(claudeCode, "").CLAUDE_CODE_OAUTH_TOKEN, undefined, "the CLI's login wins")
})

test("a named login signs in to its own CLI config directory", async () => {
  reset()
  saveLegacyToken("")
  await withServer(async ({ waitFor }) => {
    await startLogin({ runtime: "claude_code", profile: "work", session: "sess-work-1" })
    await waitFor((e) => isLogin(e) && e.body.event === "url")
    submitLoginCode({ session: "sess-work-1", code: "good" })
    const done = await waitFor((e) => isLogin(e) && e.body.event === "finished")
    assert.equal(done.body.status, "ready")
  })

  const workDir = path.join(HOME, "claude-profiles", "work")
  assert.match(fs.readFileSync(FAKE_LOG, "utf8"), new RegExp(`login-dir ${workDir}`))
  assert.ok(fs.existsSync(path.join(workDir, ".credentials.json")))
  assert.equal(fs.existsSync(credentialsFile("")), false, "the ambient login was not touched")
  assert.equal(hostedAuthMode(claudeCode, "work"), "cli_login")
  assert.equal(hostedAuthMode(claudeCode, ""), "legacy_token", "the default login keeps its legacy token")
})

// ---------------------------------------------------------------------------
// The legacy token: injected until the CLI has its own login
// ---------------------------------------------------------------------------

test("a legacy token is injected while the CLI has no login, and not once it does", () => {
  reset()
  saveLegacyToken("")
  assert.deepEqual(hostedAuthEnv(claudeCode, ""), { CLAUDE_CODE_OAUTH_TOKEN: LEGACY })
  assert.equal(envForProfile(claudeCode, "").CLAUDE_CODE_OAUTH_TOKEN, LEGACY)
  assert.equal(cliLoginPresent(claudeCode, ""), false)

  writeCliLogin("")
  assert.equal(cliLoginPresent(claudeCode, ""), true)
  assert.deepEqual(hostedAuthEnv(claudeCode, ""), {})
  assert.equal(envForProfile(claudeCode, "").CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.ok(JSON.parse(fs.readFileSync(AUTH_PATH, "utf8"))["claude_code:default"], "the entry is still there")

  // An empty file is not a login.
  fs.writeFileSync(credentialsFile(""), "")
  assert.deepEqual(hostedAuthEnv(claudeCode, ""), { CLAUDE_CODE_OAUTH_TOKEN: LEGACY })
})

test("each login maps to its own config directory and its own legacy entry", () => {
  reset()
  saveLegacyToken("", "sk-ant-oat01-default-fixture")
  saveLegacyToken("work", "sk-ant-oat01-work-fixture")
  writeCliLogin("work")

  assert.equal(loginConfigDir(claudeCode, ""), null, "the ambient login uses the CLI's own default")
  assert.equal(loginConfigDir(claudeCode, "work"), path.join(HOME, "claude-profiles", "work"))
  assert.equal(envForProfile(claudeCode, "work").CLAUDE_CONFIG_DIR, path.join(HOME, "claude-profiles", "work"))

  assert.deepEqual(hostedAuthEnv(claudeCode, ""), { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-default-fixture" })
  assert.deepEqual(hostedAuthEnv(claudeCode, "work"), {})
  assert.equal(hostedAuthMode(claudeCode, ""), "legacy_token")
  assert.equal(hostedAuthMode(claudeCode, "work"), "cli_login")
  assert.equal(hostedAuthMode(claudeCode, "personal"), null)

  process.env.CMA_HOSTED = "0"
  try {
    assert.deepEqual(hostedAuthEnv(claudeCode, ""), {}, "a laptop never reads the legacy file")
    assert.equal(hostedAuthMode(claudeCode, ""), null)
  } finally {
    process.env.CMA_HOSTED = "1"
  }
})

// ---------------------------------------------------------------------------
// The pre-spawn auth check, in both modes
// ---------------------------------------------------------------------------

test("the auth preflight trusts a 'signed out' with the CLI's own login and not with a legacy token", async () => {
  reset()
  const saysSignedOut = async () => ({ stdout: '{"loggedIn":false}' })

  // Legacy: the token is in the spawn env, so a "no" cannot be trusted.
  saveLegacyToken("")
  const legacyEnv = spawnEnvFor(claudeCode, "")
  assert.equal(await checkAuthStatus(claudeCode, "", { bin: FAKE, env: legacyEnv, exec: saysSignedOut }), null)

  // CLI login: no token in the env, so a "no" stands.
  writeCliLogin("")
  const cliEnv = spawnEnvFor(claudeCode, "")
  assert.equal(cliEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(await checkAuthStatus(claudeCode, "", { bin: FAKE, env: cliEnv, exec: saysSignedOut }), false)

  // And against the stand-in CLI itself, both read signed in.
  resetAuthStatusCache()
  assert.equal(await checkAuthStatus(claudeCode, "", { bin: FAKE, env: cliEnv }), true)
  fs.rmSync(credentialsFile(""))
  resetAuthStatusCache()
  assert.equal(await checkAuthStatus(claudeCode, "", { bin: FAKE, env: spawnEnvFor(claudeCode, "") }), true)
})

test("asking about the CLI's own login strips every token variable first", async () => {
  reset()
  let seen
  const exec = async (_bin, _args, env, { strip }) => {
    seen = { env, strip }
    return { stdout: '{"loggedIn":false}' }
  }
  const status = await cliOwnLoginStatus(claudeCode, { bin: FAKE, env: { CLAUDE_CODE_OAUTH_TOKEN: LEGACY, CLAUDE_CONFIG_DIR: "/x" }, exec })
  assert.equal(status, false)
  assert.equal(seen.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(seen.env.CLAUDE_CONFIG_DIR, "/x")
  assert.ok(seen.strip.includes("CLAUDE_CODE_OAUTH_TOKEN"), "and the inherited environment loses them too")

  // Against the stand-in: a legacy token alone is not the CLI's own login.
  saveLegacyToken("")
  assert.equal(await cliOwnLoginStatus(claudeCode, { bin: FAKE, env: spawnEnvFor(claudeCode, "") }), false)
  writeCliLogin("")
  assert.equal(await cliOwnLoginStatus(claudeCode, { bin: FAKE, env: spawnEnvFor(claudeCode, "") }), true)
})

// ---------------------------------------------------------------------------
// Every runtime: the provider app's own sign-in, nothing captured
// ---------------------------------------------------------------------------

// The audit, pinned: runtime → the app's own login command. A plan that
// grows a capture (a token pattern, an env var to fill, anything written by
// the companion) fails here.
const OWN_LOGINS = {
  claude_code: { args: ["auth", "login"], cli: "claude" },
  codex: { args: ["login", "--device-auth"], cli: "codex" },
  cursor: { args: ["login"], cli: "cursor-agent" },
  grok: { args: ["login", "--device-auth"], cli: "grok" },
  antigravity: { args: [], cli: "agy" }
}

test("every cloud runtime signs in with its own app's login, and nothing is captured", () => {
  assert.deepEqual(Object.keys(LOGIN_PLANS).sort(), Object.keys(OWN_LOGINS).sort())
  for (const [id, expected] of Object.entries(OWN_LOGINS)) {
    const plan = LOGIN_PLANS[id]
    assert.deepEqual(plan.args, expected.args, `${id} runs its app's own sign-in`)
    assert.equal(getRuntime(id).cli, expected.cli, `${id} is the provider's official app`)
    for (const capture of ["tokenPattern", "tokenEnv", "saveTo", "capture"]) {
      assert.equal(plan[capture], undefined, `${id} captures nothing (${capture})`)
    }
  }
  // Nothing in the relay can write or delete a stored credential.
  const source = fs.readFileSync(new URL("../src/hosted.js", import.meta.url), "utf8")
  assert.doesNotMatch(source, /\bsaveAuth\b|\bforgetAuth\b(?!Status)|writeFileSync\(AUTH_PATH/)
  assert.doesNotMatch(source, /sk-ant-oat/)
})

// ---------------------------------------------------------------------------
// Install on pick
// ---------------------------------------------------------------------------

test("a missing app is installed before its sign-in, and the server is told first", async () => {
  reset()
  const bin = path.join(ROOT, "install-bin")
  fs.rmSync(bin, { recursive: true, force: true })
  fs.mkdirSync(bin)
  const runtime = { id: "claude_code", name: "Claude Code", isAvailable: () => fs.existsSync(path.join(bin, "claude")) }

  await withServer(async ({ events }) => {
    const ran = []
    await installForLogin(runtime, {
      session: "sess-install-1",
      plan: async () => ({ runtime: { command: "npm install -g @anthropic-ai/claude-code" } }),
      run: async (command) => { ran.push(command); fs.copyFileSync(FAKE, path.join(bin, "claude")); return { code: 0, output: "" } }
    })
    assert.deepEqual(ran, ["npm install -g @anthropic-ai/claude-code"])
    const installing = events.find((e) => isLogin(e) && e.body.event === "installing")
    assert.ok(installing, "the page can say Installing…")
    assert.equal(installing.body.session, "sess-install-1")
  })
})

test("an install that fails, or that no command came back for, fails the sign-in with the reason", async () => {
  const runtime = { id: "claude_code", name: "Claude Code", isAvailable: () => false }
  await withServer(async () => {
    await assert.rejects(
      installForLogin(runtime, { session: "s", plan: async () => null, run: async () => ({ code: 0 }) }),
      /no install command/
    )
    await assert.rejects(
      installForLogin(runtime, { session: "s", plan: async () => ({ runtime: { command: "x" } }), run: async () => ({ code: 1, output: "E404 not found" }) }),
      /Installing Claude Code failed: E404 not found/
    )
  })
})

test("a sign-in on a machine whose app is missing installs it, then runs the app's own login", async () => {
  reset()
  const bin = path.join(ROOT, "pick-bin")
  const home = path.join(ROOT, "pick-home")
  fs.rmSync(bin, { recursive: true, force: true })
  fs.mkdirSync(bin)
  fs.mkdirSync(home, { recursive: true })
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, BIN: process.env.CMA_CLAUDE_BIN }
  process.env.PATH = `${bin}:/usr/bin:/bin`
  process.env.HOME = home
  delete process.env.CMA_CLAUDE_BIN
  try {
    await withServer(async ({ events, waitFor }) => {
      const install = (runtime, options) => installForLogin(runtime, {
        ...options,
        plan: async () => ({ runtime: { command: "install claude" } }),
        run: async () => { fs.copyFileSync(FAKE, path.join(bin, "claude")); return { code: 0, output: "" } }
      })
      await startLogin({ runtime: "claude_code", profile: "default", session: "sess-pick-1" }, { install })
      await waitFor((e) => isLogin(e) && e.body.event === "url")
      const order = events.filter(isLogin).map((e) => e.body.event)
      assert.deepEqual(order.slice(0, 2), ["installing", "url"])
      submitLoginCode({ session: "sess-pick-1", code: "good" })
      const done = await waitFor((e) => isLogin(e) && e.body.event === "finished")
      assert.equal(done.body.status, "ready")
    })
  } finally {
    process.env.PATH = saved.PATH
    process.env.HOME = saved.HOME
    process.env.CMA_CLAUDE_BIN = saved.BIN
  }
})
