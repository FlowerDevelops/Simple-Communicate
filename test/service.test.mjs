import assert from "node:assert/strict"
import { test } from "node:test"
import { chunkArray, chunkText, clampTimeoutSeconds, normalizeChannelName, parseColor, truncate } from "../src/service.ts"
import { DiscordCommunicateService } from "../src/service.ts"
import { resolveConfig } from "../src/config.ts"

test("chunkText keeps every chunk within Discord's 2000-char limit", () => {
  const text = ("hello world this is a long line\n").repeat(300)
  const chunks = chunkText(text)
  assert.ok(chunks.length > 4)
  for (const c of chunks) assert.ok(c.length <= 2000, `chunk too long: ${c.length}`)
  assert.equal(chunks.join("").replace(/\n/g, "").length > 0, true)
})

test("chunkText leaves short text intact and handles empty", () => {
  assert.deepEqual(chunkText("hi"), ["hi"])
  assert.deepEqual(chunkText(""), [])
})

test("chunkText does not split surrogate pairs", () => {
  const text = "a".repeat(1999) + "🚨🚨🚨" + "b".repeat(500)
  for (const c of chunkText(text)) {
    assert.ok(c.length <= 2000)
    const last = c.charCodeAt(c.length - 1)
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "chunk ends mid-emoji")
  }
})

test("clampTimeoutSeconds bounds", () => {
  assert.equal(clampTimeoutSeconds(undefined), 300)
  assert.equal(clampTimeoutSeconds(1), 5)
  assert.equal(clampTimeoutSeconds(999999), 3600)
  assert.equal(clampTimeoutSeconds(60), 60)
  assert.equal(clampTimeoutSeconds("nope"), 300)
})

test("parseColor handles hex, names, numbers, fallback", () => {
  assert.equal(parseColor("#5865F2"), 0x5865f2)
  assert.equal(parseColor("5865f2"), 0x5865f2)
  assert.equal(parseColor("green"), 0x57f287)
  assert.equal(parseColor(123), 123)
  assert.equal(parseColor("banana"), 0x5865f2)
})

test("chunkArray / normalizeChannelName / truncate", () => {
  assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.equal(normalizeChannelName("##General "), "general")
  assert.equal(truncate("abcdef", 4), "abc…")
  assert.equal(truncate("abc", 10), "abc")
})

function serviceWith(allowUserIds = []) {
  const cfg = resolveConfig(
    { allowUserIds },
    { env: {}, home: "/home/test", readTextFile: () => undefined, fileExists: () => false },
  )
  const svc = new DiscordCommunicateService(cfg)
  return svc
}

test("waiter resolves with the next matching human message, ignoring bots/other channels", async () => {
  const svc = serviceWith()
  const waiting = svc.waitForBufferedMessage("chan-1", { timeoutSeconds: 5 })
  svc.handleIncomingMessage({
    id: "m0",
    channelId: "chan-1",
    author: { id: "bot1", username: "otherbot", bot: true },
    content: "bot noise",
    createdTimestamp: Date.now(),
  })
  svc.handleIncomingMessage({
    id: "mX",
    channelId: "chan-2",
    author: { id: "u2", username: "kim", bot: false },
    content: "wrong channel",
    createdTimestamp: Date.now(),
  })
  svc.handleIncomingMessage({
    id: "m1",
    channelId: "chan-1",
    author: { id: "u1", username: "sam", bot: false },
    content: "first reply",
    createdTimestamp: Date.now(),
  })
  const got = await waiting
  assert.equal(got?.content, "first reply")
  assert.equal(got?.authorName, "sam")
  assert.equal(svc.bufferedMessages("chan-1").length, 2)
})

test("waiter respects the allow-list and the contains filter", async () => {
  const svc = serviceWith(["allowed-user"])
  const waiting = svc.waitForBufferedMessage("c", { timeoutSeconds: 5, contains: "deploy" })
  svc.handleIncomingMessage({
    id: "m1", channelId: "c",
    author: { id: "stranger", username: "eve", bot: false },
    content: "deploy it", createdTimestamp: Date.now(),
  })
  svc.handleIncomingMessage({
    id: "m2", channelId: "c",
    author: { id: "allowed-user", username: "sam", bot: false },
    content: "hello there", createdTimestamp: Date.now(),
  })
  svc.handleIncomingMessage({
    id: "m3", channelId: "c",
    author: { id: "allowed-user", username: "sam", bot: false },
    content: "please Deploy now", createdTimestamp: Date.now(),
  })
  assert.equal((await waiting)?.id, "m3")
})

test("waiter times out (min clamp applies in real calls; here we abort)", async () => {
  const svc = serviceWith()
  const controller = new AbortController()
  const waiting = svc.waitForBufferedMessage("c", { timeoutSeconds: 30, signal: controller.signal })
  controller.abort()
  assert.equal(await waiting, null)
})

test("status without a token explains setup and leaks nothing", async () => {
  const svc = serviceWith()
  const status = await svc.status()
  assert.equal(status.configured, false)
  assert.equal(status.connected, false)
  assert.match(String(status.hint), /npm run setup/)
  assert.ok(!("token" in status))
})
