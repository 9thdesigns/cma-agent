import { serverUrl } from "./config.js"

// Rate-limit terminal noise: one line per job per 30s even when every heartbeat fails.
const lastLoggedAt = new Map()

export function logProgressFailure(jobId, error, log) {
  const now = Date.now()
  const last = lastLoggedAt.get(jobId) || 0
  if (now - last < 30_000) return
  lastLoggedAt.set(jobId, now)

  let host = serverUrl()
  try {
    host = new URL(host).host
  } catch {
    // keep the raw server string
  }

  let status = "network"
  if (error?.status) {
    status = String(error.status)
  } else if (error?.name === "AbortError") {
    status = "timeout"
  }

  const detail = error?.message || String(error)
  log(`! Job progress heartbeat failed (job=${jobId}, host=${host}, status=${status}): ${detail}`)
}
