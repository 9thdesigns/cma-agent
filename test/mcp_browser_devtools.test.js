import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes read_console_messages and read_network_requests", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("read_console_messages"))
  assert.ok(names.includes("read_network_requests"))
  const consoleTool = BROWSER_TOOLS.find((t) => t.name === "read_console_messages")
  assert.ok(consoleTool.inputSchema.properties.tabId)
  assert.ok(consoleTool.inputSchema.properties.pattern)
})
