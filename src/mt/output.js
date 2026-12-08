// Everything an mt.* command sends back is capped. A compile log or a state
// file is read by a person on a card or by the bot in a turn; neither wants a
// megabyte, and a job result is a database row.

export const MAX_OUTPUT_CHARS = 16_000
export const MAX_LIST_ITEMS = 200

// Keeps the start and the end — a compiler's first error and its final count
// are the two parts worth reading — and says how much went missing between.
export function capText(text, max = MAX_OUTPUT_CHARS) {
  const value = String(text ?? "")
  if (value.length <= max) return value
  const head = Math.ceil(max * 0.6)
  const tail = max - head
  const cut = value.length - head - tail
  return `${value.slice(0, head)}\n… ${cut} characters left out …\n${tail > 0 ? value.slice(-tail) : ""}`
}

export function capList(list, max = MAX_LIST_ITEMS) {
  const items = Array.isArray(list) ? list : []
  return { items: items.slice(0, max), total: items.length, truncated: items.length > max }
}
