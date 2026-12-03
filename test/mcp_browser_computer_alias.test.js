import test from "node:test"
import assert from "node:assert/strict"
import { BROWSER_TOOLS } from "../src/mcp_browser.js"

test("BROWSER_TOOLS includes computer with action enum", async () => {
  const computer = BROWSER_TOOLS.find((t) => t.name === "computer")
  assert.ok(computer)
  const actions = computer.inputSchema.properties.action.enum
  assert.ok(actions.includes("left_click"))
  assert.ok(actions.includes("wait"))
  const click = BROWSER_TOOLS.find((t) => t.name === "click")
  assert.ok(click, "granular click tool remains")
})
