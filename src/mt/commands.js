// The mt.* commands (docs/mt4/mt4-brief-v2.md, 4.1): fixed kinds, each one a
// call on this machine's terminal driver. There is no generic "run this"
// among them and there never will be — the server names a kind and plain
// arguments, the driver decides what actually runs.
//
// This build has thirteen: install, status, write, compile, test, deploy,
// stop, limits, answer, signal, news, bridge.send, login.
//
// Every answer says which driver gave it and whether that driver is the
// mock, so nothing downstream can show a mock result as a real one.

import { mtHandoff } from "../api.js"
import { getDriver } from "./driver.js"

function command(call) {
  return async (params = {}, overrides = {}) => {
    const driver = getDriver(overrides)
    const data = await driver[call](params || {})
    return { ...data, driver: driver.name, mock: driver.mock }
  }
}

// mt.login is the one command that calls the server back: the job carries a
// one-time key, and the password is read with it here, once (login.js).
// `overrides.fetchPassword` is for the tests.
async function loginCommand(params = {}, overrides = {}) {
  const driver = getDriver(overrides)
  const data = await driver.login(params || {}, {
    fetchPassword: overrides.fetchPassword || mtHandoff, waitMs: overrides.waitMs, sleep: overrides.sleep
  })
  return { ...data, driver: driver.name, mock: driver.mock }
}

export const MT_COMMANDS = {
  "mt.install": command("install"),
  "mt.status": command("status"),
  "mt.write": command("write"),
  "mt.compile": command("compile"),
  "mt.test": command("test"),
  "mt.deploy": command("deploy"),
  "mt.stop": command("stop"),
  "mt.limits": command("limits"),
  "mt.answer": command("answer"),
  "mt.signal": command("signal"),
  "mt.news": command("news"),
  "mt.bridge.send": command("bridgeSend"),
  "mt.login": loginCommand
}

// The ones that put files on the disk (see needsDisk in runner.js).
// Stopping a plan, tightening its limits and telling the bridge to close
// its orders are not among them: a full disk must never be why a plan
// could not be stopped or switched back to asking.
export const MT_DISK_COMMANDS = ["mt.install", "mt.write", "mt.compile", "mt.test", "mt.deploy"]
