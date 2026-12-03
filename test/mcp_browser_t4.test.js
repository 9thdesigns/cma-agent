import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes shortcuts_list and shortcuts_execute", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("shortcuts_list"))
  assert.ok(names.includes("shortcuts_execute"))
  const run = BROWSER_TOOLS.find((t) => t.name === "shortcuts_execute")
  assert.ok(run.inputSchema.properties.tabId)
  const list = BROWSER_TOOLS.find((t) => t.name === "shortcuts_list")
  assert.ok(list.description.includes("scheduled"))
  assert.ok(!list.description.includes("Does not include scheduled"))
})
