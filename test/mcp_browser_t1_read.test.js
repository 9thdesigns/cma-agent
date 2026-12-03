import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes get_page_text and find", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("get_page_text"))
  assert.ok(names.includes("find"))
  const findTool = BROWSER_TOOLS.find((t) => t.name === "find")
  assert.ok(findTool.inputSchema.properties.query)
  assert.deepEqual(findTool.inputSchema.required, ["tabId", "query"])
})
