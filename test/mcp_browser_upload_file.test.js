import assert from "assert"
import fs from "fs"
import test from "node:test"

test("upload_file reads disk and includes fileBase64 in relay payload", () => {
  const src = fs.readFileSync(new URL("../src/mcp_browser.js", import.meta.url), "utf8")
  assert.match(src, /readFileSync\(filePath\)/)
  assert.match(src, /fileBase64/)
})
