// What a provider's app is started with on a cloud machine.
//
// Pinned here:
//   * the spawn environment is an allowlist: no API key, no companion or
//     server token, nothing else from the companion's own environment;
//   * each runtime still gets its own config-directory variable;
//   * the legacy sign-in token is there only while the profile has no login
//     of the CLI's own;
//   * the bot-tools token is in the tool server's environment and nowhere
//     else — not the CLI's environment, not argv;
//   * a turn with no working directory runs the CLI with none of its settings
//     files and only our tool servers; a code session's flags are unchanged;
//   * the sign-in check before a run gets the same allowlisted environment;
//   * a laptop keeps its owner's environment.
//
// The CLI is a shell script standing in for `claude`: it records the
// environment and arguments it was actually started with.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cma-spawn-env-"))
const HOME = path.join(ROOT, "cma")
const AMBIENT = path.join(ROOT, "ambient-claude")
fs.mkdirSync(HOME, { recursive: true })
fs.mkdirSync(AMBIENT, { recursive: true })

const SENTINEL = "SENTINEL-must-not-leak"
// Every one of these must stay out of a provider app's environment.
const FORBIDDEN = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "XAI_API_KEY", "GOOGLE_API_KEY",
  "GEMINI_API_KEY", "CURSOR_API_KEY", "CMA_DEVICE_TOKEN", "CMA_PAIRING_TOKEN", "CMA_API_TOKEN",
  "CMA_SERVER_URL", "CMA_TOOLS_TOKEN", "CMA_TOOLS_ENDPOINT", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY",
  "DATABASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "SOME_UNLISTED_VARIABLE"
]

const DUMP_ENV = path.join(ROOT, "child.env")
const DUMP_ARGS = path.join(ROOT, "child.args")
const FAKE = path.join(ROOT, "claude")
fs.writeFileSync(FAKE, `#!/bin/sh
env > "${DUMP_ENV}"
printf '%s\\n' "$@" > "${DUMP_ARGS}"
if [ "$1" = "auth" ]; then echo '{"loggedIn":true}'; exit 0; fi
cat > /dev/null
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"s1"}'
`, { mode: 0o755 })

process.env.CMA_AGENT_HOME = HOME
process.env.CMA_HOSTED = "1"
process.env.CMA_CLAUDE_BIN = FAKE
process.env.CLAUDE_CONFIG_DIR = AMBIENT
for (const name of FORBIDDEN) process.env[name] = `${SENTINEL}-${name}`

const { spawnEnvFor, runCompletion, withoutCapabilityFlags } = await import("../src/engine.js")
const { buildSpawnEnv, PASSTHROUGH_ENV } = await import("../src/spawn_env.js")
const { RUNTIMES } = await import("../src/runtimes/index.js")
const { claudeCode, baseArgs, isolatedTurn, ISOLATED_ENV } = await import("../src/runtimes/claude-code.js")
const { AUTH_PATH } = await import("../src/hosted_auth.js")
const { checkAuthStatus, resetAuthStatusCache } = await import("../src/auth_status.js")

const TOKEN = "cmatc_turn-scoped-test-token"
const LEGACY = "sk-ant-oat01-legacy-test-token"
const CLI_RUNTIMES = RUNTIMES.filter((runtime) => typeof runtime.streamingArgs === "function")

function assertNoSentinel(env, label) {
  for (const [name, value] of Object.entries(env)) {
    assert.ok(!String(value).includes(SENTINEL), `${label}: ${name} leaked`)
  }
}

function dumpedEnv() {
  return Object.fromEntries(fs.readFileSync(DUMP_ENV, "utf8").split("\n").filter(Boolean).map((line) => {
    const at = line.indexOf("=")
    return [line.slice(0, at), line.slice(at + 1)]
  }))
}

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// The allowlist
// ---------------------------------------------------------------------------

test("no secret from the companion's environment reaches any runtime's spawn", () => {
  assert.ok(CLI_RUNTIMES.length >= 5)
  for (const runtime of CLI_RUNTIMES) {
    for (const job of [undefined, { messages: [] }, { messages: [], workdir: ROOT }]) {
      const env = spawnEnvFor(runtime, "work", job, { filesDir: () => ROOT })
      assertNoSentinel(env, runtime.id)
      for (const name of FORBIDDEN) assert.equal(env[name], undefined, `${runtime.id}: ${name}`)
      assert.equal(env.PATH, process.env.PATH)
    }
  }
})

test("only listed names pass, with the locale family and proxy settings among them", () => {
  const source = {
    PATH: "/bin", HOME: "/data/home", USER: "u", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", LC_TIME: "en_GB",
    TERM: "xterm", TMPDIR: "/tmp", TZ: "UTC", SHELL: "/bin/sh",
    XDG_CONFIG_HOME: "/x/c", XDG_DATA_HOME: "/x/d", XDG_CACHE_HOME: "/x/k",
    HTTPS_PROXY: "http://p", HTTP_PROXY: "http://p", NO_PROXY: "localhost", https_proxy: "http://p",
    NODE_EXTRA_CA_CERTS: "/ca.pem", SSL_CERT_FILE: "/ca.pem",
    OPENAI_API_KEY: SENTINEL, LCX: SENTINEL, PATH_EXTRA: SENTINEL, CMA_HOSTED: "1"
  }
  const env = buildSpawnEnv(null, {}, { source, hosted: true })
  const { OPENAI_API_KEY, LCX, PATH_EXTRA, CMA_HOSTED, ...expected } = source
  assert.deepEqual(env, expected)
  for (const name of Object.keys(expected)) {
    assert.ok(PASSTHROUGH_ENV.includes(name) || name.startsWith("LC_"), name)
  }
})

test("each runtime gets its own config-directory variable, and not another runtime's", () => {
  const withDirs = CLI_RUNTIMES.filter((runtime) => runtime.configDirEnvVar)
  assert.deepEqual(
    withDirs.map((runtime) => runtime.configDirEnvVar).sort(),
    ["CLAUDE_CONFIG_DIR", "CODEWHALE_HOME", "CODEX_HOME", "CURSOR_CONFIG_DIR", "GROK_HOME"]
  )
  const source = Object.fromEntries(withDirs.map((runtime) => [runtime.configDirEnvVar, `/ambient/${runtime.id}`]))

  for (const runtime of withDirs) {
    // A named login: the profile's own directory.
    const named = spawnEnvFor(runtime, "work", undefined, { source, hosted: true })
    assert.equal(named[runtime.configDirEnvVar], path.join(HOME, runtime.profilesDirName, "work"))
    // Whatever the machine itself sets for this runtime passes; the others' do not.
    const inherited = buildSpawnEnv(runtime, {}, { source, hosted: true })
    assert.deepEqual(inherited, { [runtime.configDirEnvVar]: `/ambient/${runtime.id}` })
  }
})

test("a variable a runtime declares in passEnv passes for that runtime only", () => {
  const source = { VENDOR_REGION: "eu", PATH: "/bin" }
  assert.equal(buildSpawnEnv({ passEnv: ["VENDOR_REGION"] }, {}, { source, hosted: true }).VENDOR_REGION, "eu")
  assert.equal(buildSpawnEnv({}, {}, { source, hosted: true }).VENDOR_REGION, undefined)
})

test("a laptop keeps its owner's environment, minus the companion's own credentials", () => {
  const source = { PATH: "/bin", ANTHROPIC_API_KEY: "the-owner's-own", SSH_AUTH_SOCK: "/s", CMA_DEVICE_TOKEN: SENTINEL }
  assert.deepEqual(
    buildSpawnEnv(claudeCode, { CLAUDE_CONFIG_DIR: "/p" }, { source, hosted: false }),
    { PATH: "/bin", ANTHROPIC_API_KEY: "the-owner's-own", SSH_AUTH_SOCK: "/s", CLAUDE_CONFIG_DIR: "/p" }
  )
})

test("an undefined value from a runtime removes the variable rather than passing it", () => {
  const env = buildSpawnEnv(null, { XAI_API_KEY: undefined }, { source: { XAI_API_KEY: "k" }, hosted: false })
  assert.ok(!("XAI_API_KEY" in env))
})

// ---------------------------------------------------------------------------
// The legacy sign-in token
// ---------------------------------------------------------------------------

test("the legacy token is in the spawn only while the profile has no login of the CLI's own", () => {
  fs.writeFileSync(AUTH_PATH, JSON.stringify({
    "claude_code:default": { env: "CLAUDE_CODE_OAUTH_TOKEN", value: LEGACY, saved_at: "2026-01-01" }
  }), { mode: 0o600 })
  try {
    assert.equal(spawnEnvFor(claudeCode, "").CLAUDE_CODE_OAUTH_TOKEN, LEGACY)
    // Another login on the same machine never sees it.
    assert.equal(spawnEnvFor(claudeCode, "work").CLAUDE_CODE_OAUTH_TOKEN, undefined)

    fs.writeFileSync(path.join(AMBIENT, ".credentials.json"), "{\"stand-in\":true}")
    assert.equal(spawnEnvFor(claudeCode, "").CLAUDE_CODE_OAUTH_TOKEN, undefined, "the CLI's own login wins")
    assert.ok(fs.readFileSync(AUTH_PATH, "utf8").includes(LEGACY), "and the saved entry is left alone")
  } finally {
    fs.rmSync(path.join(AMBIENT, ".credentials.json"), { force: true })
    fs.rmSync(AUTH_PATH, { force: true })
  }
})

// ---------------------------------------------------------------------------
// The bot-tools token
// ---------------------------------------------------------------------------

test("the bot-tools token goes to the tool server's environment and nowhere else", () => {
  const job = { messages: [], cma_tools: { endpoint: "https://example.test/x", token: TOKEN }, web: { endpoint: "https://example.test/w", token: "web-token" } }
  const dir = path.join(ROOT, "files")
  fs.mkdirSync(dir, { recursive: true })

  claudeCode.prepare(job, { filesDir: () => dir })
  const env = spawnEnvFor(claudeCode, "", job, { filesDir: () => dir })
  const args = claudeCode.streamingArgs(job)

  assert.ok(!JSON.stringify(env).includes(TOKEN), "not in the CLI's environment")
  assert.equal(env.CMA_TOOLS_TOKEN, undefined)
  assert.ok(!args.join(" ").includes(TOKEN), "not on argv")
  // The other channels are unchanged.
  assert.equal(env.CMA_WEB_TOKEN, "web-token")

  const file = args[args.indexOf("--mcp-config") + 1]
  assert.equal(path.dirname(file), dir)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const { mcpServers } = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(mcpServers.cma_tools.env, { CMA_TOOLS_ENDPOINT: "https://example.test/x", CMA_TOOLS_TOKEN: TOKEN })
  assert.deepEqual(mcpServers.cma_tools.args.slice(-1), ["mcp-cma-tools"])
  assert.equal(mcpServers.cma_web.env, undefined)
  assert.ok(args.includes("--strict-mcp-config"))

  claudeCode.cleanup(job)
  assert.ok(!fs.existsSync(file), "and the file is gone when the turn ends")
  claudeCode.cleanup(job)
})

test("a job that was never prepared keeps the token off argv", () => {
  const job = { messages: [], cma_tools: { endpoint: "https://example.test/x", token: TOKEN } }
  assert.ok(!baseArgs(job).join(" ").includes(TOKEN))
})

test("a leftover tool configuration from a killed turn is swept by the next one", () => {
  const dir = path.join(ROOT, "sweep")
  fs.mkdirSync(dir, { recursive: true })
  const stale = path.join(dir, "cma-mcp-old.json")
  const other = path.join(dir, "settings.json")
  fs.writeFileSync(stale, "{}")
  fs.writeFileSync(other, "{}")
  const old = new Date(Date.now() - 7 * 60 * 60 * 1000)
  fs.utimesSync(stale, old, old)
  fs.utimesSync(other, old, old)

  const job = { cma_tools: { endpoint: "https://example.test/x", token: TOKEN } }
  claudeCode.prepare(job, { filesDir: () => dir })
  assert.ok(!fs.existsSync(stale))
  assert.ok(fs.existsSync(other), "nothing but our own files is touched")
  claudeCode.cleanup(job)
})

// ---------------------------------------------------------------------------
// Turns with and without a working directory
// ---------------------------------------------------------------------------

test("a turn with no working directory runs without the machine's settings or tool servers", () => {
  const job = { messages: [], model: "m" }
  assert.ok(isolatedTurn(job))
  const args = baseArgs(job)
  const at = args.indexOf("--setting-sources")
  assert.ok(at >= 0)
  assert.equal(args[at + 1], "")
  assert.equal(args.filter((arg) => arg === "--strict-mcp-config").length, 1)
  // Still last: nothing positional follows the variadic tool lists.
  assert.ok(args.indexOf("--disallowedTools") > at)

  const env = spawnEnvFor(claudeCode, "", job)
  assert.equal(env.DISABLE_AUTOUPDATER, "1")
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1")
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1")
})

test("--mcp-config is kept beside the isolation flags, and --strict-mcp-config is not doubled", () => {
  const web = baseArgs({ messages: [], web: { endpoint: "https://example.test/w", token: "t" } })
  assert.deepEqual(Object.keys(JSON.parse(web[web.indexOf("--mcp-config") + 1]).mcpServers), ["cma_web"])
  assert.equal(web.filter((arg) => arg === "--strict-mcp-config").length, 1)

  const tools = baseArgs({ messages: [], cma_tools: { endpoint: "https://example.test/x", token: TOKEN } })
  assert.ok(tools.includes("--mcp-config"))
  assert.equal(tools.filter((arg) => arg === "--strict-mcp-config").length, 1)
  assert.ok(tools.includes("--setting-sources"))
})

test("a code session's flags and environment are unchanged", () => {
  const job = { messages: [], model: "m", workdir: ROOT, web: { endpoint: "https://example.test/w", token: "t" } }
  assert.ok(!isolatedTurn(job))
  const args = baseArgs(job)
  assert.ok(!args.includes("--setting-sources"))
  assert.ok(!args.includes("--strict-mcp-config"))
  assert.ok(args.includes("--mcp-config"))
  assert.deepEqual(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2), ["--permission-mode", "acceptEdits"])

  const env = spawnEnvFor(claudeCode, "", job)
  for (const name of Object.keys(ISOLATED_ENV)) assert.equal(env[name], undefined, name)
})

test("a laptop's turn with no working directory is unchanged too", () => {
  process.env.CMA_HOSTED = "0"
  try {
    const job = { messages: [], model: "m" }
    assert.ok(!isolatedTurn(job))
    const args = baseArgs(job)
    assert.ok(!args.includes("--setting-sources"))
    assert.ok(!args.includes("--strict-mcp-config"))
    assert.equal(claudeCode.envFor(job).DISABLE_AUTOUPDATER, undefined)
  } finally {
    process.env.CMA_HOSTED = "1"
  }
})

test("a build that rejects --setting-sources runs degraded rather than failing", () => {
  const args = ["-p", "--strict-mcp-config", "--setting-sources", "", "--model", "m"]
  assert.deepEqual(withoutCapabilityFlags(args), ["-p", "--model", "m"])
})

// ---------------------------------------------------------------------------
// What the child process was actually started with
// ---------------------------------------------------------------------------

test("a real run starts the CLI with the allowlisted environment and the no-workdir flags", async () => {
  const job = {
    runtime: "claude_code", profileSlug: "", messages: [{ role: "user", content: "hi" }],
    cma_tools: { endpoint: "https://example.test/x", token: TOKEN }
  }
  const output = await runCompletion(job)
  assert.equal(output.content, "ok")

  const env = dumpedEnv()
  assertNoSentinel(env, "child")
  for (const name of FORBIDDEN) assert.equal(env[name], undefined, name)
  assert.ok(!JSON.stringify(env).includes(TOKEN))
  assert.equal(env.PATH, process.env.PATH)
  assert.equal(env.CLAUDE_CONFIG_DIR, AMBIENT)
  assert.equal(env.DISABLE_AUTOUPDATER, "1")
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1")
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1")
  assert.equal(env.CMA_HOSTED, undefined)
  assert.equal(env.CMA_AGENT_HOME, undefined)

  const args = fs.readFileSync(DUMP_ARGS, "utf8").split("\n")
  assert.ok(!args.join(" ").includes(TOKEN))
  assert.ok(args.includes("--setting-sources"))
  assert.ok(args.includes("--strict-mcp-config"))
  const file = args[args.indexOf("--mcp-config") + 1]
  assert.ok(path.basename(file).startsWith("cma-mcp-"))
  assert.ok(!fs.existsSync(file), "the tool configuration is removed once the run ends")
})

test("the sign-in check before a run gets the same allowlisted environment", async () => {
  resetAuthStatusCache()
  fs.rmSync(DUMP_ENV, { force: true })
  const loggedIn = await checkAuthStatus(claudeCode, "", { bin: FAKE, env: spawnEnvFor(claudeCode, "") })
  assert.equal(loggedIn, true)

  const env = dumpedEnv()
  assertNoSentinel(env, "auth status")
  for (const name of FORBIDDEN) assert.equal(env[name], undefined, name)
  assert.equal(env.CLAUDE_CONFIG_DIR, AMBIENT)
  assert.equal(env.PATH, process.env.PATH)
  resetAuthStatusCache()
})

test("the runner's sign-in check is built from spawnEnvFor, not the companion's environment", () => {
  const runner = fs.readFileSync(new URL("../src/runner.js", import.meta.url), "utf8")
  assert.match(runner, /checkAuthStatus\(runtime, slug, \{ bin, env: spawnEnvFor\(runtime, slug\) \}\)/)
  const authStatus = fs.readFileSync(new URL("../src/auth_status.js", import.meta.url), "utf8")
  assert.ok(!authStatus.includes("process.env"), "the check never reads the companion's environment")
  const engine = fs.readFileSync(new URL("../src/engine.js", import.meta.url), "utf8")
  assert.ok(!/env:\s*\{?\s*\.\.\.process\.env|env:\s*process\.env/.test(engine), "no spawn in the engine inherits process.env")
})
