// Reads MetaEditor's compile log.
//
// MetaEditor writes the log as UTF-16LE (docs/mt4/ict-ote-build-guide.md,
// section 4), so read as UTF-8 it is every other byte NUL and no line ever
// matches. Decoded first, then each "file(line,column) : error N: text" line
// becomes one message.

import { capList, capText } from "./output.js"

// Bytes to text. A byte-order mark settles it; without one, text whose odd
// bytes are mostly NUL is UTF-16LE all the same (some builds leave the mark
// out), and anything else is taken as UTF-8.
export function decodeLog(buffer) {
  if (typeof buffer === "string") return buffer
  if (!buffer || buffer.length === 0) return ""
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le")
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString("utf8")

  const sample = buffer.subarray(0, Math.min(buffer.length, 512))
  let nulAtOdd = 0
  for (let i = 1; i < sample.length; i += 2) if (sample[i] === 0) nulAtOdd += 1
  return nulAtOdd > sample.length / 4 ? buffer.toString("utf16le") : buffer.toString("utf8")
}

// "Plan.mq4(12,5) : error 149: 'x' - undeclared identifier". The file part
// may be a full Windows path with its own colon and brackets, hence the
// greedy match up to the last "(line,column)".
const MESSAGE = /^(.*)\((\d+),(\d+)\)\s*:\s*(error|warning)(?:\s+(\d+))?\s*:\s*(.*)$/i
// "Result: 1 error(s), 0 warning(s)" on current builds, "0 errors, 0
// warnings" on the one the guide was written against.
const SUMMARY = /(\d+)\s+errors?(?:\(s\))?\s*,\s*(\d+)\s+warnings?(?:\(s\))?/i

export function parseCompileLog(input) {
  const text = decodeLog(input)
  const messages = []
  let summary = null

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = MESSAGE.exec(line)
    if (match) {
      messages.push({
        severity: match[4].toLowerCase(),
        file: match[1].trim().split(/[\\/]/).pop(),
        line: Number(match[2]),
        column: Number(match[3]),
        code: match[5] ? Number(match[5]) : null,
        message: match[6].trim()
      })
      continue
    }
    const total = SUMMARY.exec(line)
    if (total) summary = { errors: Number(total[1]), warnings: Number(total[2]) }
  }

  const count = (severity) => messages.filter((message) => message.severity === severity).length
  // Whichever is higher: a log cut short has lines but no total, and a total
  // can count an error whose line did not match.
  const errors = Math.max(count("error"), summary?.errors ?? 0)
  const warnings = Math.max(count("warning"), summary?.warnings ?? 0)
  const capped = capList(messages, 100)

  return {
    errors,
    warnings,
    // No total line means the compiler did not finish writing its log.
    complete: summary !== null,
    messages: capped.items,
    messages_truncated: capped.truncated,
    log: capText(text)
  }
}

// The one rule for "did it compile": the compiler finished, counted no
// errors, and the .ex4 is there. An exit code is not consulted — MetaEditor
// under Wine returns the same one either way.
export function compileSucceeded(parsed, ex4Exists) {
  return Boolean(ex4Exists) && parsed.complete && parsed.errors === 0
}
