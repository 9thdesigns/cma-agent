// One job at a time per login, for the CLIs that refresh their own token.
//
// Codex keeps a ChatGPT sign-in as an access token plus a single-use refresh
// token in CODEX_HOME/auth.json. Two runs on the same login that both find
// the access token expired both refresh it; the second refresh presents a
// token the first one already spent, the vendor answers
// `refresh_token_reused`, and the login is signed out. The companion takes
// several jobs at once (see runner.js), so on one login this was a race any
// busy machine would eventually lose.
//
// So a runtime that declares `oneJobPerProfile` runs its jobs on a login one
// after another. A job that finds the login busy waits its turn, says so in
// plain words, and gives up after a ceiling rather than queueing forever.
// Different logins never wait on each other.

export const PROFILE_WAIT_TIMEOUT_MS = 10 * 60 * 1000

// key → the promise the next job on that login must wait for.
const tails = new Map()

export function profileLockKey(runtime, slug) {
  return `${runtime?.id || "unknown"}:${slug || ""}`
}

export function isProfileBusy(key) {
  return tails.has(key)
}

// Runs `fn` once every earlier job on `key` has finished. `onWait` is called
// once, before waiting, when the login is busy. Rejects with a plain error
// after `timeoutMs` without running `fn`; the jobs ahead are left alone.
// `abort` is a promise that settles if the job is stopped while it waits (the
// server cancelled it); its value is the error thrown.
export async function withProfileLock(key, fn, { timeoutMs = PROFILE_WAIT_TIMEOUT_MS, onWait, abort } = {}) {
  const ahead = tails.get(key)
  let release
  const mine = new Promise((resolve) => { release = resolve })
  // The next job waits for this one, and through it for everything ahead.
  const tail = (ahead || Promise.resolve()).then(() => mine)
  tails.set(key, tail)

  const done = () => {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }

  if (ahead) {
    if (onWait) {
      try { onWait() } catch { /* a status line must never stop the job */ }
    }
    let timer
    const outcome = await Promise.race([
      ahead.then(() => "ready"),
      new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs) }),
      ...(abort ? [Promise.resolve(abort).then((error) => ({ error }))] : [])
    ])
    clearTimeout(timer)
    if (outcome !== "ready") {
      // Our slot still has to open for whoever queued behind us, but only
      // once the jobs ahead are done — never early.
      ahead.then(done)
      if (outcome?.error) throw outcome.error
      throw new Error(
        `Another job was still using this login after ${Math.round(timeoutMs / 60000)} min, so this one ` +
        "was not started. Running both at once would sign the login out; try again once the other job finishes."
      )
    }
  }

  try {
    return await fn()
  } finally {
    done()
  }
}
