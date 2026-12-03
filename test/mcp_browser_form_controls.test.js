import assert from "node:assert/strict"
import test from "node:test"

test("BROWSER_TOOLS includes form_input and upload_file", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("form_input"))
  assert.ok(names.includes("upload_file"))
})
