import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes update_plan with same schema as extension_create_plan", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("update_plan"))
  assert.ok(names.includes("extension_create_plan"))
  const updatePlan = BROWSER_TOOLS.find((t) => t.name === "update_plan")
  const createPlan = BROWSER_TOOLS.find((t) => t.name === "extension_create_plan")
  assert.deepEqual(updatePlan.inputSchema, createPlan.inputSchema)
  assert.deepEqual(updatePlan.inputSchema.required, ["sites", "steps"])
})
