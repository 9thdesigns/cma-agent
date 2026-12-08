// Builds the start-up .ini a terminal is launched with (tester runs, the
// one-time sign-in, single-EA launches).
//
// MT4 reads this file as plain ASCII. A value with a line break in it would
// become a second setting — a symbol name carrying "\nPassword=" must never
// turn into one — so anything that is not a single line of printable ASCII
// is refused here rather than cleaned up: a silently altered setting is a
// different backtest or a different account.

export class IniRefused extends Error {}

const KEY = /^[A-Za-z][A-Za-z0-9_.]*$/
const SECTION = /^[A-Za-z][A-Za-z0-9_. ]*$/
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/

function valueText(key, value) {
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new IniRefused(`The setting ${key} is not a number.`)
    return String(value)
  }
  if (typeof value !== "string") throw new IniRefused(`The setting ${key} must be text, a number or true/false.`)
  if (/[\r\n]/.test(value)) throw new IniRefused(`The setting ${key} has a line break in it.`)
  if (!PRINTABLE_ASCII.test(value)) {
    throw new IniRefused(`The setting ${key} has characters MetaTrader's settings file cannot hold (plain English letters, digits and punctuation only).`)
  }
  return value
}

function lines(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new IniRefused("Settings must be a list of names and values.")
  return Object.entries(settings)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => {
      // The key is never echoed back when it is the problem: it may itself
      // be the smuggled line.
      if (!KEY.test(key)) throw new IniRefused("A setting name may only have letters, digits, dots and underscores.")
      return `${key}=${valueText(key, value)}`
    })
}

// `sections` maps a section name to its settings. The name "" holds settings
// written before any [Section] header, which is how MT4's own flat start-up
// file looks. Returns the file's text; write it with the "ascii" encoding.
export function buildIni(sections) {
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) throw new IniRefused("Settings must be grouped in sections.")
  const out = []
  for (const [name, settings] of Object.entries(sections)) {
    if (name !== "") {
      if (!SECTION.test(name)) throw new IniRefused("A section name may only have letters, digits, dots, spaces and underscores.")
      out.push(`[${name}]`)
    }
    out.push(...lines(settings))
  }
  return out.length ? `${out.join("\r\n")}\r\n` : ""
}
