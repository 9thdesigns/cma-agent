import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { currentTools, listTools, resetToolsCache, shippedTools } from "../src/mcp_cma_tools.js"
import { claudeCode, prepare, cleanup, workspaceToolsFrom } from "../src/runtimes/claude-code.js"

const ENV = { CMA_TOOLS_ENDPOINT: "https://example.test/api/agent/v1/manager_tool_calls", CMA_TOOLS_TOKEN: "cmatc_x" }
const TOOL = { name: "update_bot", description: "Change a bot.", inputSchema: { type: "object", properties: {} } }

async function withEnv(env, fn) {
  const saved = {}
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k] }
  try { return await fn() } finally {
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  }
}

test("the tool list is retried after a refusal instead of coming back empty", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    const ok = calls === 3
    return { status: ok ? 200 : 401, ok, text: async () => JSON.stringify(ok ? { tools: [TOOL] } : { ok: false }) }
  }
  const tools = await withEnv(ENV, () => listTools({ fetchImpl, sleep: async () => {} }))
  assert.equal(calls, 3)
  assert.deepEqual(tools.map((t) => t.name), ["update_bot"])
})

test("an empty list is not kept: the next tools/list asks again", async () => {
  resetToolsCache()
  let asks = 0
  const list = async () => { asks += 1; return asks === 1 ? [] : [TOOL] }
  assert.deepEqual(await currentTools({ list, shipped: () => null }), [])
  assert.deepEqual((await currentTools({ list, shipped: () => null })).map((t) => t.name), ["update_bot"])
  assert.equal(asks, 2)
  resetToolsCache()
})

test("tools shipped with the job are served without any request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cma-tools-"))
  const job = { cma_tools: { ...{ endpoint: ENV.CMA_TOOLS_ENDPOINT, token: ENV.CMA_TOOLS_TOKEN }, tools: [TOOL] } }
  prepare(job, { filesDir: () => dir })
  const config = JSON.parse(fs.readFileSync(fs.readdirSync(dir).map((f) => path.join(dir, f)).find((f) => !f.endsWith("-tools.json")), "utf8"))
  const file = config.mcpServers.cma_tools.env.CMA_TOOLS_SCHEMAS_FILE
  assert.ok(file && fs.existsSync(file))
  let fetched = false
  const tools = await currentTools({ list: async () => { fetched = true; return [] }, shipped: () => shippedTools(file) })
  assert.deepEqual(tools.map((t) => t.name), ["update_bot"])
  assert.equal(fetched, false)
  cleanup(job)
  assert.equal(fs.existsSync(file), false)
})

test("a chat turn with workspace tools loads them eagerly; a code session does not", () => {
  const chat = claudeCode.envFor({ cma_tools: { endpoint: "e", token: "t" } })
  assert.equal(chat.ENABLE_TOOL_SEARCH, "false")
  const code = claudeCode.envFor({ cma_tools: { endpoint: "e", token: "t" }, workdir: "/repo" })
  assert.equal(code.ENABLE_TOOL_SEARCH, undefined)
})

test("init without the workspace tools marks the turn tools_unavailable", () => {
  const init = { type: "system", subtype: "init", model: "claude-opus", mcp_servers: [{ name: "cma_tools", status: "failed" }], tools: ["Read"] }
  const reply = { type: "assistant", message: { content: [{ type: "text", text: "The tools didn't load." }] } }
  const done = { type: "result", subtype: "success", result: "The tools didn't load." }
  const out = claudeCode.collapseEvents([init, reply, done])
  assert.equal(out.toolsUnavailable, true)
  assert.equal(out.mcp.cma_tools, "failed")

  const good = { ...init, mcp_servers: [{ name: "cma_tools", status: "connected" }], tools: ["mcp__cma_tools__update_bot"] }
  assert.equal(claudeCode.collapseEvents([good, reply, done]).toolsUnavailable, undefined)
  assert.equal(workspaceToolsFrom({ type: "system", subtype: "init" }).ready, true)
})
