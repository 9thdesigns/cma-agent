// The environment a provider's app is started with.
//
// A provider CLI runs the model's shell commands, so whatever is in its
// environment is one `env` away from the model — and from anything a prompt
// injection can make the model run. The companion used to hand every child
// its whole environment. On a cloud machine it now hands over a short list
// and nothing else: what the app needs to find its own sign-in, reach the
// network and run. API keys, the companion's own tokens and every other
// variable stay behind.
//
// The allowlist follows Rakazo's claudeCodeEnv (packages/adapters/src/
// providers/cli-model/claude-code/cli.ts; see THIRD_PARTY_NOTICES), widened
// to every runtime: each runtime contributes its own config-directory
// variable and anything it lists in `passEnv`.
//
// A laptop is its owner's machine and its apps are set up through its
// environment — an API key, a cloud provider's settings, an ssh agent — so
// there the environment passes through as before, minus the companion's own
// credentials, which no provider app has a use for.

import { isHosted } from "./hosted_status.js"

export const PASSTHROUGH_ENV = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "TZ",
  "LANG", "LANGUAGE",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  // The app must still reach its own API through whatever proxy and
  // certificate authority the machine uses.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // Where npm installs and caches on a cloud machine's disk. Paths, not
  // credentials; a code session's `npm install` needs both.
  "NPM_CONFIG_PREFIX", "NPM_CONFIG_CACHE"
])

// LC_ALL, LC_CTYPE and the rest of the locale family.
const PASSTHROUGH_PREFIXES = Object.freeze(["LC_"])

// Never handed to a provider app on any machine: these are the companion's
// own credentials for talking to Configure My AI.
export const COMPANION_SECRET_ENV = Object.freeze(["CMA_DEVICE_TOKEN", "CMA_PAIRING_TOKEN", "CMA_API_TOKEN"])

// The names a runtime may take from the companion's environment: the shared
// list, its config-directory variable, and whatever else it declares.
export function passthroughNamesFor(runtime) {
  const names = new Set(PASSTHROUGH_ENV)
  if (runtime?.configDirEnvVar) names.add(runtime.configDirEnvVar)
  for (const name of runtime?.passEnv || []) names.add(name)
  return names
}

function allowed(name, names) {
  return names.has(name) || PASSTHROUGH_PREFIXES.some((prefix) => name.startsWith(prefix))
}

// The complete environment for one child: the inherited part, then `extra`
// (the profile's config directory, a legacy sign-in token while it is still
// needed, this turn's own channels). `extra` is the caller's deliberate
// choice and is not filtered; an undefined value in it removes the variable.
//
// `source` and `hosted` are for the tests.
export function buildSpawnEnv(runtime, extra = {}, { source = process.env, hosted = isHosted() } = {}) {
  const env = {}
  const names = passthroughNamesFor(runtime)

  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (hosted ? !allowed(name, names) : COMPANION_SECRET_ENV.includes(name)) continue
    env[name] = value
  }

  for (const [name, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) delete env[name]
    else env[name] = String(value)
  }
  return env
}
