// An MCP server that hands the CLI the bot's own Configure My AI tools.
//
// Why this exists: a bot turn on this machine used to ask for a tool by
// writing a [[TOOL:name:{...}]] marker into its reply. The reply then ENDED,
// the server ran the tool and queued a whole new job with the result — one
// trip through the queue (claim, CLI start, session resume) per tool step.
// Here the tools are native MCP tools: the CLI calls one, this server posts it
// to /api/agent/v1/tool_calls/<name>, the server runs it and the answer comes
// back inside the same run, so one run does the whole multi-step turn.
//
// The server is deliberately dumb, like the GitHub and web servers. Every rule
// — which tools this bot may use, standing rules, ask-first approval, the taint
// rule, spending limits — lives on the server (Autopilot::CompanionToolChannel),
// so the machine cannot be talked out of one. An approval hold comes back as an
// ordinary answer ("Approval needed: ..."), never as a run.
//
// The tool list is the server's: GET <endpoint>/tools, filtered there to what
// this bot may use. There is no baked list — these are the bot's tools, not
// the companion's, and a stale snapshot would offer tools the bot has lost.

import { serveMcp } from "./mcp.js"

export const SERVER_NAME = "cma_tools"

// The endpoint and the turn-scoped token arrive in the environment, put there
// by the process that launched the CLI for this job — never on disk, never in
// argv (so not in `ps`), never in a log line. The token dies when the turn ends.
function connection() {
  const endpoint = (process.env.CMA_TOOLS_ENDPOINT || "").replace(/\/+$/, "")
  const token = process.env.CMA_TOOLS_TOKEN || ""
  if (!endpoint || !token) {
    throw new Error(
      "This run was not given the platform's tools. Write the tool call as a " +
        "[[TOOL:tool_name:{...}]] marker in your reply instead."
    )
  }
  return { endpoint, token }
}

// A tool can be a browser journey or a sub-agent hand-off — minutes, not
// seconds; the server keeps the response alive with whitespace while it runs.
// Under the engine's ten-minute silence budget (engine.js IDLE_TIMEOUT_MS), so
// a dead connection becomes an answer the model sees, not a killed run.
const CALL_TIMEOUT_MS = 540000
const LIST_TIMEOUT_MS = 15000

async function request(path, { method = "GET", body, timeoutMs, fetchImpl = fetch } = {}) {
  const { endpoint, token } = connection()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${endpoint}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    })
    const text = await response.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch (_error) {
      data = { ok: false, error: text.slice(0, 500) }
    }
    return { status: response.status, ok: response.ok, data }
  } finally {
    clearTimeout(timer)
  }
}

// Only well-formed entries survive; a malformed one would make the CLI reject
// the whole server.
export function validTools(payload) {
  const served = payload?.tools
  if (!Array.isArray(served)) return []
  return served.filter(
    (t) => t && typeof t.name === "string" && /^\w+$/.test(t.name) &&
      typeof t.description === "string" && t.inputSchema && typeof t.inputSchema === "object"
  )
}

export async function listTools({ fetchImpl } = {}) {
  const { ok, data } = await request("/tools", { timeoutMs: LIST_TIMEOUT_MS, fetchImpl })
  if (!ok) return []
  return validTools(data)
}

// The server's answer, as MCP tool output. A refusal or an approval hold is
// an ANSWER the model acts on (isError, with the server's sentence), not a
// transport failure that would end the turn.
export async function callTool(name, args, { fetchImpl } = {}) {
  const { ok, status, data } = await request(`/${encodeURIComponent(name)}`, {
    method: "POST", body: args || {}, timeoutMs: CALL_TIMEOUT_MS, fetchImpl
  })
  if (ok && data?.ok !== false) return { ok: true, text: String(data?.output ?? "") }
  return { ok: false, text: data?.error || `The platform refused the call (${status}).` }
}

let toolsPromise = null

function currentTools() {
  toolsPromise ||= listTools().catch(() => [])
  return toolsPromise
}

export async function serve() {
  return serveMcp({
    name: SERVER_NAME,
    tools: [],
    list: currentTools,
    call: (name, args) => callTool(name, args)
  })
}
