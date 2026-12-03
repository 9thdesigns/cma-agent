import assert from "node:assert/strict"
import test from "node:test"

test("BROWSER_TOOLS includes Claude-style tab group tools", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("tabs_context"))
  assert.ok(names.includes("tabs_create"))
  assert.ok(names.includes("tabs_read"))
  assert.ok(names.includes("tabs_switch"))
})
