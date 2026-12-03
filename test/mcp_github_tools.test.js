// The cma_github tool list: bundled tags / job logs, and the server's list
// merged over the bundle (Code::GithubMcpTools via GET <endpoint>/tools).
import { test } from "node:test"
import assert from "node:assert/strict"

import { TOOLS, mergeTools, operationFor } from "../src/mcp.js"

test("the bundle carries tags and job logs, named for their operations", () => {
  const names = TOOLS.map((t) => t.name)
  for (const name of ["tag_list", "tag_create", "tag_delete", "job_logs", "workflow_dispatch", "release_create"]) {
    assert.ok(names.includes(name), name)
  }
  assert.equal(operationFor("tag_create"), "tag.create")
  assert.equal(operationFor("job_logs"), "job.logs")
  assert.equal(operationFor("workflow_dispatch"), "workflow.dispatch")
})

test("served tools replace bundled ones by name and add new ones; the bundle is the floor", () => {
  const baked = [
    { name: "pr_open", description: "old", inputSchema: { type: "object" } },
    { name: "tag_list", description: "old", inputSchema: { type: "object" } }
  ]
  const merged = mergeTools(baked, {
    tools: [
      { name: "tag_list", description: "new", inputSchema: { type: "object" } },
      { name: "artifact_list", description: "added", inputSchema: { type: "object" } },
      { name: "broken" } // no description or schema: ignored
    ]
  })
  assert.deepEqual(merged.map((t) => [t.name, t.description]), [
    ["pr_open", "old"],
    ["tag_list", "new"],
    ["artifact_list", "added"]
  ])

  assert.equal(mergeTools(baked, null), baked, "no answer keeps the bundle")
  assert.equal(mergeTools(baked, { tools: "nope" }), baked)
  assert.equal(mergeTools(baked, { tools: [] }), baked)
})
