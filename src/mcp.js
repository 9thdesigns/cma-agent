// An MCP server that hands Claude Code the Configure My AI GitHub connection.
//
// Why this exists rather than a documented `curl`:
//
// A coding turn on this machine runs headless. There is no terminal for anyone
// to answer a permission prompt in, so anything not pre-approved is refused —
// which is exactly what happened when the session was told to POST to the
// operations endpoint: `curl` came back "This command requires approval" and
// the turn ended by asking the user to run the commands themselves. That is
// the same dead end as "press the button", one layer down.
//
// Tools do not have that problem. Claude Code pre-approves an MCP server by
// name, the model calls typed tools instead of composing shell, and the token
// never appears in a command line (so it cannot be echoed into a transcript).
// The result is that a session on this machine opens pull requests the same
// way a session on an API key does — which is the whole point.
//
// The server itself is deliberately dumb: it forwards to the endpoint and
// returns what came back. Every rule about what may be done — protected
// branches, valid branch names, de-duplicating an already-open PR — lives on
// the server, in Code::GithubOps, so the machine cannot be talked out of one.

import { createInterface } from "node:readline"

const PROTOCOL_VERSION = "2024-11-05"

// One entry per operation the server exposes. `name` is what Claude sees
// (as `mcp__cma_github__<name>`); the operation is the same name with its
// first underscore turned back into a dot.
const TOOLS = [
  {
    name: "repo_info",
    description:
      "Which GitHub repository this session ships to, its base branch, this session's working branch, and which branches are protected. Call this first if you are unsure where work should go.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "repo_tree",
    description:
      "List the files of the repository as this app's GitHub connection sees them — for when this session has no checkout of it on this machine (or before one exists). Optional `path` narrows to a directory; `ref` names a branch (defaults to the session's working branch when it exists on the remote, else the base branch). Up to 400 entries per call.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list, relative to the repository root." },
        ref: { type: "string", description: "Branch to read at." }
      }
    }
  },
  {
    name: "repo_read",
    description:
      "Read one file from the repository through this app's GitHub connection — the way to read code when there is no checkout on this machine. Returns up to 400 lines; page with `offset` (1-based line) and `limit`.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the repository root." },
        ref: { type: "string", description: "Branch to read at." },
        offset: { type: "integer", description: "First line to return (1-based)." },
        limit: { type: "integer", description: "How many lines to return (max 400)." }
      },
      required: ["path"]
    }
  },
  {
    name: "repo_search",
    description:
      "Search the repository's code through GitHub and get the matching file paths (default branch only). Use it to find where something lives, then repo_read to read it.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "What to search for — an identifier, a phrase, a path fragment." } },
      required: ["query"]
    }
  },
  {
    name: "branch_list",
    description: "List the branches that exist on the remote.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "branch_create",
    description:
      "Create a branch on the remote, cut from `from` (defaults to the session base branch). Succeeds quietly if it already exists. You do not need this before `local_push` or `pr_open` — both create the branch as they push.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "New branch name." },
        from: { type: "string", description: "Branch to cut it from. Optional." }
      },
      required: ["name"]
    }
  },
  {
    name: "branch_delete",
    description:
      "Delete a branch on the remote. Refuses the repository default branch and this session's base branch.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Branch to delete." } },
      required: ["name"]
    }
  },
  {
    name: "branch_rename",
    description:
      "Rename a branch on the remote. Refuses the repository default branch and this session's base branch.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Current branch name." },
        to: { type: "string", description: "New branch name." }
      },
      required: ["from", "to"]
    }
  },
  {
    name: "local_push",
    description:
      "Commit everything in this checkout's working tree onto a branch and push it. The commit and the push happen on the machine, outside this run, so they are not subject to this run's command permissions — this is how work gets pushed, not `git push`. Nothing to commit is fine: the branch is pushed as it stands.",
    inputSchema: {
      type: "object",
      properties: {
        branch: { type: "string", description: "Branch to push to. Defaults to this session's working branch." },
        message: { type: "string", description: "Commit message. Optional." }
      }
    }
  },
  {
    name: "pr_open",
    description:
      "Ship the work: commit this checkout's working tree onto `head`, push it, and open the pull request — all three, in one call. Do NOT run git yourself first. If a pull request for that branch is already open, its title and body are updated instead of failing. With NO checkout on this machine, pass `files` instead: their full contents are committed onto `head` (created from the base if needed) and the pull request opens.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short imperative title." },
        body: { type: "string", description: "Markdown description." },
        head: { type: "string", description: "Branch to commit, push and open the PR from. Defaults to this session's working branch." },
        base: { type: "string", description: "Branch to merge into. Defaults to the session base branch." },
        draft: { type: "boolean", description: "Open as a draft." },
        files: {
          type: "array",
          description: "Only when this run has no checkout: every file to commit, each with its FULL new content. With a checkout, leave this out — the working tree is what gets committed.",
          items: {
            type: "object",
            properties: { path: { type: "string" }, content: { type: "string" } },
            required: ["path", "content"]
          }
        }
      },
      required: ["title"]
    }
  },
  {
    name: "pr_list",
    description: "List pull requests, newest first.",
    inputSchema: {
      type: "object",
      properties: { state: { type: "string", description: '"open" (default), "closed" or "all".' } }
    }
  },
  {
    name: "pr_get",
    description: "Read one pull request: title, state, head/base branches and URL.",
    inputSchema: {
      type: "object",
      properties: { number: { type: "integer", description: "Pull request number." } },
      required: ["number"]
    }
  },
  {
    name: "pr_update",
    description:
      "Edit a pull request — title, description, base branch — or close/reopen it with `state`. Only the fields you pass are changed.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "integer", description: "Pull request number." },
        title: { type: "string" },
        body: { type: "string" },
        base: { type: "string", description: "New base branch." },
        state: { type: "string", description: '"closed" to close it, "open" to reopen.' },
        draft: { type: "boolean" }
      },
      required: ["number"]
    }
  },
  {
    name: "pr_comment",
    description: "Post a comment on a pull request conversation.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "integer", description: "Pull request number." },
        body: { type: "string", description: "Markdown comment body." }
      },
      required: ["number", "body"]
    }
  },
  {
    name: "deploy_site",
    description:
      "Deploy this session's work to its Configure My AI cloud machine and serve it at a public " +
      "URL — the platform's way to put work live, with or without a repository. With a linked " +
      "repository the machine pulls the branch from GitHub, so push first (local_push or " +
      "pr_open); without one it deploys the files this session wrote (fenced files included), so " +
      "just call it. A site with an index.html at its root is published automatically; pass " +
      "serve_command for an app that needs its own runtime. Creating the machine bills the " +
      "workspace, so call this only when the user asked for a deploy or agreed to one. The " +
      "response includes the URL; the user manages the machine under Devices → Cloud machines.",
    inputSchema: {
      type: "object",
      properties: {
        branch: {
          type: "string",
          description:
            "Branch to deploy. Defaults to this session's working branch when it exists on GitHub, else the base branch."
        },
        dir: {
          type: "string",
          description: "Folder to publish, relative to the repository root. Default: the repository root."
        },
        serve_command: {
          type: "string",
          description: "Command that starts the app on the machine, binding to `port` — for anything busier than static files."
        },
        port: { type: "integer", description: "Port the server listens on (default 8080)." }
      }
    }
  },
  {
    name: "pr_merge",
    description:
      "Merge a pull request. Only do this when the user has explicitly asked for it — an open PR is normally theirs to merge.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "integer", description: "Pull request number." },
        method: { type: "string", description: '"merge" (default), "squash" or "rebase".' },
        title: { type: "string" },
        message: { type: "string" }
      },
      required: ["number"]
    }
  },
  // Releases and GitHub Actions (Code::GithubOps RELEASE_OPS / ACTIONS_OPS).
  // Every write here waits for the user's OK on the server, like pr_merge.
  {
    name: "release_list",
    description: "List the repository's GitHub releases, newest first.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "release_get",
    description: "Read one release — by tag, or the latest when no tag is given — with its notes and assets.",
    inputSchema: { type: "object", properties: { tag: { type: "string" } } }
  },
  {
    name: "release_create",
    description:
      "Publish a GitHub release. Creates the tag at `target` (default: the base branch) when it does not exist. " +
      "Omit `body` to have GitHub write the notes from merged pull requests.",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string", description: "e.g. v1.2.0" },
        target: { type: "string", description: "Branch or commit for a new tag." },
        name: { type: "string" },
        body: { type: "string", description: "Markdown release notes." },
        draft: { type: "boolean" },
        prerelease: { type: "boolean" }
      },
      required: ["tag"]
    }
  },
  {
    name: "release_update",
    description: "Change a release by `id` or `tag` — notes, title, draft:false to publish a draft.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        tag: { type: "string" },
        name: { type: "string" },
        body: { type: "string" },
        draft: { type: "boolean" },
        prerelease: { type: "boolean" }
      }
    }
  },
  {
    name: "release_delete",
    description: "Delete a release by `id` or `tag` (the git tag itself is kept). Asks the user first.",
    inputSchema: { type: "object", properties: { id: { type: "integer" }, tag: { type: "string" } } }
  },
  {
    name: "workflow_list",
    description: "List the repository's GitHub Actions workflows: file name, name, state.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "workflow_runs",
    description: "Recent GitHub Actions runs, newest first, optionally for one workflow, branch or status.",
    inputSchema: {
      type: "object",
      properties: {
        workflow: { type: "string", description: "File name (release.yml) or id." },
        branch: { type: "string" },
        status: { type: "string", description: "e.g. in_progress, completed, failure, success." },
        limit: { type: "integer", description: "1–30, default 10." }
      }
    }
  },
  {
    name: "run_get",
    description: "One Actions run with its jobs (and their ids) and the steps that failed — read it before re-running.",
    inputSchema: { type: "object", properties: { run_id: { type: "integer" } }, required: ["run_id"] }
  },
  {
    name: "job_logs",
    description: "The end of one Actions job's log, where a failure prints its reason. job_id comes from run_get.",
    inputSchema: { type: "object", properties: { job_id: { type: "integer" } }, required: ["job_id"] }
  },
  {
    name: "tag_list",
    description: "List the repository's git tags.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "tag_create",
    description:
      "Push a git tag at `target` (branch, tag or commit; default: the base branch) without making a release — " +
      "the same as `git tag v1.2.0 && git push origin v1.2.0`, so a workflow with `on: push: tags` starts.",
    inputSchema: {
      type: "object",
      properties: { tag: { type: "string", description: "e.g. v1.2.0" }, target: { type: "string" } },
      required: ["tag"]
    }
  },
  {
    name: "tag_delete",
    description: "Delete a git tag (a release on it is kept). Asks the user first.",
    inputSchema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] }
  },
  {
    name: "workflow_dispatch",
    description:
      "Start a workflow that declares workflow_dispatch, on `ref` (default: the base branch) with its inputs.",
    inputSchema: {
      type: "object",
      properties: {
        workflow: { type: "string", description: "File name (release.yml) or id." },
        ref: { type: "string" },
        inputs: { type: "object", description: "The workflow's declared inputs, name → value." }
      },
      required: ["workflow"]
    }
  },
  {
    name: "run_rerun",
    description: "Re-run an Actions run (failed_only: just its failed jobs).",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "integer" }, failed_only: { type: "boolean" } },
      required: ["run_id"]
    }
  },
  {
    name: "run_cancel",
    description: "Cancel an Actions run that is queued or in progress.",
    inputSchema: { type: "object", properties: { run_id: { type: "integer" } }, required: ["run_id"] }
  },
  {
    name: "workflow_enable",
    description: "Enable a disabled workflow.",
    inputSchema: { type: "object", properties: { workflow: { type: "string" } }, required: ["workflow"] }
  },
  {
    name: "workflow_disable",
    description: "Disable a workflow so it stops running.",
    inputSchema: { type: "object", properties: { workflow: { type: "string" } }, required: ["workflow"] }
  }
]

function operationFor(toolName) {
  return String(toolName).replace("_", ".")
}

// The repositories this session is linked to, when there is more than one.
// Empty for the ordinary single-repo session, which is why `repo` only shows
// up in the tool schemas below when there is genuinely a choice to make.
function linkedRepos() {
  try {
    const raw = process.env.CMA_GITHUB_REPOS
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch (_error) {
    return []
  }
}

// Every operation acts on ONE repository, so each tool grows a `repo`
// argument once the session spans several. Added here rather than written
// into each definition: the answer is the same for all of them, and a schema
// that lists the legal values is the difference between the model choosing
// and the model guessing.
// The server's tools merged over the bundled ones: a served definition
// replaces the bundled one of the same name, and a name only the server knows
// is added. Never fewer than the bundle — an old server, no network or a
// malformed answer leaves TOOLS exactly as shipped. This is what lets a GitHub
// tool added on the server (Code::GithubMcpTools) reach a machine without a
// cma-agent release.
export function mergeTools(baked, payload) {
  const served = Array.isArray(payload?.tools)
    ? payload.tools.filter(
      (t) => t && typeof t.name === "string" && typeof t.description === "string" &&
        t.inputSchema && typeof t.inputSchema === "object"
    )
    : []
  if (served.length === 0) return baked

  const byName = new Map(served.map((t) => [t.name, t]))
  const merged = baked.map((t) => byName.get(t.name) || t)
  const known = new Set(baked.map((t) => t.name))
  return merged.concat(served.filter((t) => !known.has(t.name)))
}

let toolsPromise = null

// One fetch per process, remembered; any failure keeps the bundle.
function currentTools() {
  toolsPromise ||= (async () => {
    try {
      const { endpoint, token } = connection()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      try {
        const response = await fetch(`${endpoint}/tools`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: controller.signal
        })
        if (!response.ok) return TOOLS
        return mergeTools(TOOLS, JSON.parse(await response.text()))
      } finally {
        clearTimeout(timer)
      }
    } catch (_error) {
      return TOOLS
    }
  })()
  return toolsPromise
}

async function toolsForSession() {
  const tools = await currentTools()
  const repos = linkedRepos()
  if (repos.length < 2) return tools

  const names = repos.map((r) => r.repo).filter(Boolean)
  const primary = repos.find((r) => r.primary)?.repo || names[0]
  const description =
    `Which linked repository to act on, as "owner/repo" — one of: ${names.join(", ")}. ` +
    `Optional; defaults to ${primary}. Pushing operations (local_push, pr_open) commit and ` +
    `push the named repository's OWN checkout on this machine. A change spanning ` +
    `repositories needs one call per repository, so pass this explicitly rather than ` +
    `relying on the default.`

  return tools.map((tool) => ({
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      type: "object",
      properties: { ...(tool.inputSchema?.properties || {}), repo: { type: "string", description } }
    }
  }))
}

// The endpoint and token arrive in the environment, put there by the process
// that launched Claude Code for this job. They are never written to disk and
// never passed as arguments, so neither a stray file nor `ps` exposes them.
function connection() {
  const endpoint = (process.env.CMA_GITHUB_ENDPOINT || "").replace(/\/+$/, "")
  const token = process.env.CMA_GITHUB_TOKEN || ""
  if (!endpoint || !token) {
    throw new Error(
      "This session was not given GitHub access. Tell the user that the session " +
        "has no GitHub repository linked, or that GitHub is not connected in Configure My AI."
    )
  }
  return { endpoint, token }
}

// An operation that pushes reaches back out to the machine, which commits and
// talks to a git remote over whatever network a laptop is on. That is minutes
// on a first push of a large tree, not seconds, and cutting it short would
// abandon a push that is going fine. Everything else is one GitHub API call.
const PUSHING_OPERATIONS = new Set(["local_push", "pr_open"])
const TIMEOUT_MS = 60000
const PUSH_TIMEOUT_MS = 240000

async function callOperation(toolName, args) {
  const { endpoint, token } = connection()
  const controller = new AbortController()
  const budget = PUSHING_OPERATIONS.has(toolName) ? PUSH_TIMEOUT_MS : TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), budget)

  try {
    const response = await fetch(`${endpoint}/${operationFor(toolName)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(args || {}),
      signal: controller.signal
    })

    const text = await response.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch (_error) {
      data = { error: text.slice(0, 500) }
    }

    // An error from the server is an answer, not a transport failure: it says
    // what to do differently ("push the branch first", "that branch is
    // protected"). Handing it back as tool output lets the model act on it,
    // where throwing would just end the turn.
    if (!response.ok || data?.ok === false) {
      return { ok: false, text: data?.error || `Request failed (${response.status})` }
    }

    return { ok: true, text: JSON.stringify(data, null, 2) }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio. Small enough to hand-roll, and hand-rolling it keeps
// the companion dependency-free — which is the reason it installs anywhere
// Node runs without a build step.
// ---------------------------------------------------------------------------

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function respond(id, result) {
  write({ jsonrpc: "2.0", id, result })
}

function respondError(id, code, message) {
  write({ jsonrpc: "2.0", id, error: { code, message } })
}

export function toolCallResponse(result) {
  const content = []
  if (result?.image) {
    content.push({
      type: "image",
      data: result.image,
      mimeType: result.mimeType || result.mime_type || "image/jpeg"
    })
  }
  content.push({ type: "text", text: result?.text ?? "" })
  return { content, isError: !result?.ok }
}

// One rpc loop for every server the companion mounts. `spec` carries what
// differs — the name Claude Code sees, the tool list, and how a call is
// executed — so the web server (mcp_web.js) is a spec, not a second copy of
// this file that can drift.
// The spec's live tool surface. list() may be async and may fail (no
// network at startup); the baked spec.tools is always the floor, never less.
async function resolveTools(spec) {
  try {
    const listed = await spec.list()
    if (Array.isArray(listed) && listed.length > 0) return listed
  } catch (_error) {
    // fall through to the baked list
  }
  return spec.tools
}

export { resolveTools }

function makeHandler(spec) {
  return async function handle(request) {
    const { id, method, params } = request

    switch (method) {
      case "initialize":
        respond(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: spec.name, version: "1" }
        })
        return

      // Notifications carry no id and take no reply.
      case "notifications/initialized":
      case "notifications/cancelled":
        return

      case "tools/list":
        // Awaited, because a list can now come from the server (the web
        // server fetches its surface at startup). A plain sync array is
        // awaited into itself, so the github server is unchanged.
        respond(id, { tools: await resolveTools(spec) })
        return

      case "tools/call": {
        const name = params?.name
        // The SAME resolved list as tools/list, not the baked spec.tools —
        // a tool the server added must be callable, not merely visible.
        const tool = (await resolveTools(spec)).find((t) => t.name === name)
        if (!tool) {
          respondError(id, -32602, `Unknown tool ${name}`)
          return
        }

        try {
          const result = await spec.call(name, params?.arguments)
          respond(id, toolCallResponse(result))
        } catch (error) {
          respond(id, {
            content: [{ type: "text", text: String(error?.message || error) }],
            isError: true
          })
        }
        return
      }

      case "ping":
        respond(id, {})
        return

      default:
        if (id !== undefined) respondError(id, -32601, `Method not found: ${method}`)
    }
  }
}

export async function serveMcp(spec) {
  const handle = makeHandler(spec)
  const rl = createInterface({ input: process.stdin })

  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue

    let request = null
    try {
      request = JSON.parse(trimmed)
    } catch (_error) {
      continue
    }

    try {
      await handle(request)
    } catch (error) {
      if (request?.id !== undefined) {
        respondError(request.id, -32603, String(error?.message || error))
      }
    }
  }

  return 0
}

export async function serve() {
  return serveMcp({
    name: "cma_github",
    tools: TOOLS,
    list: toolsForSession,
    call: callOperation
  })
}

export { TOOLS, operationFor }
