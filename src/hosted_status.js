// What a cloud machine says about the SUBSCRIPTION it runs on.
//
// On a laptop the vendor's words land in a terminal in front of the person.
// On a machine Configure My AI runs for them, nobody is reading the terminal
// — so every failure a run or a probe produces is classified here, in the
// vendor's own words, into one of a handful of states the web app can turn
// back into a sentence and a button. The vocabulary is shared with the
// server (CloudCompanions::SubscriptionStatus); add a state in both places.
//
// Pure on purpose: no I/O, no imports from the rest of the companion, so the
// runner, the profile scan and the tests can all use it without a cycle.

export function isHosted() {
  return /^(1|true|yes)$/i.test(String(process.env.CMA_HOSTED || ""))
}

export function hostedRuntimeId() {
  return String(process.env.CMA_HOSTED_RUNTIME || "").trim() || null
}

// Cloud machines that are not built around a coding CLI. `metatrader` runs a
// trading terminal through the mt.* commands (src/mt), so a missing CLI is
// how it is meant to be, not a broken install to repair or exit over.
const NO_CLI_RUNTIMES = new Set(["metatrader"])

export function runsWithoutCli() {
  return isHosted() && NO_CLI_RUNTIMES.has(hostedRuntimeId())
}

export const LOGIN_KINDS = new Set(["login.start", "login.code", "login.cancel"])

// Where boot.sh stamps this boot's stages (see hosted.js, "Boot stages").
// Here rather than there because the janitor (tidy.js) has to know it too:
// the file and its `.reported` marker sit in /tmp, and a sweep of /tmp that
// took the marker would make the next restart report a boot that never
// happened.
export const BOOT_STAGES_PATH = process.env.CMA_BOOT_STAGES_PATH || "/tmp/cma-boot-stages"

// First match wins, so the order is the order of specificity: a billing
// refusal that also mentions a limit is a billing refusal; a rate limit that
// also says "try again" is a rate limit; and only a message about nothing
// else is a login problem, because nearly every vendor error mentions
// authentication somewhere.
const RULES = [
  // The CLI itself cannot start — nothing about the plan, everything about
  // the install. First, because its wording is unambiguous and because every
  // other verdict sends the person to the vendor when the fix is a reinstall
  // on this machine. The npm wrapper's own launcher error ("native binary
  // not installed", naming install.cjs) is the one that looped a cloud
  // machine for a day: npm treats a failed optional dependency as skippable,
  // so the wrapper lands on the PATH, every spawn dies instantly, and no
  // other rule matches the words it dies with.
  ["runtime_broken", /native binary not installed|postinstall did not run|isn'?t installed on this machine|is missing from this cloud machine|install\.cjs/i],
  // Both of these are BLOCKING verdicts the server refuses every later run
  // on, and the text they read includes CLI stderr and in-band result
  // content — words the RUN produced, not only words the vendor did. The
  // first version matched bare `billing` and bare `suspended|disabled`, so
  // a run that failed while touching a project's billing module, or whose
  // output said "tool disabled", blocked the whole machine as a payment or
  // account problem. Each word now needs its vendor context.
  ["payment", /billing (issue|problem|error|failure|failed)|update your billing|payment (method|failed|required|declined|issue|problem)|card (was )?declined|past due|unpaid|purchase (more|credits|a plan)|subscription (is |has |was )?(expired|required|inactive|cancel|lapsed)/i],
  ["account", /account (is |has been |was )?(suspended|disabled|banned|deactivated|closed)|(suspended|disabled|banned|deactivated) account|organi[sz]ation (is |has been |was )?(suspended|disabled|banned|deactivated)|organi[sz]ation has been|account has been|not eligible|not available in your (country|region)|violat(ed|ion of) (the )?(terms|policy|usage polic)/i],
  ["quota", /out of credits|insufficient credit|credit balance|usage credits (are )?(exhausted|used)|quota (has been )?exceeded|exhausted|no remaining|extra usage|spending (limit|cap)|budget (has been )?(reached|exceeded)/i],
  ["rate_limited", /rate.?limit|too many requests|\b429\b|usage limit|limit (has been )?reached|hit your limit|reached your limit|resets? (at|in) |try again (later|in )|overloaded|at capacity|capacity constraints/i],
  // Only the vendors' own sign-in sentences. This used to match any bare
  // "expired", "credential", "api key", "forbidden" or 403 — so a run that
  // failed on a GitHub 403, a git credential helper, or an operations token
  // of ours that had expired reported the SUBSCRIPTION as signed out, and
  // the server refused every later run with the sign-in sentence.
  ["needs_login", /not logged in|\blog ?in\b|please (run )?\/login|sign ?in (again|required|to continue)|needs signing in|unauthori[sz]ed|\b401\b|authenticat|invalid (api[ -]?key|x-api-key)|api[ -]?key (is )?(invalid|missing|required|not set)|oauth|token (is |was |has )?(invalid|expired|revoked|missing)|session (has )?expired|credentials? (are |is |have |has )?(invalid|expired|revoked|missing)/i],
  ["unreachable", /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|network (error|is|was)|fetch failed|could not connect|connection (refused|reset|failed|closed)|\b50[234]\b|service unavailable|temporarily unavailable|timed out/i]
]

// { state, detail } for a message that says something about the plan, or
// null for one that does not — a syntax error in the prompt, a killed
// process, an empty answer say nothing about the subscription, and a wrong
// verdict there would send someone to sign in again for no reason.
export function classifySubscription(message) {
  const text = String(message || "").replace(/\s+/g, " ").trim()
  if (!text) return null

  for (const [state, pattern] of RULES) {
    if (pattern.test(text)) return { state, detail: text.slice(0, 300) }
  }
  return null
}

// A login probe's result as a subscription verdict. "ready" is a working
// subscription — a probe is a real request and it answered — and "logged
// out" needs a sign-in; anything else is classified from the words the
// vendor used, or left unsaid.
export function subscriptionFromProbe(probe) {
  if (!probe || typeof probe !== "object") return null
  if (probe.status === "ready") return { state: "connected" }
  if (probe.status === "logged_out") return { state: "needs_login", detail: String(probe.detail || "").slice(0, 300) || undefined }
  if (probe.status === "not_installed") return null

  return classifySubscription(probe.detail)
}
