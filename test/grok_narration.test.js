// A Grok turn narrates between its tool calls. These pin what happens to that
// narration: it reaches the trace in whole pieces with no word dropped, and
// only the words after the LAST tool call are the answer.
//
// Run with: node --test "agent/test/*.test.js"

import { test } from "node:test"
import assert from "node:assert/strict"

import { lastSentenceEnd, progressTracker, splitNarration } from "../src/engine.js"
import { grok } from "../src/runtimes/grok.js"

const thought = (data) => ({ type: "thought", data })
const text = (data) => ({ type: "text", data })
const read = (path) => ({ type: "tool_call", toolCallId: path, title: "Read", kind: "read", toolName: "read_file", rawInput: { path } })
const edit = (path) => ({ type: "tool_call", toolCallId: path, title: "Edit", kind: "edit", toolName: "search_replace", rawInput: { path } })

// Words of a note, so two notes can be compared without caring how a sentence
// was wrapped.
const words = (s) => s.split(/\s+/).filter(Boolean)

function drive(events) {
  const notes = []
  const tracker = progressTracker(grok, (note, { repeat }) => {
    if (!repeat) notes.push(note)
    return Promise.resolve({ ok: true })
  }, {})
  for (const event of events) tracker.onEvent(event)
  tracker.stop()
  return notes
}

// Streamed the way the CLI does: a few words per chunk, boundaries anywhere.
function chunked(str, size = 7) {
  const out = []
  for (let i = 0; i < str.length; i += size) out.push(thought(str.slice(i, i + size)))
  return out
}

const FIRST = "I'll update the Add funds and Move cash out sections to reflect production flow. " +
  "I'll also add a short Production flow of funds section. I need to be careful about the firm account journals. " +
  "The production flow will be a compact numbered list placed before the price table, and I'll shorten the Add funds cell so page one fits."

test("reasoning between two tool calls is posted as whole sentences with no word lost", () => {
  const notes = drive([...chunked(FIRST), read("a.py"), edit("a.py")])

  const narration = notes.filter((n) => !/^(Reading|Editing)\b/.test(n))
  assert.ok(narration.length >= 1)
  assert.deepEqual(words(narration.join(" ")), words(FIRST), "every word survives, in order")
  for (const note of narration) {
    assert.match(note, /[.!?]$/, `"${note}" ends where a sentence ends`)
    assert.match(note, /^[A-Z]/, `"${note}" starts where a sentence starts`)
  }
  assert.ok(notes.indexOf("Reading a.py") > notes.indexOf(narration[0]), "the why lands before the what")
})

test("two thoughts inside one note window are joined, not the first replaced by the second", () => {
  // Both are flushed by the same tool call's arrival, well inside the
  // one-second note window: the second used to overwrite the first.
  const notes = drive([thought("First idea, in full.\n\n"), thought("Second idea, in full.\n\n"), read("a.py")])
  const narration = notes.filter((n) => /idea/.test(n)).join(" ")
  assert.match(narration, /First idea, in full\./)
  assert.match(narration, /Second idea, in full\./)
})

test("a tool step waiting to be posted is not replaced by narration", () => {
  const notes = drive([read("a.py"), thought("Now the edit. "), thought("Careful here.\n\n"), edit("a.py"), read("b.py")])
  assert.ok(notes.includes("Reading a.py"), notes.join(" | "))
})

test("a long think is split at sentence ends and keeps every word", () => {
  const long = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} says something useful here.`).join(" ")
  const notes = drive([...chunked(long, 50), read("a.py")]).filter((n) => /^Sentence/.test(n))
  assert.deepEqual(words(notes.join(" ")), words(long))
  for (const note of notes) assert.ok(note.length <= 1900, `${note.length} chars`)
})

test("narration text between tool calls goes to the trace, not into the answer", () => {
  const notes = drive([text("Updating the production path now."), read("a.py"), text("Final answer.")])
  assert.ok(notes.includes("Updating the production path now."), notes.join(" | "))
  assert.ok(!notes.some((n) => /Final answer/.test(n)), "the closing stretch is the answer, not a trace line")
})

test("collapseEvents answers with the stretch after the last tool call", () => {
  const out = grok.collapseEvents([
    text("The firm-account journal is sandbox."), text(" I'll update the projection."),
    read("a.py"),
    text("The price table is splitting."),
    edit("a.py"),
    text("The projection now "), text("describes only production."),
    { type: "end", stopReason: "end_turn" }
  ])
  assert.equal(out.content, "The projection now describes only production.")
})

test("a run that ends on a call right after its closing words still answers with them", () => {
  const out = grok.collapseEvents([
    read("a.py"), text("All done."),
    { type: "tool_call", toolCallId: "t", title: "Todo", kind: "other", toolName: "todo_write", rawInput: {} },
    { type: "end", stopReason: "end_turn" }
  ])
  assert.equal(out.content, "All done.")
})

test("a run with no tool calls is its text, untouched", () => {
  const out = grok.collapseEvents([text("Para one.\n\n"), text("Para two."), { type: "end", stopReason: "end_turn" }])
  assert.equal(out.content, "Para one.\n\nPara two.")
})

test("splitNarration and lastSentenceEnd", () => {
  assert.equal(lastSentenceEnd("One. Two. Thr"), 9)
  assert.equal(lastSentenceEnd("v1.2 is out"), -1, "a dot inside a token is not a sentence end")
  assert.deepEqual(splitNarration("aaa bbb ccc ddd", 7), ["aaa bbb", "ccc ddd"])
})
