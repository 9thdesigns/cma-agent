import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes gif_creator", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("gif_creator"))
  const tool = BROWSER_TOOLS.find((t) => t.name === "gif_creator")
  assert.ok(tool.inputSchema.properties.action.enum.includes("start_recording"))
  assert.ok(tool.inputSchema.properties.action.enum.includes("export"))
})
