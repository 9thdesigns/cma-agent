import { test } from "node:test"
import assert from "node:assert/strict"
import { claudeCode as claude, CMA_STEP_LABELS } from "../src/runtimes/claude-code.js"

const use = (name, input = {}) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } })

test("ToolSearch produces no step", () => {
  assert.equal(claude.describeEvent(use("ToolSearch", { query: "select:mcp__cma_tools__update_bot" })), null)
})

test("workspace tools read as verbs, never server or tool names", () => {
  assert.equal(claude.describeEvent(use("mcp__cma_tools__update_bot")), "Updating your bot")
  assert.equal(claude.describeEvent(use("mcp__cma_tools__start_code_session")), "Starting a code session")
  assert.equal(claude.describeEvent(use("mcp__cma_tools__something_new")), "Working on it")
  assert.equal(CMA_STEP_LABELS.navigate, "Opening the page")
})
