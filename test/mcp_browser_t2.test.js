import test from "node:test"
import assert from "node:assert/strict"

test("BROWSER_TOOLS includes resize_window and upload_image", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  assert.ok(names.includes("resize_window"))
  assert.ok(names.includes("upload_image"))
  const resize = BROWSER_TOOLS.find((t) => t.name === "resize_window")
  assert.deepEqual(resize.inputSchema.required, ["tabId", "width", "height"])
  const upload = BROWSER_TOOLS.find((t) => t.name === "upload_image")
  assert.deepEqual(upload.inputSchema.required, ["tabId", "ref"])
})
