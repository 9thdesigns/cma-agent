import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes read_page with same schema as snapshot", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("read_page"))
  assert.ok(names.includes("snapshot"))
  const readPage = BROWSER_TOOLS.find((t) => t.name === "read_page")
  const snapshot = BROWSER_TOOLS.find((t) => t.name === "snapshot")
  assert.deepEqual(readPage.inputSchema, snapshot.inputSchema)
  assert.deepEqual(readPage.inputSchema.required, ["tabId"])
})
