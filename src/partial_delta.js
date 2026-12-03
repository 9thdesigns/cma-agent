// The answer text a run streams to the server, as DELTAS.
//
// The engine hands every progress post the whole answer so far, a few times a
// second (engine.js PARTIAL_EVERY_MS). Posting all of it each time made a long
// reply cost the square of its length on the wire and in the server's row. So
// a post carries only the text since the last one — `partial_delta`, starting
// at raw UTF-8 byte `partial_offset` — and the server appends it
// (LocalAgentJob#append_partial!). The full text still goes with the result.
//
// Backward compatible both ways. The first text post is whole (`partial`), as
// it always was; only once the server has answered one with `partial_have`
// (the raw bytes it holds) does this switch to deltas. An older server never
// answers that, so it keeps getting the whole answer every time.
//
// Gaps: posts can land out of order or not at all. A delta that starts past
// what the server holds is refused with `partial_gap`, and the next post
// resends from the server's `partial_have`. A resend that overlaps what the
// server already has is trimmed there, so nothing is appended twice.

// Matches the server's cap on what it keeps of a streamed answer
// (LocalAgentJob::PARTIAL_CONTENT_LIMIT): past it, posting more is waste.
export const PARTIAL_BYTES_LIMIT = 256000
// The whole-text post's own bound, as before (api.js used to apply it).
export const PARTIAL_CHARS_LIMIT = 200000

const bytesOf = (text) => Buffer.byteLength(text, "utf8")

// The JS string index that ends the first `bytes` UTF-8 bytes of `text`.
// Offsets the server hands back always fall on a boundary we posted, so this
// never splits a character.
export function charsForBytes(text, bytes) {
  if (bytes <= 0) return 0
  const buf = Buffer.from(text, "utf8")
  if (bytes >= buf.length) return text.length
  return buf.subarray(0, bytes).toString("utf8").length
}

export function partialStream() {
  let deltas = false // has the server shown it can append?
  let sentChars = 0  // how much of the text we believe the server holds
  let sentBytes = 0

  return {
    // The body fields for a post of `text` (the whole answer so far): the
    // whole text, a delta, or nothing when there is nothing new.
    encode(text) {
      if (!text) return {}
      if (!deltas || text.length < sentChars) {
        const whole = String(text).slice(0, PARTIAL_CHARS_LIMIT)
        return { partial: whole }
      }
      if (sentBytes >= PARTIAL_BYTES_LIMIT) return {}
      const delta = text.slice(sentChars)
      if (!delta) return {}
      const fields = { partial_delta: delta, partial_offset: sentBytes }
      // Optimistic: the next post continues after this one. A refusal (gap)
      // rewinds to what the server says it holds.
      sentChars = text.length
      sentBytes += bytesOf(delta)
      return fields
    },

    // The server's answer to a post made with `text`.
    ack(data, text) {
      const have = data?.partial_have
      if (typeof have !== "number" || !text) return
      deltas = true
      if (data.partial_gap) {
        sentBytes = Math.min(sentBytes, have)
        sentChars = charsForBytes(text, sentBytes)
      } else if (have > sentBytes) {
        // A whole-text post (or a late delta) took the server past where we
        // thought it was.
        sentChars = charsForBytes(text, have)
        sentBytes = bytesOf(text.slice(0, sentChars))
      }
    },

    get usingDeltas() { return deltas }
  }
}
