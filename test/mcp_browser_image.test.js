import assert from "node:assert/strict"
import test from "node:test"
import { buildToolResult } from "../src/mcp_browser.js"

test("buildToolResult forwards screenshot image and mime_type from Rails", () => {
  const out = buildToolResult({
    ok: true,
    text: "placeholder",
    image: "pixelb64",
    mime_type: "image/jpeg"
  })
  assert.equal(out.image, "pixelb64")
  assert.equal(out.mimeType, "image/jpeg")
  assert.match(out.text, /placeholder/)
})
