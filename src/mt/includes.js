// The header files CMA ships for its EAs (agent/mt/mql4/cma_*.mqh), put
// where MetaEditor looks for `#include <cma_stats.mqh>`: the copy's
// MQL4/Include folder.
//
// They come from this companion's own package and from nowhere else, and
// they are laid down again before every compile: an EA is always built
// against the headers of the companion that built it, not against whatever
// an older run left in the folder.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const MQL4_SOURCE_DIR = fileURLToPath(new URL("../../mt/mql4/", import.meta.url))
const SHIPPED = /^cma_[A-Za-z0-9_]*\.mqh$/

// Returns the names now in place. A file that is already the same is left
// alone, so a compile does not touch what a running terminal has open.
export function syncIncludes(dataDir, { sourceDir = MQL4_SOURCE_DIR } = {}) {
  let names
  try {
    names = fs.readdirSync(sourceDir).filter((name) => SHIPPED.test(name)).sort()
  } catch {
    return []
  }
  const includeDir = path.join(dataDir, "MQL4", "Include")
  fs.mkdirSync(includeDir, { recursive: true })
  for (const name of names) {
    const wanted = fs.readFileSync(path.join(sourceDir, name))
    const target = path.join(includeDir, name)
    let current = null
    try {
      current = fs.readFileSync(target)
    } catch {
      // Not there yet.
    }
    if (!current || !current.equals(wanted)) fs.writeFileSync(target, wanted)
  }
  return names
}
