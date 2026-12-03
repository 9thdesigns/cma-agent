import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes javascript_tool with same schema as evaluate", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("evaluate"))
  assert.ok(names.includes("javascript_tool"))
  const jsTool = BROWSER_TOOLS.find((t) => t.name === "javascript_tool")
  const evaluate = BROWSER_TOOLS.find((t) => t.name === "evaluate")
  assert.deepEqual(jsTool.inputSchema, evaluate.inputSchema)
})
