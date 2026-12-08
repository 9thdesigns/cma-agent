import { serverUrl, requireToken } from "./config.js"

// Thin client for the /api/agent/v1 surface.
//
// Every call is outbound. Nothing here ever listens, which is why the
// companion works behind NAT, on hotel wifi, and inside corporate networks
// without anyone opening a port.
//
// `longPoll` requests are tracked so abortLongPolls() can drop them: a cloud
// machine resumed from suspend is still holding the poll it was frozen in,
// on a connection the server closed minutes ago.
const longPolls = new Set()
let reconnectAt = 0
const RECONNECT_WINDOW_MS = 15000

async function request(pathname, { method = "GET", body, token, timeoutMs = 30000, auth = true, longPoll = false } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (longPoll) longPolls.add(controller)

  try {
    const headers = { "Content-Type": "application/json", Accept: "application/json" }
    if (auth) headers.Authorization = `Bearer ${token || requireToken()}`

    const response = await fetch(`${serverUrl()}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    })

    // 204 is the long-poll's "nothing for you" — a normal outcome, not an
    // error. Retry-After rides on it when the server is crowded: it means
    // "pause this long before polling again", and honouring it is what lets
    // one small server carry many machines — every companion that ignores it
    // is a thread held on a box that just said it has none to spare.
    if (response.status === 204) {
      const retryAfter = Number(response.headers.get("retry-after"))
      return {
        status: 204,
        data: null,
        pauseMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0
      }
    }

    const text = await response.text()
    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch (_error) {
        data = { error: text.slice(0, 500) }
      }
    }

    if (!response.ok) {
      const error = new Error(data?.error || `Request failed (${response.status})`)
      error.status = response.status
      error.body = data
      throw error
    }

    return { status: response.status, data }
  } finally {
    clearTimeout(timer)
    longPolls.delete(controller)
  }
}

// Drop every long-poll in flight; claimJob polls again at once. Called by
// the hosted supervisor when it finds the machine was frozen and resumed.
export function abortLongPolls() {
  reconnectAt = Date.now()
  for (const controller of longPolls) controller.abort()
}

export function pair({ code, name, platform, agentVersion, profiles }) {
  return request("/api/agent/v1/pair", {
    method: "POST",
    auth: false,
    body: { code, name, platform, agent_version: agentVersion, profiles }
  }).then((r) => r.data)
}

// `runtime_versions` is a map — a machine can hold Claude Code AND Cursor, and
// the server wants to know which builds it is actually talking to.
//
// `claude_code_version` rides along beside it because an older server reads
// only that column and would otherwise show "unknown" for every machine the
// moment this companion ships. It is derived, not separately tracked.
//
// `runtime_models` is what only this machine knows: the models somebody pulled
// onto their own disk. Empty for a machine running nothing but the subscription
// CLIs, whose catalogues the server holds itself.
//
// `disk_used_pct` is a cloud machine saying how full its disk is (see
// src/disk.js). Only sent when there is a number to send, so a laptop — and
// an older server — sees exactly the payload it always did.
export function heartbeat({ agentVersion, runtimeVersions = {}, runtimeModels = {}, diskUsedPct = null, mt = null }) {
  const body = {
    agent_version: agentVersion,
    runtime_versions: runtimeVersions,
    runtime_models: runtimeModels,
    claude_code_version: runtimeVersions.claude_code || null
  }
  if (Number.isFinite(diskUsedPct)) body.disk_used_pct = diskUsedPct
  // The MetaTrader terminal's own heartbeat, only from a machine with a
  // plan deployed (src/mt/keeper.js).
  if (mt) body.mt = mt

  return request("/api/agent/v1/heartbeat", { method: "POST", body }).then((r) => r.data)
}

// What the server believes about this machine. Read-only, so `status` can
// report the truth rather than the companion's own optimism.
export function status() {
  return request("/api/agent/v1/status").then((r) => r.data)
}

// Sent together on purpose: a scan is the moment we learn both what logins
// resolved AND what models the machine has, and reporting them apart would let
// a provider exist for a runtime whose model list hadn't landed yet.
export function syncProfiles(profiles, runtimeModels = null) {
  const body = { profiles }
  if (runtimeModels) body.runtime_models = runtimeModels

  return request("/api/agent/v1/profiles", {
    method: "PUT",
    body
  }).then((r) => r.data)
}

export function verify({ profiles, agentVersion, runtimeVersions = {}, runtimeModels = {} }) {
  return request("/api/agent/v1/verify", {
    method: "POST",
    body: {
      profiles,
      agent_version: agentVersion,
      runtime_versions: runtimeVersions,
      runtime_models: runtimeModels,
      claude_code_version: runtimeVersions.claude_code || null
    }
  }).then((r) => r.data)
}

// Long-poll. The server holds the request for up to `wait` seconds; the
// client timeout sits comfortably beyond that so a normal empty poll ends as a
// 204 rather than as an abort we'd have to distinguish from a real failure.
//
// `lane` narrows what this poll will accept — "completions" for model turns,
// "commands" for the git questions that cost nothing. It exists so the two can
// be polled separately with separate limits: a `repo.ensure` behind three long
// coding turns used to wait until it timed out. An older server ignores the
// parameter and hands back whatever is next, which every caller here handles.
// Resolves to { job, pauseMs }: the job to run (or null), and how long the
// server asked us to pause before the next poll (0 means poll freely).
//
// Right after abortLongPolls() a poll that failed without an HTTP status —
// the aborted one, or one that reused a pooled socket the freeze killed — is
// asked again at once instead of being handed to the runner's back-off: the
// job that woke the machine is waiting for exactly this poll.
export async function claimJob({ wait = 25, lane = null } = {}) {
  const query = `wait=${wait}${lane ? `&lane=${encodeURIComponent(lane)}` : ""}`
  const poll = () => request(`/api/agent/v1/jobs/next?${query}`, {
    timeoutMs: (wait + 15) * 1000,
    longPoll: true
  })
  let r
  try {
    r = await poll()
  } catch (error) {
    if (error?.status || Date.now() - reconnectAt > RECONNECT_WINDOW_MS) throw error
    r = await poll()
  }
  return { job: r.data?.job || null, pauseMs: r.pauseMs || 0 }
}

// "Still here." Posted every few seconds while a run is in flight so the
// server can wait on liveness instead of on a duration it had to guess. Fire
// and forget by design: a dropped heartbeat costs nothing (the next one lands
// well inside the server's silence budget), and blocking a run on it would be
// the tail wagging the dog.
export function reportProgress(jobId, note, { repeat = false, partial = null, partialDelta = null, partialOffset = 0 } = {}) {
  // `repeat` tells the server this is liveness for an action it already
  // knows about, so it refreshes the clock without adding another identical
  // line to what the user is reading.
  const body = { note: String(note || "").slice(0, 200), repeat }

  // The assistant text so far, when the run has streamed any — this is what
  // the web app renders live instead of waiting for the finish. Only added
  // when present, so an older server (or a note-only beat) sees exactly the
  // payload it always did. Bounded to match the server's own cap on what it
  // will keep in a queue row.
  if (partial) body.partial = String(partial).slice(0, 200000)
  // Or only the text since the last post, at its raw byte offset, once the
  // server has said it can append (partial_delta.js).
  if (partialDelta) {
    body.partial_delta = String(partialDelta)
    body.partial_offset = Number(partialOffset) || 0
  }

  return request(`/api/agent/v1/jobs/${jobId}/progress`, {
    method: "POST",
    body,
    timeoutMs: 10000
  }).then((r) => r.data)
}

// ── Cloud machines only ──────────────────────────────────────────────
//
// What a machine Configure My AI runs says that a laptop never would. The
// server refuses every one of these for a device it does not run.

// "Am I behind?" — answered with the versions that are current and the
// commands that install them. See src/hosted.js.
export function hostedUpdates({ agentVersion, runtime, runtimeVersion, lastUpdateAt, lastAgentTarget, lastRuntimeTarget }) {
  const query = new URLSearchParams({
    agent_version: agentVersion || "",
    runtime: runtime || "",
    runtime_version: runtimeVersion || "",
    last_update_at: lastUpdateAt || "",
    last_agent_target: lastAgentTarget || "",
    last_runtime_target: lastRuntimeTarget || ""
  })
  return request(`/api/agent/v1/hosted/updates?${query}`, { timeoutMs: 15000 }).then((r) => r.data)
}

// "Nothing has asked me for anything; I am about to stop." The answer's
// `stay: true` means work is on its way and the machine should not;
// `suspend: true` means do not exit — the server freezes the machine.
// `can_suspend` is whether this machine could be frozen (no swap), which a
// companion from before suspend never says.
export function hostedSleep({ reason, canSuspend = false } = {}) {
  return request("/api/agent/v1/hosted/sleep", {
    method: "POST", body: { reason, can_suspend: Boolean(canSuspend) }, timeoutMs: 15000
  }).then((r) => r.data)
}

// When this machine's latest boot reached each stage (or, after a resume,
// when it noticed). `sent_at` lets the server correct a guest clock that
// lagged.
export function hostedBoot({ stages, sentAt }) {
  return request("/api/agent/v1/hosted/boot", {
    method: "POST", body: { stages, sent_at: sentAt }, timeoutMs: 15000
  }).then((r) => r.data)
}

// The sign-in relay's events: the link the vendor printed, and how the
// sign-in ended. Only the link and a verdict ever travel — never a
// credential.
export function hostedLogin({ event, session, url, code_required, user_code, status, detail }) {
  return request("/api/agent/v1/hosted/login", {
    method: "POST",
    body: { event, session, url, code_required, user_code, status, detail },
    timeoutMs: 15000
  }).then((r) => r.data)
}

// A subscription verdict outside a run.
export function hostedSubscription({ runtime, profile, state, detail, resets_at }) {
  return request("/api/agent/v1/hosted/subscription", {
    method: "POST",
    body: { runtime, profile, state, detail, resets_at },
    timeoutMs: 15000
  }).then((r) => r.data)
}

export function submitResult(jobId, payload) {
  return request(`/api/agent/v1/jobs/${jobId}/result`, {
    method: "POST",
    body: payload
  }).then((r) => r.data)
}

// The one-time password for a MetaTrader sign-in (src/mt/login.js). The job
// carries only a key; this trades it for the password, once. The server
// deletes it on this read, and only answers the machine the job was sent
// to. The answer is returned to the caller and never logged here.
export function mtHandoff(key) {
  return request("/api/agent/v1/mt/handoff", { method: "POST", body: { key } }).then((r) => r.data?.password ?? null)
}
