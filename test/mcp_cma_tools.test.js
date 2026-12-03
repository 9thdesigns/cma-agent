import assert from "node:assert/strict"
import test from "node:test"
import http from "node:http"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"

import { callTool, listTools, validTools } from "../src/mcp_cma_tools.js"
import { baseArgs, claudeCode } from "../src/runtimes/claude-code.js"
import { withoutCapabilityFlags } from "../src/engine.js"
import { mcpServersFor } from "../src/runtimes/shared.js"

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "cma-agent.js")
const TOKEN = "cmatc_turn-scoped-test-token"

function withEnv(env, fn) {
  const saved = {}
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key]
    process.env[key] = env[key]
  }
  return Promise.resolve(fn()).finally(() => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
}

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const { status = 200, body } = handler(url, init)
    return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) }
  }
  return { impl, calls }
}

const ENV = { CMA_TOOLS_ENDPOINT: "https://example.test/api/agent/v1/tool_calls/", CMA_TOOLS_TOKEN: TOKEN }

test("validTools keeps only well-formed MCP tool entries", () => {
  const tools = validTools({
    tools: [
      { name: "file_read", description: "Read", inputSchema: { type: "object" } },
      { name: "bad name", description: "x", inputSchema: {} },
      { name: "no_schema", description: "x" },
      null
    ]
  })
  assert.deepEqual(tools.map((t) => t.name), ["file_read"])
  assert.deepEqual(validTools({}), [])
})

test("listTools asks the server with the token in a header, never in the URL", async () => {
  const { impl, calls } = fakeFetch(() => ({
    body: { ok: true, tools: [{ name: "memory_get", description: "Get", inputSchema: { type: "object" } }] }
  }))
  const tools = await withEnv(ENV, () => listTools({ fetchImpl: impl }))
  assert.equal(tools.length, 1)
  assert.equal(calls[0].url, "https://example.test/api/agent/v1/tool_calls/tools")
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  assert.ok(!calls[0].url.includes(TOKEN))
})

test("listTools offers nothing when the turn's token is refused", async () => {
  const { impl } = fakeFetch(() => ({ status: 401, body: { ok: false, error: "This turn has ended" } }))
  assert.deepEqual(await withEnv(ENV, () => listTools({ fetchImpl: impl })), [])
})

test("callTool posts the arguments and returns the output", async () => {
  const { impl, calls } = fakeFetch(() => ({ body: { ok: true, output: "echo: hi" } }))
  const result = await withEnv(ENV, () => callTool("echo_tool", { text: "hi" }, { fetchImpl: impl }))
  assert.deepEqual(result, { ok: true, text: "echo: hi" })
  assert.equal(calls[0].url, "https://example.test/api/agent/v1/tool_calls/echo_tool")
  assert.equal(calls[0].init.method, "POST")
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: "hi" })
})

test("an approval hold or a refusal comes back as an answer, not a run", async () => {
  const held = fakeFetch(() => ({
    body: { ok: false, approval_required: true, error: "Approval needed: deploy changes something outside the bot" }
  }))
  const result = await withEnv(ENV, () => callTool("deploy", {}, { fetchImpl: held.impl }))
  assert.equal(result.ok, false)
  assert.match(result.text, /^Approval needed/)

  const expired = fakeFetch(() => ({ status: 401, body: { ok: false, error: "This turn has ended" } }))
  const late = await withEnv(ENV, () => callTool("file_read", {}, { fetchImpl: expired.impl }))
  assert.equal(late.ok, false)
  assert.match(late.text, /turn has ended/)
})

test("without a channel the server says to fall back to markers", async () => {
  await withEnv({ CMA_TOOLS_ENDPOINT: "", CMA_TOOLS_TOKEN: "" }, async () => {
    await assert.rejects(() => callTool("file_read", {}), /\[\[TOOL:/)
  })
})

test("a bot turn with cma_tools mounts the server strictly, pre-approved, token off argv", () => {
  const job = { text_protocol: true, cma_tools: { endpoint: "https://example.test/x", token: TOKEN } }
  const args = baseArgs(job)
  const config = JSON.parse(args[args.indexOf("--mcp-config") + 1])
  assert.deepEqual(Object.keys(config.mcpServers), ["cma_tools"])
  assert.deepEqual(config.mcpServers.cma_tools.args.slice(-1), ["mcp-cma-tools"])
  assert.ok(args.includes("--strict-mcp-config"))
  const allowed = args.slice(args.indexOf("--allowedTools") + 1)
  assert.ok(allowed.includes("mcp__cma_tools"))
  assert.ok(!args.join(" ").includes(TOKEN), "the token never reaches argv")

  // Nor the CLI's environment: the token is the tool server's alone (see
  // test/spawn_env.test.js for the file that carries it there).
  const env = claudeCode.envFor(job)
  assert.equal(env.CMA_TOOLS_TOKEN, undefined)
  assert.equal(env.CMA_TOOLS_ENDPOINT, undefined)
})

test("without cma_tools the marker path is unchanged", () => {
  const args = baseArgs({ text_protocol: true })
  assert.ok(!args.includes("--mcp-config"))
  assert.ok(!args.includes("--strict-mcp-config"))
  assert.equal(claudeCode.envFor({ text_protocol: true }).CMA_TOOLS_TOKEN, undefined)
  assert.equal(mcpServersFor({ web: { token: "t" } }).cma_tools, undefined)
})

test("a CLI that rejects --strict-mcp-config runs degraded rather than failing", () => {
  const args = ["-p", "--mcp-config", "{}", "--strict-mcp-config", "--model", "m"]
  assert.deepEqual(withoutCapabilityFlags(args), ["-p", "--model", "m"])
})

// The whole shape end to end: the real server process, spoken to over stdio
// the way the CLI does, calling back to a fake Rails endpoint. A three-step
// tool turn is three callbacks inside ONE process — no job per step.
test("three tool steps in one MCP session reach the server as three callbacks", async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => { body += chunk })
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
      res.setHeader("Content-Type", "application/json")
      if (req.url.endsWith("/tools")) {
        res.end(JSON.stringify({ ok: true, tools: [
          { name: "echo_tool", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }
        ] }))
      } else {
        res.end(JSON.stringify({ ok: true, output: `echo: ${JSON.parse(body).text}` }))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/api/agent/v1/tool_calls`

  const child = spawn(process.execPath, [BIN, "mcp-cma-tools"], {
    env: { ...process.env, CMA_TOOLS_ENDPOINT: endpoint, CMA_TOOLS_TOKEN: TOKEN },
    stdio: ["pipe", "pipe", "pipe"]
  })
  const replies = new Map()
  let buffer = ""
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim()) {
        const message = JSON.parse(line)
        replies.get(message.id)?.(message)
      }
    }
  })
  let nextId = 1
  const rpc = (method, params) => new Promise((resolve) => {
    const id = nextId++
    replies.set(id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })

  try {
    const init = await rpc("initialize", {})
    assert.equal(init.result.serverInfo.name, "cma_tools")
    const list = await rpc("tools/list", {})
    assert.deepEqual(list.result.tools.map((t) => t.name), ["echo_tool"])

    const started = Date.now()
    for (const text of ["one", "two", "three"]) {
      const reply = await rpc("tools/call", { name: "echo_tool", arguments: { text } })
      assert.equal(reply.result.isError, false)
      assert.equal(reply.result.content[0].text, `echo: ${text}`)
    }
    const elapsed = Date.now() - started

    const posts = seen.filter((r) => r.method === "POST")
    assert.equal(posts.length, 3)
    assert.ok(seen.every((r) => r.auth === `Bearer ${TOKEN}`))
    // Loopback callbacks: the three steps cost milliseconds, not three
    // queue round trips.
    assert.ok(elapsed < 5000, `three callbacks took ${elapsed}ms`)
  } finally {
    child.kill()
    server.close()
  }
})
