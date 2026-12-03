import { test } from "node:test"
import assert from "node:assert/strict"
import { partialStream, charsForBytes, PARTIAL_BYTES_LIMIT } from "../src/partial_delta.js"

test("posts the whole text until the server answers partial_have", () => {
  const s = partialStream()
  assert.deepEqual(s.encode("Hel"), { partial: "Hel" })
  s.ack({ ok: true }, "Hel") // an older server: no partial_have
  assert.deepEqual(s.encode("Hello"), { partial: "Hello" })
  assert.equal(s.usingDeltas, false)
})

test("switches to deltas with byte offsets once the server can append", () => {
  const s = partialStream()
  assert.deepEqual(s.encode("Hé"), { partial: "Hé" })
  s.ack({ partial_have: 3, partial_gap: false }, "Hé")
  assert.deepEqual(s.encode("Hé, wor"), { partial_delta: ", wor", partial_offset: 3 })
  assert.deepEqual(s.encode("Hé, world 👋"), { partial_delta: "ld 👋", partial_offset: 8 })
  assert.deepEqual(s.encode("Hé, world 👋"), {}, "nothing new, nothing sent")
})

test("a gap rewinds to what the server holds and resends from there", () => {
  const s = partialStream()
  s.encode("ab")
  s.ack({ partial_have: 2 }, "ab")
  s.encode("abcd")    // offset 2, lost
  s.encode("abcdef")  // offset 4, refused as a gap
  s.ack({ partial_have: 2, partial_gap: true }, "abcdef")
  assert.deepEqual(s.encode("abcdefg"), { partial_delta: "cdefg", partial_offset: 2 })
})

test("an ack that is merely behind (posts in flight) does not rewind", () => {
  const s = partialStream()
  s.encode("ab")
  s.ack({ partial_have: 2 }, "ab")
  s.encode("abcd")
  s.ack({ partial_have: 2, partial_gap: false }, "abcd")
  assert.deepEqual(s.encode("abcde"), { partial_delta: "e", partial_offset: 4 })
})

test("stops posting text past the server's cap", () => {
  const s = partialStream()
  const big = "x".repeat(PARTIAL_BYTES_LIMIT)
  s.encode(big)
  s.ack({ partial_have: PARTIAL_BYTES_LIMIT }, big)
  assert.deepEqual(s.encode(big + "more"), {})
})

test("charsForBytes maps a byte offset back to a string index", () => {
  assert.equal(charsForBytes("Hé👋x", 0), 0)
  assert.equal(charsForBytes("Hé👋x", 3), 2)
  assert.equal(charsForBytes("Hé👋x", 7), 4)
  assert.equal(charsForBytes("Hé👋x", 99), 5)
})
