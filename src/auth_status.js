// "Is this login signed in?", asked of the CLI itself before a run is spawned.
//
// A signed-out Claude Code used to cost a full start-up — hooks, MCP servers,
// a request to the API — before the run came back with a 401 nobody could act
// on mid-conversation. `claude auth status --json` answers the same question
// locally in well under a second, so the runner asks it first and reports
// "sign in again" at once.
//
// After Rakazo's checkClaudeCode (packages/adapters/src/providers/cli-model/
// claude-code/cli.ts; see THIRD_PARTY_NOTICES): only `loggedIn` is read, a
// positive answer is cached for a minute per login, and a check that times
// out, fails or prints something unexpected never blocks a run — the CLI then
// reports its own error the usual way.
//
// Read-only by construction: the only command ever run here is the status
// query. Nothing in this file signs anyone in or out, or touches a token.

import { execFile } from "node:child_process"

export const AUTH_STATUS_TTL_MS = 60_000
const AUTH_STATUS_TIMEOUT_MS = 10_000

// key → time of the last "signed in" answer. Only positive answers are kept:
// a login someone has just signed back in must not wait out a cached "no".
const signedIn = new Map()

function keyFor(runtime, slug) {
  return `${runtime.id}:${slug || ""}`
}

// true, false, or null for "could not tell".
export function parseAuthStatus(stdout) {
  try {
    const value = JSON.parse(String(stdout || "").trim())?.loggedIn
    return typeof value === "boolean" ? value : null
  } catch {
    return null
  }
}

// `env` is the child's whole environment (engine.js, spawnEnvFor): the same
// allowlisted one a run gets, so the check and the run see the same login and
// neither sees the companion's own variables. `strip` names variables removed
// from it, so a question about the CLI's OWN login is not answered by a token.
function execStatus(bin, args, env, { strip = [] } = {}) {
  const merged = { ...env }
  for (const name of strip) delete merged[name]
  return new Promise((resolve) => {
    execFile(bin, args, { env: merged, timeout: AUTH_STATUS_TIMEOUT_MS, windowsHide: true },
      (_error, stdout) => resolve({ stdout: String(stdout || "") }))
  })
}

// "Does the CLI hold a login of its OWN?" — true / false / null, uncached,
// with every token variable the runtime knows (authTokenEnv) removed, so the
// answer cannot come from a legacy token. This is how a cloud machine's
// `claude auth login` is confirmed: from the CLI's status, never from what
// the sign-in printed. `exec` is for the tests.
export async function cliOwnLoginStatus(runtime, { bin, env = {}, exec = execStatus } = {}) {
  if (!runtime || !Array.isArray(runtime.authStatusArgs) || !bin) return null
  const strip = Array.isArray(runtime.authTokenEnv) ? runtime.authTokenEnv : []
  const clean = { ...env }
  for (const name of strip) delete clean[name]
  try {
    return parseAuthStatus((await exec(bin, runtime.authStatusArgs, clean, { strip }))?.stdout)
  } catch {
    return null
  }
}

// true / false / null. `exec` and `now` are for the tests.
export async function checkAuthStatus(runtime, slug, { bin, env = {}, exec = execStatus, now = Date.now } = {}) {
  if (!runtime || !Array.isArray(runtime.authStatusArgs) || !bin) return null

  const key = keyFor(runtime, slug)
  const at = signedIn.get(key)
  if (at !== undefined && now() - at < AUTH_STATUS_TTL_MS) return true

  let result
  try {
    result = await exec(bin, runtime.authStatusArgs, env)
  } catch {
    return null
  }
  let loggedIn = parseAuthStatus(result?.stdout)

  // Two modes on a cloud machine (hosted_auth.js). With the CLI's own login,
  // no token is in `env` and a "no" stands. With a legacy setup-token, the
  // token is in `env` and may be invisible to `auth status`; a "no" then
  // says nothing about whether the run would work, so the run decides.
  if (loggedIn === false && tokenInEnv(runtime, env)) loggedIn = null

  if (loggedIn === true) signedIn.set(key, now())
  else signedIn.delete(key)
  return loggedIn
}

// A run that came back signed out makes the cached "yes" wrong.
export function forgetAuthStatus(runtime, slug) {
  if (runtime) signedIn.delete(keyFor(runtime, slug))
}

export function resetAuthStatusCache() {
  signedIn.clear()
}

function tokenInEnv(runtime, env) {
  const names = Array.isArray(runtime.authTokenEnv) ? runtime.authTokenEnv : []
  return names.some((name) => Boolean(env?.[name]))
}
