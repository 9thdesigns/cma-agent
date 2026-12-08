// The mt.* commands: the settings-file builder, the path guard, the compile
// log reader and the mock terminal's compile — plus the two places the
// commands are wired in (the job dispatch, and a MetaTrader cloud machine
// that has no coding CLI).
//
// Nothing here starts Wine, MetaTrader or a download. The one test that
// goes through a real driver hands it a fake program runner.
//
// Run with: node --test test/mt_commands.test.js

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// config.js reads CMA_AGENT_HOME when it is imported, so the sandbox exists
// first: nothing here may look at a real companion directory.
process.env.CMA_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-mt-home-"))

const { buildIni, IniRefused } = await import("../src/mt/ini.js")
const { PathRefused, resolveInside } = await import("../src/mt/paths.js")
const { decodeLog, parseCompileLog, compileSucceeded } = await import("../src/mt/compile_log.js")
const { capText } = await import("../src/mt/output.js")
const { driverName, getDriver } = await import("../src/mt/driver.js")
const { MT_COMMANDS } = await import("../src/mt/commands.js")
const { COMMANDS } = await import("../src/repos.js")
const { needsDisk } = await import("../src/runner.js")
const { runsWithoutCli } = await import("../src/hosted_status.js")

const sandbox = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `cma-mt-${name}-`))
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])
const mock = (root) => ({ env: { CMA_MT_DRIVER: "mock" }, root, hosted: false })

const GOOD_EA = [
  "#property strict",
  "#include <cma_guard.mqh>",
  "// a brace in a comment { and in a string below",
  'string Note = "}{";',
  "int OnInit() { return(INIT_SUCCEEDED); }",
  "void OnTick() { if (Bid > 0) { Comment(Note); } }",
  ""
].join("\n")

test("the settings file is plain ASCII lines, and nothing can smuggle a second line in", () => {
  const ini = buildIni({
    "": { TestExpert: "Plan12", TestPeriod: "M15", TestModel: 0 },
    Common: { Login: 1234567, Server: "MetaQuotes-Demo", ExpertsEnable: true, Skipped: null }
  })
  assert.equal(ini, "TestExpert=Plan12\r\nTestPeriod=M15\r\nTestModel=0\r\n[Common]\r\nLogin=1234567\r\nServer=MetaQuotes-Demo\r\nExpertsEnable=true\r\n")
  assert.equal(Buffer.from(ini, "ascii").toString("ascii"), ini)

  assert.throws(() => buildIni({ Common: { Server: "Demo\nPassword=hunter2" } }), IniRefused)
  assert.throws(() => buildIni({ Common: { Server: "Demo\rExpert=x" } }), IniRefused)
  assert.throws(() => buildIni({ Common: { Server: "Démo" } }), IniRefused)
  assert.throws(() => buildIni({ Common: { Symbol: "EURUSD\u0000" } }), IniRefused)
  assert.throws(() => buildIni({ Common: { "Login\nPassword": "1" } }), IniRefused)
  assert.throws(() => buildIni({ "Common]\n[Other": { Login: 1 } }), IniRefused)
  assert.throws(() => buildIni({ Common: { Lots: Number.NaN } }), IniRefused)

  // A refusal never repeats the value: it may be a password.
  try {
    buildIni({ Common: { Password: "sécret\nx" } })
    assert.fail("expected a refusal")
  } catch (error) {
    assert.ok(!error.message.includes("cret"))
  }
})

test("a path can only ever land inside the data folder", () => {
  const base = sandbox("paths")
  const outside = sandbox("outside")
  fs.mkdirSync(path.join(base, "MQL4", "Experts"), { recursive: true })

  assert.equal(resolveInside(base, "MQL4/Experts/Plan.mq4"), path.join(base, "MQL4", "Experts", "Plan.mq4"))
  // MT4's own spelling of the same file.
  assert.equal(resolveInside(base, "MQL4\\Experts\\Plan.mq4"), path.join(base, "MQL4", "Experts", "Plan.mq4"))
  // Folders that do not exist yet are fine; mt.write makes them.
  assert.equal(resolveInside(base, "MQL4/Files/cma/limits.txt"), path.join(base, "MQL4", "Files", "cma", "limits.txt"))

  for (const bad of [
    "../outside.mq4", "MQL4/../../outside.mq4", "MQL4\\..\\..\\outside.mq4", "MQL4/Experts/..",
    "/etc/passwd", "\\\\server\\share\\a.mq4", "C:\\Windows\\a.mq4", "c:a.mq4", "~/a.mq4",
    "MQL4/Experts/a.mq4:stream", "MQL4/Experts/a\u0000.mq4", "", ".", 42, null
  ]) {
    assert.throws(() => resolveInside(base, bad), PathRefused, `expected ${JSON.stringify(bad)} to be refused`)
  }

  // A link inside the folder that points out of it: refused whether the
  // file behind it exists or not, and whether the link is a folder or the
  // file itself.
  fs.symlinkSync(outside, path.join(base, "MQL4", "Linked"))
  fs.writeFileSync(path.join(outside, "secret.txt"), "x")
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(base, "MQL4", "Experts", "link.txt"))
  assert.throws(() => resolveInside(base, "MQL4/Linked/new.mq4"), PathRefused)
  assert.throws(() => resolveInside(base, "MQL4/Linked/deeper/new.mq4"), PathRefused)
  assert.throws(() => resolveInside(base, "MQL4/Experts/link.txt"), PathRefused)

  // And a folder that is not there at all is "not installed", not a crash.
  assert.throws(() => resolveInside(path.join(base, "missing"), "a.mq4"), PathRefused)
})

test("a UTF-16LE compile log is decoded and its errors come out with file and line", () => {
  const text = [
    "MQL4\\Experts\\ICT_OTE_EA.mq4 : information: compiling 'ICT_OTE_EA.mq4'",
    "C:\\Program Files (x86)\\MetaTrader 4\\MQL4\\Include\\cma_guard.mqh(7,3) : warning 181: implicit conversion from 'number' to 'string'",
    "ICT_OTE_EA.mq4(212,14) : error 149: 'legHigh' - undeclared identifier",
    "ICT_OTE_EA.mq4(230,1) : error 1: '}' - unexpected end of program",
    "Result: 2 error(s), 1 warning(s)",
    ""
  ].join("\r\n")

  // Read as UTF-8 this log matches nothing, which is the bug being avoided.
  assert.equal(parseCompileLog(utf16(text).toString("utf8")).messages.length, 0)

  for (const bytes of [utf16(text), Buffer.from(text, "utf16le"), Buffer.from(text, "utf8")]) {
    const parsed = parseCompileLog(bytes)
    assert.equal(parsed.errors, 2)
    assert.equal(parsed.warnings, 1)
    assert.equal(parsed.complete, true)
    assert.deepEqual(parsed.messages[0], {
      severity: "warning", file: "cma_guard.mqh", line: 7, column: 3, code: 181,
      message: "implicit conversion from 'number' to 'string'"
    })
    assert.deepEqual(parsed.messages[1], {
      severity: "error", file: "ICT_OTE_EA.mq4", line: 212, column: 14, code: 149,
      message: "'legHigh' - undeclared identifier"
    })
    assert.equal(compileSucceeded(parsed, true), false)
  }

  // The guide's build ends its log "0 errors, 0 warnings".
  const clean = parseCompileLog(utf16("ICT_OTE_EA.mq4 : information: compiling 'ICT_OTE_EA.mq4'\r\n0 errors, 0 warnings\r\n"))
  assert.deepEqual([clean.errors, clean.warnings, clean.complete], [0, 0, true])
  assert.equal(compileSucceeded(clean, true), true)
  // No .ex4, no success — whatever the log says.
  assert.equal(compileSucceeded(clean, false), false)
  // A log with no total is a compiler that never finished.
  assert.equal(compileSucceeded(parseCompileLog(utf16("compiling\r\n")), true), false)
  assert.equal(compileSucceeded(parseCompileLog(Buffer.alloc(0)), true), false)
  assert.equal(decodeLog(utf16("0 errors")), "0 errors")

  const long = capText("a".repeat(50_000), 1000)
  assert.ok(long.length < 1100)
  assert.match(long, /49000 characters left out/)
})

test("the mock terminal compiles a well-formed EA and writes a fake .ex4 beside it", async () => {
  const overrides = mock(sandbox("mock"))

  await assert.rejects(MT_COMMANDS["mt.write"]({ path: "MQL4/Experts/Plan.mq4", content: GOOD_EA }, overrides), /not installed/)

  const installed = await MT_COMMANDS["mt.install"]({}, overrides)
  assert.deepEqual([installed.installed, installed.driver, installed.mock, installed.copies], [true, "mock", true, ["trade", "tester"]])

  const written = await MT_COMMANDS["mt.write"]({ path: "MQL4\\Experts\\Plan.mq4", content: GOOD_EA }, overrides)
  assert.deepEqual([written.path, written.bytes, written.mock], ["MQL4/Experts/Plan.mq4", Buffer.byteLength(GOOD_EA), true])

  const first = await MT_COMMANDS["mt.compile"]({ path: "MQL4/Experts/Plan.mq4" }, overrides)
  assert.deepEqual(
    [first.ok, first.errors, first.warnings, first.ex4, first.timed_out, first.driver, first.mock],
    [true, 0, 0, "MQL4/Experts/Plan.ex4", false, "mock", true]
  )
  assert.match(first.log, /Result: 0 error\(s\), 0 warning\(s\)/)

  // Deterministic: the same source gives the same bytes and the same answer.
  const ex4 = path.join(overrides.root, "mock", "trade", "MQL4", "Experts", "Plan.ex4")
  const bytes = fs.readFileSync(ex4)
  assert.deepEqual(await MT_COMMANDS["mt.compile"]({ path: "MQL4/Experts/Plan.mq4" }, overrides), first)
  assert.deepEqual(fs.readFileSync(ex4), bytes)

  const status = await MT_COMMANDS["mt.status"]({}, overrides)
  assert.equal(status.installed, true)
  assert.deepEqual(status.copies.trade.experts, ["Plan.ex4", "Plan.mq4"])
  assert.deepEqual(status.copies.tester.experts, [])
  // Where the folder sits on the disk is not sent back.
  assert.ok(!JSON.stringify(status).includes(overrides.root))
})

test("the mock terminal refuses what it should, with a MetaEditor-style log", async () => {
  const overrides = mock(sandbox("mock-bad"))
  await MT_COMMANDS["mt.install"]({}, overrides)
  const compile = async (name, content) => {
    await MT_COMMANDS["mt.write"]({ path: `MQL4/Experts/${name}.mq4`, content }, overrides)
    return MT_COMMANDS["mt.compile"]({ path: `MQL4/Experts/${name}.mq4` }, overrides)
  }

  const bad = await compile("Bad", [
    "#include <stdlib.mqh>",
    "#include <cma_stats.mqh>",
    "int OnInit() {",
    "  return(0);",
    "void OnTick() { } }",
    "}",
    ""
  ].join("\n"))
  assert.equal(bad.ok, false)
  assert.equal(bad.ex4, null)
  assert.equal(bad.errors, 3)
  assert.deepEqual(bad.messages.map((m) => [m.file, m.line, m.column, m.code]), [
    ["Bad.mq4", 1, 1, 9001], ["Bad.mq4", 1, 1, 9002], ["Bad.mq4", 6, 1, 9003]
  ])
  assert.match(bad.log, /^Bad\.mq4\(1,1\) : error 9002: 'stdlib\.mqh' - only cma_\*\.mqh files can be included$/m)
  assert.match(bad.log, /Result: 3 error\(s\), 0 warning\(s\)/)
  assert.ok(!fs.existsSync(path.join(overrides.root, "mock", "trade", "MQL4", "Experts", "Bad.ex4")))

  const open = await compile("Open", "#property strict\nvoid OnTick() {\n  if (Bid > 0) {\n}\n")
  assert.deepEqual(open.messages.map((m) => [m.line, m.column, m.code]), [[2, 15, 9003]])

  // A `#property strict` that is only in a comment does not count.
  assert.equal((await compile("Commented", "// #property strict\nvoid OnTick() { }\n")).errors, 1)

  // Fixing the source makes it compile; breaking it again leaves the last
  // good .ex4 but still answers "no".
  assert.equal((await compile("Bad", GOOD_EA)).ok, true)
  const again = await compile("Bad", "void OnTick() { }\n")
  assert.deepEqual([again.ok, again.ex4, again.errors], [false, null, 1])

  // Only sources compile, only text is written, and never outside the folder.
  await assert.rejects(MT_COMMANDS["mt.compile"]({ path: "MQL4/Experts/Missing.mq4" }, overrides), /Write it first/)
  await assert.rejects(MT_COMMANDS["mt.compile"]({ path: "MQL4/Experts/Bad.log" }, overrides), /Only an \.mq4/)
  await assert.rejects(MT_COMMANDS["mt.compile"]({ path: "../../Bad.mq4" }, overrides), PathRefused)
  await assert.rejects(MT_COMMANDS["mt.write"]({ path: "MQL4/Libraries/evil.dll", content: "x" }, overrides), PathRefused)
  await assert.rejects(MT_COMMANDS["mt.write"]({ path: "MQL4/Experts/Plan.ex4", content: "x" }, overrides), PathRefused)
  await assert.rejects(MT_COMMANDS["mt.write"]({ path: "../escape.txt", content: "x" }, overrides), PathRefused)
  await assert.rejects(MT_COMMANDS["mt.write"]({ path: "MQL4/Experts/a.mq4", content: "x", copy: "elsewhere" }, overrides), /copy must be one of/)
  assert.ok(!fs.existsSync(path.join(overrides.root, "mock", "escape.txt")))
})

test("the driver is mock when asked, native on Windows, Wine everywhere else", () => {
  assert.equal(driverName({ env: {}, platform: "win32" }), "native")
  assert.equal(driverName({ env: {}, platform: "linux" }), "wine")
  assert.equal(driverName({ env: {}, platform: "darwin" }), "wine")
  for (const platform of ["win32", "linux", "darwin"]) {
    assert.equal(driverName({ env: { CMA_MT_DRIVER: " Mock " }, platform }), "mock")
  }
  assert.equal(driverName({ env: { CMA_MT_DRIVER: "wine" }, platform: "linux" }), "wine")
  // A typo is refused, never read as a real terminal.
  assert.throws(() => driverName({ env: { CMA_MT_DRIVER: "mok" }, platform: "linux" }), /must be one of/)
  assert.throws(() => driverName({ env: { CMA_MT_DRIVER: "native" }, platform: "darwin" }), /only runs on Windows/)
})

test("the Wine driver on a Mac compiles the guide's way, on a 90 second clock, and installs nothing in a test", async () => {
  const home = sandbox("mac-home")
  const root = sandbox("mac-root")
  const prefix = path.join(home, "Library", "Application Support", "net.metaquotes.wine.metatrader4")
  const mt4 = path.join(prefix, "drive_c", "Program Files (x86)", "MetaTrader 4")
  fs.mkdirSync(path.join(mt4, "MQL4", "Experts"), { recursive: true })
  for (const exe of ["terminal.exe", "metaeditor.exe"]) fs.writeFileSync(path.join(mt4, exe), "")
  fs.writeFileSync(path.join(mt4, "MQL4", "Experts", "ICT_OTE_EA.mq4"), GOOD_EA)
  // Last time's log must not answer for this run.
  fs.writeFileSync(path.join(mt4, "MQL4", "Experts", "ICT_OTE_EA.log"), utf16("0 errors, 0 warnings\r\n"))

  const calls = []
  let behave = () => {}
  const overrides = {
    env: { PATH: "" }, platform: "darwin", home, root, hosted: false,
    run: async (command, args, options) => {
      calls.push({ command, args, options })
      return behave() || { code: 0, output: "", timedOut: false, spawnError: null }
    },
    fetchImpl: async () => { throw new Error("a test must never download") }
  }
  const driver = getDriver(overrides)
  assert.deepEqual([driver.name, driver.mock], ["wine", false])

  // The MT4 already on the machine is found and used where it stands.
  assert.deepEqual(await driver.install({ installer_url: "https://download.mql5.com/cdn/web/mt4setup.exe" }), {
    installed: true, source: "existing", copies: ["trade"]
  })
  assert.equal(calls.length, 0)

  // MetaEditor "runs" and writes nothing: no log means no success.
  const silent = await driver.compile({ path: "MQL4/Experts/ICT_OTE_EA.mq4" })
  assert.deepEqual([silent.ok, silent.errors, silent.timed_out], [false, 0, false])
  const call = calls[0]
  assert.equal(call.command, "/Applications/MetaTrader 4.app/Contents/SharedSupport/wine/bin/wine64")
  assert.deepEqual(call.args, ["metaeditor.exe", "/compile:MQL4\\Experts\\ICT_OTE_EA.mq4", "/log:MQL4\\Experts\\ICT_OTE_EA.log"])
  assert.equal(call.options.cwd, mt4)
  assert.equal(call.options.env.WINEPREFIX, prefix)
  assert.equal(call.options.timeoutMs, 90_000)

  // It writes a clean log and an .ex4: success.
  behave = () => {
    fs.writeFileSync(path.join(mt4, "MQL4", "Experts", "ICT_OTE_EA.log"), utf16("0 errors, 0 warnings\r\n"))
    fs.writeFileSync(path.join(mt4, "MQL4", "Experts", "ICT_OTE_EA.ex4"), "ex4")
  }
  const good = await driver.compile({ path: "MQL4/Experts/ICT_OTE_EA.mq4" })
  assert.deepEqual([good.ok, good.ex4], [true, "MQL4/Experts/ICT_OTE_EA.ex4"])

  // It hangs: stopped at the clock and reported, even with an old .ex4 there.
  behave = () => ({ code: null, output: "", timedOut: true, spawnError: null })
  const hung = await driver.compile({ path: "MQL4/Experts/ICT_OTE_EA.mq4" })
  assert.deepEqual([hung.ok, hung.timed_out, hung.ex4], [false, true, null])
  assert.match(hung.detail, /90 seconds/)

  // No MT4 and no installer named: a plain sentence, and still no download.
  const bare = getDriver({ ...overrides, home: sandbox("bare-home") })
  await assert.rejects(bare.install({}), /was not found on this machine/)
  await assert.rejects(bare.install({ installer_url: "https://example.com/setup.exe" }), /only downloads MetaTrader from MetaQuotes/)
  await assert.rejects(bare.install({ installer_url: "http://download.mql5.com/mt4setup.exe" }), /https/)
  await assert.rejects(bare.install({ installer_path: "/tmp/anything.exe" }), /may run it/)
  await assert.rejects(bare.write({ path: "MQL4/Experts/a.mq4", content: "x" }), /not installed/)
})

test("the four kinds are in the job dispatch, and a MetaTrader machine needs no coding CLI", () => {
  for (const kind of ["mt.install", "mt.status", "mt.write", "mt.compile"]) {
    assert.equal(typeof COMMANDS[kind], "function", kind)
  }
  assert.deepEqual(Object.keys(MT_COMMANDS).filter((kind) => !(kind in COMMANDS)), [])
  // Writing commands wait for disk room; a look at the terminal never does.
  assert.equal(needsDisk("mt.write"), true)
  assert.equal(needsDisk("mt.status"), false)

  const before = { hosted: process.env.CMA_HOSTED, runtime: process.env.CMA_HOSTED_RUNTIME }
  try {
    process.env.CMA_HOSTED = "1"
    process.env.CMA_HOSTED_RUNTIME = "metatrader"
    assert.equal(runsWithoutCli(), true)
    process.env.CMA_HOSTED_RUNTIME = "claude_code"
    assert.equal(runsWithoutCli(), false)
    // On a paired computer the name means nothing.
    process.env.CMA_HOSTED = ""
    process.env.CMA_HOSTED_RUNTIME = "metatrader"
    assert.equal(runsWithoutCli(), false)
  } finally {
    for (const [name, value] of [["CMA_HOSTED", before.hosted], ["CMA_HOSTED_RUNTIME", before.runtime]]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
