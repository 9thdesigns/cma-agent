// MCP server for the user's live Chrome tab (extension browser relay).
import fs from "node:fs"
import path from "node:path"
import { serveMcp } from "./mcp.js"
import { pickServedTools } from "./mcp_web.js"

function mcpLog(line) {
  console.error(line)
  const path = process.env.CMA_BROWSER_MCP_LOG
  if (!path) return
  try {
    fs.appendFileSync(path, `${line}\n`, { mode: 0o600 })
  } catch (_error) {
    // ignore
  }
}

const TOOLS = [
  {
    name: "tabs_context",
    description:
      "List tabs in the agent tab group only (id, title, url). Tabs outside the group are not returned.",
    inputSchema: { type: "object", properties: { reason: { type: "string" } } }
  },
  {
    name: "tabs_create",
    description:
      "Open a new tab at a URL inside the agent tab group. Use one tabs_create per URL when the user asks to compare or read multiple sites.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        reason: { type: "string" }
      },
      required: ["url"]
    }
  },
  {
    name: "tabs_switch",
    description: "Focus a tab in the agent tab group by tabId.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "tabs_read",
    description:
      "Read main page text from a tab in the agent tab group without switching to it (up to 12k chars). " +
      "After tabs_create for each site, tabs_read every new tab before answering a multi-site comparison.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "list_tabs",
    description: "List every tab in the user's current browser window (tabId, title, url, active).",
    inputSchema: { type: "object", properties: { reason: { type: "string" } } }
  },
  {
    name: "read_tab",
    description: "Read the page body from a tab without switching to it (up to 12k chars). The tab must already be handed over.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  // No switch_tab: the real extension has no RPC that focuses/activates a
  // tab (chrome.tabs.update({active:true}) only runs from a local
  // notification click, never from a server request), so don't advertise one.
  {
    name: "snapshot",
    description: "Read the page structure and element refs for a tab. Call this before click or type.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "read_page",
    description:
      "Read the page structure and element refs for a tab (Claude in Chrome read_page). Same as snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "computer",
    description:
      "Claude in Chrome computer tool: perform one page action (left_click, type, key, scroll, screenshot, etc.). " +
      "Dispatches to the same handlers as the granular click/type/key tools.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        action: {
          type: "string",
          enum: [
            "left_click",
            "right_click",
            "double_click",
            "triple_click",
            "hover",
            "left_click_drag",
            "type",
            "key",
            "scroll",
            "scroll_to",
            "screenshot",
            "zoom",
            "wait"
          ]
        },
        ref: { type: "string" },
        text: { type: "string" },
        clear: { type: "boolean" },
        submit: { type: "boolean" },
        sensitive: { type: "boolean" },
        direction: { type: "string" },
        amount: { type: "integer" },
        toRef: { type: "string" },
        toX: { type: "number" },
        toY: { type: "number" },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        quality: { type: "integer" },
        selector: { type: "string" },
        urlIncludes: { type: "string" },
        timeoutMs: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId", "action"]
    }
  },
  {
    name: "extract",
    description: "Extract text from the page or a ref.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        selector: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "get_page_text",
    description:
      "Main article or body plain text for a tab in the agent tab group (not the accessibility tree). Untrusted page data.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "find",
    description:
      "Find up to 20 elements matching a natural-language query; returns snapshot refs. Agent tab group only.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        query: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "query"]
    }
  },
  {
    name: "evaluate",
    description:
      "Run JavaScript in a delegated tab. Off unless the user enabled custom code in Settings. Always asks for approval in Chrome.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        expression: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "expression"]
    }
  },
  {
    name: "javascript_tool",
    description:
      "Run JavaScript in a delegated tab (Claude in Chrome javascript_tool). Same as evaluate. Off unless the user enabled custom code.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        expression: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "expression"]
    }
  },
  {
    name: "click",
    description: "Click an element by ref from snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "hover",
    description: "Move the pointer over an element by ref (no click).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "double_click",
    description: "Double-click an element by ref.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "triple_click",
    description: "Triple-click an element by ref.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "right_click",
    description: "Right-click an element by ref.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "left_click_drag",
    description: "Click and drag from a ref to another ref or viewport coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        toRef: { type: "string" },
        toX: { type: "number" },
        toY: { type: "number" },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "type",
    description: "Type into an element by ref. Set submit true to press Enter.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        text: { type: "string" },
        submit: { type: "boolean" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref", "text"]
    }
  },
  {
    name: "form_input",
    description:
      "Set a form control by ref: select (value or label), checkbox/radio (true/false or value), text/textarea.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        value: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref", "value"]
    }
  },
  {
    name: "upload_file",
    description:
      "Attach a local file to <input type=file> by ref. path must exist on the machine running Chrome.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        path: { type: "string", description: "Absolute or relative path to the file on the agent host." },
        reason: { type: "string" }
      },
      required: ["tabId", "ref", "path"]
    }
  },
  {
    name: "press_key",
    description: "Press a key on the focused element.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        key: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "key"]
    }
  },
  {
    name: "key",
    description: "Press a key or combo (e.g. Enter, Tab, cmd+a, Control+Shift+Enter).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        text: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "text"]
    }
  },
  {
    name: "navigate",
    description: "Navigate a tab to a URL.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        url: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "url"]
    }
  },
  {
    name: "scroll",
    description:
      "Scroll the page with the mouse wheel. To bring a specific element into view, use scroll_to with a ref from snapshot instead.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        direction: { type: "string" },
        amount: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "scroll_to",
    description: "Scroll an element into view by ref without clicking it.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "open_tab",
    description: "Open a new tab, optionally at a URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        reason: { type: "string" }
      }
    }
  },
  {
    name: "extension_create_plan",
    description:
      "Propose a browser plan for the user to approve before you act. Required in ask mode.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        sites: {
          type: "array",
          items: {
            type: "object",
            properties: {
              domain: { type: "string" },
              purpose: { type: "string" }
            },
            required: ["domain"]
          }
        },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              n: { type: "integer" },
              text: { type: "string" }
            },
            required: ["n", "text"]
          }
        }
      },
      required: ["sites", "steps"]
    }
  },
  {
    name: "update_plan",
    description:
      "Propose or update a browser plan for the user to approve before you act (Claude in Chrome update_plan). Same as extension_create_plan.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        sites: {
          type: "array",
          items: {
            type: "object",
            properties: {
              domain: { type: "string" },
              purpose: { type: "string" }
            },
            required: ["domain"]
          }
        },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              n: { type: "integer" },
              text: { type: "string" }
            },
            required: ["n", "text"]
          }
        }
      },
      required: ["sites", "steps"]
    }
  },
  {
    name: "screenshot",
    description: "Capture a screenshot of a tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "zoom",
    description:
      "Capture a JPEG screenshot of the full tab or a region around a ref (not browser zoom level). Call after snapshot to obtain ref.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        quality: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "read_console_messages",
    description:
      "Recent console messages for a tab in the agent tab group. Optional pattern filter; set clear true to reset the buffer.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        pattern: { type: "string" },
        clear: { type: "boolean" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "read_network_requests",
    description:
      "Recent network requests for a tab in the agent tab group (URL, method, status). Optional URL pattern filter; set clear true to reset.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        pattern: { type: "string" },
        clear: { type: "boolean" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "resize_window",
    description:
      "Resize the browser window that contains the agent tab group (chrome.windows.update). Tab must be in the group.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        width: { type: "integer" },
        height: { type: "integer" },
        reason: { type: "string" }
      },
      required: ["tabId", "width", "height"]
    }
  },
  {
    name: "upload_image",
    description:
      "Upload a prior screenshot (screenshotId from screenshot/zoom) or an on-page image ref to a file input or drop target.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        ref: { type: "string" },
        screenshotId: { type: "string" },
        imageId: { type: "string" },
        imageRef: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId", "ref"]
    }
  },
  {
    name: "shortcuts_list",
    description:
      "List saved shortcuts (named prompts) the user created in the extension side panel. Each row includes scheduled and scheduleSummary when a shortcut has an active schedule (see Anthropic scheduled tasks). Use shortcuts_execute to run one.",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string" } }
    }
  },
  {
    name: "shortcuts_execute",
    description:
      "Run a saved shortcut in the agent tab group by id or name. Sends its prompt as a new user message (plan/site/risk checks apply).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        id: { type: "string" },
        name: { type: "string" },
        reason: { type: "string" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "gif_creator",
    description:
      "Manage GIF recording for the agent tab group: start_recording, stop_recording, export (set download true to save in Chrome), or clear. Screenshots and actions add frames while recording. On export, options may include showClickIndicators, showDragPaths, showActionLabels, showProgressBar, showWatermark (default on), and quality (frame delay).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer" },
        action: {
          type: "string",
          enum: ["start_recording", "stop_recording", "export", "clear"]
        },
        download: { type: "boolean" },
        filename: { type: "string" },
        options: { type: "object" },
        reason: { type: "string" }
      },
      required: ["tabId", "action"]
    }
  }
]

function connection() {
  const endpoint = (process.env.CMA_BROWSER_ENDPOINT || "").replace(/\/+$/, "")
  const token = process.env.CMA_BROWSER_TOKEN || ""
  if (!endpoint || !token) {
    throw new Error(
      "This extension chat was not given browser tools. Tell the user you could not reach their Chrome tab."
    )
  }
  return { endpoint, token }
}

const TIMEOUT_MS = 15_000
const ACTIVE_TIMEOUT_MS = 2_000

async function turnActive() {
  const { endpoint, token } = connection()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ACTIVE_TIMEOUT_MS)
  try {
    const response = await fetch(`${endpoint}/active`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: controller.signal
    })
    if (!response.ok) return false
    const data = JSON.parse(await response.text())
    return data?.active === true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export function buildToolResult(data) {
  const out = { ok: true, text: data?.text ?? JSON.stringify(data, null, 2) }
  if (data?.image) {
    out.image = data.image
    out.mimeType = data.mime_type || data.mimeType || "image/jpeg"
  }
  return out
}

async function callOperation(toolName, args) {
  if (!(await turnActive())) {
    return { ok: false, text: "This browser turn was stopped." }
  }
  const { endpoint, token } = connection()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    if (!(await turnActive())) {
      return { ok: false, text: "This browser turn was stopped." }
    }
    const response = await fetch(`${endpoint}/${toolName}`, {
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

    if (!response.ok || data?.ok === false) {
      const err = data?.error || `Request failed (${response.status})`
      mcpLog(`[cma-agent] mcp-browser ${toolName} failed status=${response.status} ${String(err).slice(0, 200)}`)
      return { ok: false, text: err }
    }

    const tabId = args?.tabId ?? args?.tab_id
    const tabSuffix = tabId != null && tabId !== "" ? ` tabId=${tabId}` : ""
    mcpLog(`[cma-agent] mcp-browser call ${toolName}${tabSuffix} endpoint=${endpoint}`)
    return buildToolResult(data)
  } finally {
    clearTimeout(timer)
  }
}

let toolsPromise = null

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
        if (!response.ok) {
          mcpLog(`[cma-agent] mcp-browser tools/list HTTP ${response.status}`)
          return TOOLS
        }
        const payload = JSON.parse(await response.text())
        const picked = pickServedTools(payload, TOOLS)
        mcpLog(`[cma-agent] mcp-browser tools/list count=${picked.length} names=${picked.map((t) => t.name).join(",")}`)
        return picked
      } finally {
        clearTimeout(timer)
      }
    } catch (_error) {
      return TOOLS
    }
  })()
  return toolsPromise
}

async function invokeTool(toolName, args) {
  if (toolName === "upload_file") {
    const raw = args?.path || args?.filePath
    if (!raw) return { ok: false, text: "path is required" }
    const filePath = path.resolve(String(raw))
    try {
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return { ok: false, text: `File not found: ${filePath}` }
      }
    } catch (e) {
      return { ok: false, text: `File not readable: ${filePath}` }
    }
    const { path: _omitPath, filePath: _omitFp, fileBase64: _omitB64, ...rest } = args || {}
    const fileBase64 = fs.readFileSync(filePath).toString("base64")
    return callOperation("upload_file", {
      ...rest,
      filePath,
      fileBase64,
      fileName: path.basename(filePath)
    })
  }
  return callOperation(toolName, args)
}

export async function serve() {
  return serveMcp({
    name: "cma_browser",
    tools: TOOLS,
    list: currentTools,
    call: invokeTool
  })
}

export { TOOLS as BROWSER_TOOLS }
