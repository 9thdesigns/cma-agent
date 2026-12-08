// What every driver does the same way: write a file into the data folder,
// list what is in it, and turn a compile log into the command's answer.
// The drivers differ in where the folder is and how a program is started,
// and in nothing the server can see.

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { compileSucceeded, parseCompileLog } from "../compile_log.js"
import { capList, capText } from "../output.js"
import { PathRefused, portableRelative, resolveInside } from "../paths.js"

export const MAX_WRITE_BYTES = 1024 * 1024
export const BRIDGE_DIR = "MQL4/Files/cma"

// Text the terminal reads: sources, inputs, settings, the bridge's files.
// Nothing executable — an .ex4 only ever comes out of a compile on this
// machine, and a .dll or .exe never comes from the server at all.
const WRITABLE = new Set([".mq4", ".mqh", ".set", ".ini", ".chr", ".tpl", ".txt", ".csv", ".json"])
// A source file name MetaEditor's command line takes without quoting games.
const COMPILABLE = /^[A-Za-z0-9_.-]+$/

export function writeFile(dataDir, params = {}) {
  const target = resolveInside(dataDir, params.path)
  if (!WRITABLE.has(path.extname(target).toLowerCase())) {
    throw new PathRefused(`Only these kinds of file can be written: ${[...WRITABLE].join(" ")}.`)
  }
  if (typeof params.content !== "string") throw new Error("The file's content is needed.")
  const encoding = params.encoding === "base64" ? "base64" : "utf8"
  const bytes = Buffer.from(params.content, encoding)
  if (bytes.length > MAX_WRITE_BYTES) throw new Error("That file is too big (1 MB at most).")

  fs.mkdirSync(path.dirname(target), { recursive: true })
  // Written beside the target and renamed over it, so a terminal reading the
  // file (limits.txt, every minute) never sees half of it.
  const scratch = `${target}.cma-tmp`
  fs.writeFileSync(scratch, bytes, { mode: 0o600 })
  fs.renameSync(scratch, target)
  return {
    path: portableRelative(dataDir, target),
    bytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex")
  }
}

// The source a compile was asked for, checked: inside the folder, an .mq4,
// there, and named plainly.
export function compileTarget(dataDir, params = {}) {
  const source = resolveInside(dataDir, params.path)
  if (path.extname(source).toLowerCase() !== ".mq4") throw new PathRefused("Only an .mq4 file can be compiled.")
  if (!portableRelative(dataDir, source).split("/").every((part) => COMPILABLE.test(part))) {
    throw new PathRefused("A file to compile may only have letters, digits, dots, dashes and underscores in its name.")
  }
  if (!fs.existsSync(source)) throw new Error("That file is not on the machine. Write it first.")
  const stem = source.slice(0, -path.extname(source).length)
  return { source, log: `${stem}.log`, ex4: `${stem}.ex4` }
}

// The command's answer, the same shape from every driver. A source that
// does not compile is an answer, not a failure of the command: the errors
// are what the caller asked for.
export function compileAnswer(dataDir, target, { timedOut = false, detail = null } = {}) {
  let parsed = parseCompileLog("")
  try {
    parsed = parseCompileLog(fs.readFileSync(target.log))
  } catch {
    // No log: the compiler never got as far as writing one.
  }
  const ex4Exists = fs.existsSync(target.ex4)
  const ok = !timedOut && compileSucceeded(parsed, ex4Exists)
  return {
    ok,
    errors: parsed.errors,
    warnings: parsed.warnings,
    messages: parsed.messages,
    messages_truncated: parsed.messages_truncated,
    source: portableRelative(dataDir, target.source),
    ex4: ok ? portableRelative(dataDir, target.ex4) : null,
    timed_out: timedOut,
    log: parsed.log,
    detail: detail ? capText(detail, 2000) : null
  }
}

function listFiles(dir, extensions) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && extensions.includes(path.extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

// One copy of the terminal as mt.status reports it. Paths go back relative
// or not at all: where the folder sits on someone's disk is not the
// server's business beyond "it is there".
export function describeCopy(copy) {
  if (!copy) return { installed: false }
  const { dataDir, installDir, portable, existing } = copy
  const experts = capList(listFiles(path.join(dataDir, "MQL4", "Experts"), [".mq4", ".ex4"]))
  let state = null
  try {
    state = capText(fs.readFileSync(path.join(dataDir, ...BRIDGE_DIR.split("/"), "state.txt"), "utf8"), 4000)
  } catch {
    // No bridge has written here yet.
  }
  return {
    installed: true,
    portable: Boolean(portable),
    // True when this is the person's own MT4, used where it stands.
    existing: Boolean(existing),
    terminal: fs.existsSync(path.join(installDir, "terminal.exe")),
    metaeditor: fs.existsSync(path.join(installDir, "metaeditor.exe")),
    experts: experts.items,
    experts_truncated: experts.truncated,
    state
  }
}
