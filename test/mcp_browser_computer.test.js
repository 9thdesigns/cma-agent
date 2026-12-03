import assert from "node:assert/strict"
import test from "node:test"

test("BROWSER_TOOLS includes computer action tools", async () => {
  const { BROWSER_TOOLS } = await import("../src/mcp_browser.js")
  const names = BROWSER_TOOLS.map((t) => t.name)
  for (const name of [
    "hover",
    "double_click",
    "triple_click",
    "right_click",
    "left_click_drag",
    "key",
    "scroll_to",
    "zoom"
  ]) {
    assert.ok(names.includes(name), `missing ${name}`)
  }
})
