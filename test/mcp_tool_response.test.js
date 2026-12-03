import assert from "node:assert/strict"
import test from "node:test"
import { toolCallResponse } from "../src/mcp.js"

test("toolCallResponse adds image and text blocks when screenshot pixels arrive", () => {
  const out = toolCallResponse({
    ok: true,
    text: "Captured a JPEG.",
    image: "abc123",
    mimeType: "image/jpeg"
  })
  assert.equal(out.isError, false)
  assert.equal(out.content.length, 2)
  assert.deepEqual(out.content[0], { type: "image", data: "abc123", mimeType: "image/jpeg" })
  assert.equal(out.content[1].type, "text")
})

test("toolCallResponse stays text-only without an image", () => {
  const out = toolCallResponse({ ok: true, text: "tabs listed" })
  assert.equal(out.content.length, 1)
  assert.equal(out.content[0].type, "text")
})
