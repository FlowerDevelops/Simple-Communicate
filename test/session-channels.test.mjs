import assert from "node:assert/strict"
import { existsSync, mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createMemoryFeedbackStore } from "../src/feedback.ts"
import { SessionChannelRegistry, createFileSessionChannelRegistry } from "../src/session-channels.ts"

test("registry stores, finds by session and by channel, lists, and removes", () => {
  let now = 1000
  const registry = new SessionChannelRegistry(createMemoryFeedbackStore(), { now: () => (now += 1000) })
  const info = registry.set({ sessionID: "ses_a", channelId: "chan-a", guildId: "g1", name: "ai-ses-a" })
  assert.equal(info.createdAt, 2000)
  registry.set({ sessionID: "ses_b", channelId: "chan-b", guildId: "g1", name: "ai-ses-b" })
  assert.equal(registry.get("ses_a").channelId, "chan-a")
  assert.equal(registry.findByChannelId("chan-b").sessionID, "ses_b")
  assert.deepEqual(registry.list().map((i) => i.sessionID), ["ses_a", "ses_b"])
  assert.equal(registry.remove("ses_a"), true)
  assert.equal(registry.remove("ses_a"), false)
  assert.equal(registry.get("ses_a"), undefined)
})

test("registry persists through the store and reloads", () => {
  const store = createMemoryFeedbackStore()
  new SessionChannelRegistry(store).set({ sessionID: "ses_a", channelId: "chan-a", guildId: "g1", name: "ai-ses-a", createdAt: 42 })
  const reloaded = new SessionChannelRegistry(store)
  assert.equal(reloaded.get("ses_a").createdAt, 42)
  assert.equal(reloaded.list().length, 1)
})

test("file registry writes 0600 JSON and reloads from disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-sessions-"))
  const path = join(dir, "nested", "sessions.json")
  const registry = createFileSessionChannelRegistry(path)
  registry.set({ sessionID: "ses_a", channelId: "chan-a", guildId: "g1", name: "ai-ses-a" })
  assert.ok(existsSync(path))
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(createFileSessionChannelRegistry(path).get("ses_a").channelId, "chan-a")
})

test("corrupt stored registry starts empty with a loadError", () => {
  const registry = new SessionChannelRegistry(createMemoryFeedbackStore("{}"))
  assert.match(registry.loadError, /could not be read/)
  assert.equal(registry.list().length, 0)
})
