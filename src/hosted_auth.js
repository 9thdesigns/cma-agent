import fs from "node:fs"
import path from "node:path"

import { HOME, profileDir } from "./config.js"
import { isHosted } from "./hosted_status.js"

// How a cloud machine's logins reach the vendor CLI.
//
// Every runtime signs in with its OWN command on a cloud machine, driven
// through the sign-in relay (src/hosted.js), and keeps its own credential in
// its own config directory on the machine's persistent disk. Claude Code
// does this with `claude auth login`: the CLI writes `.credentials.json` in
// its config directory — CLAUDE_CONFIG_DIR for a named login, ~/.claude for
// the ambient one, both on the volume (HOME=/data/home, CMA_AGENT_HOME=
// /data/cma) — so the login survives a restart, a suspend and a replaced
// root disk. The companion captures nothing.
//
// The LEGACY path: machines signed in before that change ran `claude
// setup-token`, which printed a long-lived token the companion kept here, on
// the persistent disk, mode 0600, and handed to the CLI as
// CLAUDE_CODE_OAUTH_TOKEN. Nobody is signed out by the change:
//
//   * A login with a saved token and NO login of the CLI's own keeps getting
//     that token exactly as before.
//   * Once the CLI has its own login for that profile, the CLI's login wins:
//     the token is no longer injected (the CLI prefers the environment
//     variable over its own file, so injecting it would hide the new login)
//     and the entry is left in place, inert.
//
// Nothing writes to this file any more, and nothing here deletes from it or
// revokes anything. Removing the inert entries is a later cleanup, once every
// legacy login has signed in again (see agent/README.md, "Hosted mode").
//
// hostedAuthEnv is the ONLY place the legacy token enters a spawn's
// environment; an allowlist of spawn variables passes its output through.
export const AUTH_PATH = path.join(HOME, "hosted-auth.json")

// { "claude_code:default": { env: "CLAUDE_CODE_OAUTH_TOKEN", value: "…", saved_at } }
export function readAuth() {
  try {
    const parsed = JSON.parse(fs.readFileSync(AUTH_PATH, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export function authKey(runtimeId, slug) {
  return `${runtimeId}:${slug || "default"}`
}

// The config directory the CLI uses for this login: the profile's own
// directory for a named login (what envForProfile sets as the runtime's
// configDirEnvVar), null for the ambient one, where the runtime falls back to
// its own default. Kept in step with engine.js's configDirFor without
// importing the engine.
export function loginConfigDir(runtime, slug) {
  if (!runtime?.configDirEnvVar) return null
  if (!slug && runtime.ambientProfile !== false) return null
  return profileDir(runtime, slug)
}

// Does the CLI hold a login of its own for this profile? Answered from the
// EXISTENCE of the file the runtime names (runtime.ownLoginFile) — never its
// contents: the companion does not read vendor credentials. A runtime that
// names no such file never has one as far as this is concerned.
export function cliLoginPresent(runtime, slug) {
  if (typeof runtime?.ownLoginFile !== "function") return false
  try {
    const file = runtime.ownLoginFile(loginConfigDir(runtime, slug))
    return Boolean(file) && fs.statSync(file).size > 0
  } catch {
    return false
  }
}

function legacyEntry(runtime, slug) {
  const entry = readAuth()[authKey(runtime.id, slug)]
  return entry && entry.env && entry.value ? entry : null
}

// "cli_login" (the CLI's own login), "legacy_token" (a saved setup-token is
// what the CLI gets), or null (neither, or not a cloud machine). Reported
// with the logins so the web app can offer a legacy login a fresh sign-in.
export function hostedAuthMode(runtime, slug) {
  if (!isHosted() || !runtime) return null
  if (cliLoginPresent(runtime, slug)) return "cli_login"
  return legacyEntry(runtime, slug) ? "legacy_token" : null
}

// The environment a spawn of this runtime under this login needs, or {}.
// Only ever non-empty on a cloud machine, for a legacy login whose CLI has
// no login of its own.
export function hostedAuthEnv(runtime, slug) {
  if (!isHosted() || !runtime) return {}

  const entry = legacyEntry(runtime, slug)
  if (!entry) return {}
  if (cliLoginPresent(runtime, slug)) return {}
  return { [entry.env]: String(entry.value) }
}
