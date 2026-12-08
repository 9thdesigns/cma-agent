// Where MetaTrader 4 lives on this machine.
//
// Two "copies" of the terminal, as docs/mt4-spikes.md has it: `trade` runs
// the plans, `tester` runs backtests (a backtest shuts its terminal down, so
// it must never be the one that trades). Each copy has an install folder
// (terminal.exe, metaeditor.exe) and a data folder (MQL4/, tester/, logs/);
// for a portable copy they are the same folder.
//
// UNVERIFIED on a real terminal — the spike has not been run. The macOS
// paths are the ones in docs/mt4/ict-ote-build-guide.md section 4; the rest
// are MetaQuotes' standard locations.

import fs from "node:fs"
import path from "node:path"

export const COPIES = ["trade", "tester"]
export const TERMINAL_EXE = "terminal.exe"
export const METAEDITOR_EXE = "metaeditor.exe"

export const MAC_WINEPREFIX_PARTS = ["Library", "Application Support", "net.metaquotes.wine.metatrader4"]
export const MAC_WINE64 = "/Applications/MetaTrader 4.app/Contents/SharedSupport/wine/bin/wine64"
const PROGRAM_FILES = ["Program Files (x86)", "Program Files"]
const DEFAULT_FOLDER = "MetaTrader 4"

// Everything CMA itself puts on the machine for MetaTrader sits under one
// root: on a cloud machine the volume (/data survives a restart; nothing
// else does), on a paired computer the companion's own folder.
export function mtRoot({ env, hosted, agentHome }) {
  if (env.CMA_MT_HOME) return path.resolve(env.CMA_MT_HOME)
  return hosted ? "/data/mt4" : path.join(agentHome, "mt4")
}

export function isTerminalDir(dir) {
  try {
    return fs.statSync(path.join(dir, TERMINAL_EXE)).isFile()
  } catch {
    return false
  }
}

// A broker's installer names the folder after the broker ("Coinexx MT4
// Terminal"), so every folder under Program Files that holds a terminal.exe
// and a metaeditor.exe counts. The stock name wins when it is there; after
// that the order is alphabetical, so the answer is the same every time.
export function terminalDirsUnder(programFiles) {
  let names
  try {
    names = fs.readdirSync(programFiles)
  } catch {
    return []
  }
  return names
    .filter((name) => isTerminalDir(path.join(programFiles, name)) && fs.existsSync(path.join(programFiles, name, METAEDITOR_EXE)))
    .sort((a, b) => (b === DEFAULT_FOLDER) - (a === DEFAULT_FOLDER) || a.localeCompare(b))
    .map((name) => path.join(programFiles, name))
}

export function macWinePrefix(env, home) {
  return env.WINEPREFIX || path.join(home, ...MAC_WINEPREFIX_PARTS)
}

// The Wine prefixes a terminal the person installed themselves may be in.
export function winePrefixCandidates({ env, platform, home }) {
  if (platform === "darwin") return [macWinePrefix(env, home)]
  // MetaQuotes' own Linux install script uses ~/.mt4; ~/.wine is Wine's default.
  return [env.WINEPREFIX, path.join(home, ".mt4"), path.join(home, ".wine")].filter(Boolean)
}

// An MT4 the person already has under Wine: { prefix, installDir } or null.
// CMA_MT_INSTALL_DIR, set on the machine by its owner, overrides the search.
export function findWineInstall({ env, platform, home }) {
  for (const prefix of winePrefixCandidates({ env, platform, home })) {
    if (env.CMA_MT_INSTALL_DIR && isTerminalDir(env.CMA_MT_INSTALL_DIR)) {
      return { prefix, installDir: path.resolve(env.CMA_MT_INSTALL_DIR) }
    }
    for (const folder of PROGRAM_FILES) {
      const [installDir] = terminalDirsUnder(path.join(prefix, "drive_c", folder))
      if (installDir) return { prefix, installDir }
    }
  }
  return null
}

// On Windows a normal install keeps its data away from Program Files, under
// %APPDATA%\MetaQuotes\Terminal\<id>, and says which install it belongs to
// in origin.txt (UTF-16LE). No match means the install keeps its data beside
// itself.
export function nativeDataDir(installDir, env) {
  const terminals = env.APPDATA ? path.join(env.APPDATA, "MetaQuotes", "Terminal") : null
  if (!terminals) return installDir
  let ids
  try {
    ids = fs.readdirSync(terminals)
  } catch {
    return installDir
  }
  const wanted = path.resolve(installDir).toLowerCase()
  for (const id of ids.sort()) {
    try {
      const origin = fs.readFileSync(path.join(terminals, id, "origin.txt")).toString("utf16le").replace(/^﻿/, "").trim()
      if (path.resolve(origin).toLowerCase() === wanted) return path.join(terminals, id)
    } catch {
      // Not a terminal's folder.
    }
  }
  return installDir
}

export function findNativeInstall({ env }) {
  if (env.CMA_MT_INSTALL_DIR && isTerminalDir(env.CMA_MT_INSTALL_DIR)) return path.resolve(env.CMA_MT_INSTALL_DIR)
  for (const base of [env["ProgramFiles(x86)"], env.ProgramFiles].filter(Boolean)) {
    const [installDir] = terminalDirsUnder(base)
    if (installDir) return installDir
  }
  return null
}

export function copyName(value, fallback = "trade") {
  const name = value === undefined || value === null || value === "" ? fallback : String(value)
  if (!COPIES.includes(name)) throw new Error(`MetaTrader copy must be one of: ${COPIES.join(", ")}.`)
  return name
}
