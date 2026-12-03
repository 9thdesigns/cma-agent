// The answer streams to the web app in small pieces, not in one chunk.
//
// A warm Claude Code reply is about a second of text_deltas right after the
// "Starting up" note. The text used to share the note's once-a-second clock,
// so every delta fell inside that second and the web app got the whole
// answer at the end. These drive the real engine against a fake `claude`
// that prints Claude Code's stream-json shapes on a timer.
//
// Run with: node --test "agent/test/*.test.js"

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { PARTIAL_EVERY_MS, runCompletion } from "../src/engine.js"

const SESSION = "5c2a1d7e-0000-4000-8000-000000000001"
const WORDS = ["Sure", " —", " here", " is", " the", " plan", " for", " the", " week", "."]

// A `claude` that answers in ten text_deltas, one every 100 ms, then waits a
// moment and closes with the assistant message and the result, as the CLI
// does. Stdin (the prompt) is read and ignored.
function fakeClaude(dir, { gapMs = 100 } = {}) {
  const bin = path.join(dir, "claude")
  const script = `#!${process.execPath}
const out = (event) => process.stdout.write(JSON.stringify(event) + "\\n")
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
process.stdin.resume()
process.stdin.on("end", async () => {
  out({ type: "system", subtype: "init", session_id: ${JSON.stringify(SESSION)}, model: "claude-haiku-4-5" })
  for (const text of ${JSON.stringify(WORDS)}) {
    await wait(${gapMs})
    out({ type: "stream_event", parent_tool_use_id: null, session_id: ${JSON.stringify(SESSION)},
          event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } })
  }
  await wait(400)
  const answer = ${JSON.stringify(WORDS.join(""))}
  out({ type: "assistant", parent_tool_use_id: null, session_id: ${JSON.stringify(SESSION)},
        message: { model: "claude-haiku-4-5", role: "assistant", content: [{ type: "text", text: answer }] } })
  out({ type: "result", subtype: "success", is_error: false, result: answer, stop_reason: "end_turn",
        session_id: ${JSON.stringify(SESSION)}, usage: { input_tokens: 5, output_tokens: 10 },
        modelUsage: { "claude-haiku-4-5": { inputTokens: 5, outputTokens: 10 } } })
})
`
  fs.writeFileSync(bin, script, { mode: 0o755 })
  return bin
}

async function withFakeClaude(fn, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cma-partial-"))
  const previous = process.env.CMA_CLAUDE_BIN
  process.env.CMA_CLAUDE_BIN = fakeClaude(dir, options)
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.CMA_CLAUDE_BIN
    else process.env.CMA_CLAUDE_BIN = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const JOB = { id: "job-stream", runtime: "claude_code", messages: [{ role: "user", content: "plan my week" }] }

test("the answer is posted in growing pieces while it streams, including its last words", async () => {
  // Text posts are the repeats: a post with a new note (the final "Thinking"
  // here) may carry the same text again, and that is the note's post.
  const posts = []
  const output = await withFakeClaude(() =>
    runCompletion(JOB, {
      onProgress: (_note, { repeat, partial } = {}) => {
        if (partial && repeat) posts.push({ at: Date.now(), partial })
        return Promise.resolve({ ok: true })
      }
    }))

  const answer = WORDS.join("")
  assert.equal(output.content, answer)

  // Incremental, not once: a second of text is several posts, and the first
  // one carries the first word rather than waiting out a note's second.
  assert.ok(posts.length >= 3, `expected the text in several posts, got ${posts.length}`)
  assert.equal(posts[0].partial, WORDS[0])

  // Always the full text so far, each post extending the last.
  for (let i = 1; i < posts.length; i++) {
    assert.ok(posts[i].partial.startsWith(posts[i - 1].partial), "each post extends the one before it")
    assert.ok(posts[i].partial.length > posts[i - 1].partial.length, "a text post always carries new text")
    // Paced, not one post per token (a little slack for timer jitter).
    assert.ok(posts[i].at - posts[i - 1].at >= PARTIAL_EVERY_MS - 30,
              `posts ${posts[i].at - posts[i - 1].at}ms apart`)
  }

  // The trailing post: the last words of the burst arrive before the result,
  // without an event to carry them.
  assert.equal(posts.at(-1).partial, answer)
})

test("a slow server paces the text: never two text posts in flight", async () => {
  let inFlight = 0
  let most = 0
  let posted = 0
  await withFakeClaude(() =>
    runCompletion(JOB, {
      onProgress: (_note, { repeat, partial } = {}) => {
        if (!partial || !repeat) return undefined
        posted += 1
        inFlight += 1
        most = Math.max(most, inFlight)
        // Each POST takes longer than the text's window.
        return new Promise((resolve) => setTimeout(() => { inFlight -= 1; resolve({ ok: true }) }, PARTIAL_EVERY_MS * 2))
      }
    }))

  assert.equal(most, 1, "a text post waits for the one before it to settle")
  assert.ok(posted >= 2, "the text still streams, just at the server's pace")
})
