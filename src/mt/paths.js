// The path guard for every mt.* command.
//
// The server names files by a path relative to the terminal's data folder
// ("MQL4/Experts/Plan12.mq4"). Nothing it sends may reach outside that
// folder: not with "..", not with an absolute path, not with a drive letter,
// and not through a symlink that already sits inside the folder and points
// somewhere else. Us being sent a path is a request, not permission.

import fs from "node:fs"
import path from "node:path"

const MAX_PATH_CHARS = 240

export class PathRefused extends Error {}

// "MQL4\\Experts\\a.mq4" and "MQL4/Experts/a.mq4" are the same file to MT4,
// so both separators split. Returns the clean segments or throws.
export function safeSegments(relative) {
  if (typeof relative !== "string" || relative.trim() === "") throw new PathRefused("A file path is needed.")
  if (relative.length > MAX_PATH_CHARS) throw new PathRefused("That file path is too long.")
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(relative)) throw new PathRefused("That file path has characters a file name cannot have.")
  if (/^[\\/]/.test(relative) || /^[A-Za-z]:/.test(relative) || relative.startsWith("~")) {
    throw new PathRefused("Only paths inside the MetaTrader data folder are allowed, not absolute ones.")
  }

  const segments = relative.split(/[\\/]+/).filter((part) => part !== "" && part !== ".")
  if (segments.length === 0) throw new PathRefused("A file path is needed.")
  for (const part of segments) {
    if (part === "..") throw new PathRefused('Paths with ".." are not allowed.')
    // A colon is a drive letter or an NTFS stream; the rest are not legal in
    // a Windows file name, and the terminal is a Windows program everywhere.
    if (/[:*?"<>|]/.test(part) || /[. ]$/.test(part)) {
      throw new PathRefused("That file path has characters a file name cannot have.")
    }
  }
  return segments
}

// The deepest part of `target` that exists, fully resolved. What is not
// there yet cannot be a symlink, so checking this is checking the whole path.
function realExistingAncestor(target) {
  let current = target
  for (;;) {
    try {
      return fs.realpathSync(current)
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
      const parent = path.dirname(current)
      if (parent === current) return current
      current = parent
    }
  }
}

function inside(base, target) {
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

// The absolute path of `relative` under `baseDir`, or a PathRefused.
export function resolveInside(baseDir, relative) {
  if (!baseDir) throw new PathRefused("MetaTrader is not installed on this machine yet.")
  const segments = safeSegments(relative)
  const base = path.resolve(baseDir)
  const target = path.resolve(base, ...segments)
  if (!inside(base, target) || target === base) {
    throw new PathRefused("Only paths inside the MetaTrader data folder are allowed.")
  }

  let realBase
  try {
    realBase = fs.realpathSync(base)
  } catch {
    throw new PathRefused("MetaTrader is not installed on this machine yet.")
  }
  if (!inside(realBase, realExistingAncestor(target))) {
    throw new PathRefused("That path leaves the MetaTrader data folder through a link.")
  }
  return target
}

// The same file as MT4 itself writes it: backslashes, relative to the folder.
export function windowsRelative(baseDir, absolute) {
  return path.relative(path.resolve(baseDir), absolute).split(path.sep).join("\\")
}

// And as the server reads it back: forward slashes.
export function portableRelative(baseDir, absolute) {
  return path.relative(path.resolve(baseDir), absolute).split(path.sep).join("/")
}
