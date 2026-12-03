// Git identity and working-branch sync on a machine checkout.
//
// The report these pin came from a cloud machine, whose disk starts with no
// git config at all:
//
//   "The PR didn't open because git on this machine has no author name or
//    email configured, and setting one or committing myself also needs
//    approval. The edits are sitting uncommitted in the server checkout."
//
// and, one paragraph up, a checkout that could not help with an open PR:
//
//   "The local checkout is on main and doesn't have the PR's commits."
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"

// repos.js reads CMA_AGENT_HOME at import, so the sandbox exists first — and
// the global/system git config is cut off before any git runs, so this test
// behaves the same on a developer laptop (which has an identity) as on the
// cloud machine it is about (which does not).
const AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cma-ident-home-"))
process.env.CMA_AGENT_HOME = AGENT_HOME
process.env.GIT_CONFIG_GLOBAL = path.join(AGENT_HOME, "no-such-gitconfig")
process.env.GIT_CONFIG_SYSTEM = path.join(AGENT_HOME, "no-such-system-gitconfig")

const { runCommand, ensureIdentity, syncToWorkingBranch } = await import("../src/repos.js")
const { writeConfig } = await import("../src/config.js")

// A repo with a bare origin and `main`. `identity: false` leaves the repo the
// way a cloud machine's checkout really is: no user.name or user.email
// resolvable from anywhere.
function stage({ identity = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cma-ident-root-"))
  const repo = path.join(root, "proj")
  const remote = path.join(root, "remote.git")
  const git = (args, cwd = repo) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()

  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", remote])
  fs.mkdirSync(repo)
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo })
  if (identity) {
    git(["config", "user.email", "t@example.com"])
    git(["config", "user.name", "Test"])
  }
  git(["remote", "add", "origin", remote])
  fs.writeFileSync(path.join(repo, "app.rb"), "puts :base\n")
  git(["add", "-A"])
  // The scaffold commit needs SOME identity even in the no-identity stage;
  // -c scopes it to this one command, leaving the repo unconfigured.
  git(["-c", "user.name=Stage", "-c", "user.email=stage@example.com",
       "commit", "--quiet", "-m", "base"])
  git(["push", "--quiet", "-u", "origin", "main"])

  writeConfig({ device_id: "dev-1", repoRoots: [root] })
  return { root, repo, git, write: (name, body) => fs.writeFileSync(path.join(repo, name), body) }
}

// Pushes a `session` branch to origin with one commit main lacks, then puts
// the local tree back the way a fresh machine checkout looks: on main, with
// no local `session` branch.
function stageRemoteSessionBranch({ repo, git, write }) {
  git(["checkout", "--quiet", "-b", "session"])
  write("app.rb", "puts :pr_commit\n")
  git(["add", "-A"])
  git(["-c", "user.name=Stage", "-c", "user.email=stage@example.com",
       "commit", "--quiet", "-m", "the PR's commit"])
  git(["push", "--quiet", "-u", "origin", "session"])
  git(["checkout", "--quiet", "main"])
  git(["branch", "--quiet", "-D", "session"])
}

test("git.push commits with the fallback identity on a machine with none", async () => {
  const { repo, git, write } = stage({ identity: false })
  write("app.rb", "puts :fixed\n")

  const out = await runCommand("git.push", { path: repo, branch: "session", message: "the fix" })

  assert.equal(out.committed, true)
  assert.equal(git(["log", "-1", "--format=%an <%ae>"]), "Configure My AI <noreply@configuremyai.com>")
})

test("git.push keeps the user's own identity when one is configured", async () => {
  const { repo, git, write } = stage({ identity: true })
  write("app.rb", "puts :fixed\n")

  const out = await runCommand("git.push", { path: repo, branch: "session", message: "the fix" })

  assert.equal(out.committed, true)
  assert.equal(git(["log", "-1", "--format=%an <%ae>"]), "Test <t@example.com>")
})

test("ensureIdentity fills a missing identity locally and leaves a present one alone", async () => {
  const bare = stage({ identity: false })
  await ensureIdentity(bare.repo)
  assert.equal(bare.git(["config", "user.email"]), "noreply@configuremyai.com")
  assert.equal(bare.git(["config", "user.name"]), "Configure My AI")

  const owned = stage({ identity: true })
  await ensureIdentity(owned.repo)
  assert.equal(owned.git(["config", "user.email"]), "t@example.com")
})

test("syncToWorkingBranch moves a checkout from the base onto the PR's branch", async () => {
  const staged = stage()
  stageRemoteSessionBranch(staged)
  const { repo, git } = staged

  await syncToWorkingBranch(repo, "session", "main")

  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "session")
  assert.equal(git(["rev-parse", "HEAD"]), git(["rev-parse", "origin/session"]))
})

test("syncToWorkingBranch moves a detached checkout — how a worktree is born", async () => {
  const staged = stage()
  stageRemoteSessionBranch(staged)
  const { repo, git } = staged
  git(["checkout", "--quiet", "--detach", "main"])

  await syncToWorkingBranch(repo, "session", "main")

  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "session")
})

test("syncToWorkingBranch leaves a branch somebody chose mid-session", async () => {
  const staged = stage()
  stageRemoteSessionBranch(staged)
  const { repo, git } = staged
  git(["checkout", "--quiet", "-b", "their-experiment"])

  await syncToWorkingBranch(repo, "session", "main")

  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "their-experiment")
})

test("syncToWorkingBranch never resets local commits — fast-forward only", async () => {
  const staged = stage()
  stageRemoteSessionBranch(staged)
  const { repo, git, write } = staged

  // A local `session` that is AHEAD of origin: the run's unpushed work.
  git(["checkout", "--quiet", "-b", "session", "origin/session"])
  write("app.rb", "puts :unpushed\n")
  git(["add", "-A"])
  git(["-c", "user.name=Stage", "-c", "user.email=stage@example.com",
       "commit", "--quiet", "-m", "unpushed work"])
  const ahead = git(["rev-parse", "HEAD"])
  git(["checkout", "--quiet", "main"])

  await syncToWorkingBranch(repo, "session", "main")

  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "session")
  assert.equal(git(["rev-parse", "HEAD"]), ahead)
})

test("syncToWorkingBranch is a no-op without a remote working branch", async () => {
  const { repo, git } = stage()

  await syncToWorkingBranch(repo, "never-pushed", "main")
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "main")

  await syncToWorkingBranch(repo, null, "main")
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"]), "main")
})
