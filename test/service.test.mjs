import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  buildAnswerChunks,
  buildSessionPromptText,
  buildSlashCommands,
  chunkArray,
  chunkText,
  clampTimeoutSeconds,
  normalizeChannelName,
  parseColor,
  sameSlashCommandSet,
  sanitizeChannelName,
  sessionChannelName,
  truncate,
} from "../src/service.ts"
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

function serviceWithQueue(allowUserIds = []) {
  const dir = mkdtempSync(join(tmpdir(), "sc-svc-queue-"))
  const cfg = resolveConfig(
    { allowUserIds, queueFile: join(dir, "queue.json"), sessionChannelsFile: join(dir, "sessions.json") },
    { env: {}, home: "/home/test", readTextFile: () => undefined, fileExists: () => false },
  )
  return new DiscordCommunicateService(cfg)
}

const tick = () => new Promise((resolvePromise) => setImmediate(resolvePromise))

const submission = (overrides = {}) => ({
  kind: "question",
  text: "Will it rain?",
  authorId: "u1",
  authorName: "sam",
  channelId: "chan-1",
  ...overrides,
})

test("slash command definitions cover the whole feedback loop", () => {
  const commands = buildSlashCommands()
  assert.deepEqual(
    commands.map((c) => c.name),
    ["ask", "feedback", "queue", "feedback-status", "feedback-done", "feedback-dismiss", "feedback-help"],
  )
  const json = Object.fromEntries(commands.map((c) => [c.name, c.toJSON()]))
  const askOpts = Object.fromEntries(json.ask.options.map((o) => [o.name, o]))
  assert.equal(askOpts.question.required, true)
  assert.equal(askOpts.question.max_length, 1000)
  assert.equal(askOpts.private.type, 5) // boolean
  const fbOpts = Object.fromEntries(json.feedback.options.map((o) => [o.name, o]))
  assert.deepEqual(fbOpts.kind.choices.map((c) => c.value), ["bug", "idea", "praise", "other"])
  assert.equal(json["feedback-done"].options[0].required, true)
  for (const c of commands) {
    assert.ok(c.toJSON().description.length <= 100, `${c.name} description too long for Discord`)
  }
})

test("sameSlashCommandSet detects unchanged registrations and real changes", () => {
  const desired = buildSlashCommands().map((c) => c.toJSON())
  assert.equal(sameSlashCommandSet(desired, buildSlashCommands().map((c) => c.toJSON())), true)
  assert.equal(sameSlashCommandSet([], desired), false)
  const tweaked = JSON.parse(JSON.stringify(desired))
  tweaked[0].description = "something else"
  assert.equal(sameSlashCommandSet(tweaked, desired), false)
})

test("buildAnswerChunks keeps Discord's limit, names the item, and invites closing the loop", () => {
  const item = { id: 7, kind: "question", text: "Will it rain?" }
  const short = buildAnswerChunks(item, "Yes, later today.")
  assert.equal(short.length, 1)
  assert.match(short[0], /Answer to your question #7/)
  assert.match(short[0], /\/feedback-done 7/)
  const long = buildAnswerChunks(item, "word ".repeat(1200))
  assert.ok(long.length > 2)
  for (const chunk of long) assert.ok(chunk.length <= 2000, `chunk too long: ${chunk.length}`)
})

test("submitFeedback queues for allowed users and rejects strangers when an allow-list is set", async () => {
  const open = serviceWithQueue()
  const item = open.submitFeedback(submission())
  assert.equal(item.status, "queued")
  assert.equal(open.feedback.get(1).text, "Will it rain?")
  assert.throws(() => open.submitFeedback(submission({ text: "" })), /empty/)

  const restricted = serviceWithQueue(["owner-1"])
  assert.throws(() => restricted.submitFeedback(submission({ authorId: "stranger" })), /allow-listed/)
  assert.equal(restricted.submitFeedback(submission({ authorId: "owner-1" })).status, "queued")

  // status surfaces the queue even with no token configured (no connection attempt)
  const status = await restricted.status()
  assert.equal(status.feedback.queued, 1)
  assert.equal(status.feedback.pending, 1)
  await open.destroy()
  await restricted.destroy()
})

test("service claim/list/wait cooperate over the queue", async () => {
  const svc = serviceWithQueue()
  svc.submitFeedback(submission())
  svc.submitFeedback(submission({ kind: "bug", text: "broken thing" }))
  assert.deepEqual(svc.listFeedback().items.map((i) => i.id), [1, 2])
  assert.equal(svc.claimFeedback({ kind: "bug" }).id, 2)
  const waited = await svc.waitForFeedback({ timeoutSeconds: 5 })
  assert.equal(waited.received, true)
  assert.equal(waited.item.id, 1)
  assert.equal(waited.item.status, "in_progress")
  assert.equal(svc.getFeedback("#1").status, "in_progress")
  await svc.destroy()
})

test("sessionChannelName slugifies session ids for Discord", () => {
  assert.equal(sessionChannelName("ses_ABC-123_x"), "ai-ses-abc-123-x")
  assert.equal(sessionChannelName("!!!"), "ai-session")
  assert.ok(sessionChannelName("s".repeat(500)).length <= 100)
})

test("sanitizeChannelName makes activity/project text Discord-safe", () => {
  assert.equal(
    sanitizeChannelName("Simple Communicate — Answering Discord Feedback!"),
    "simple-communicate-answering-discord-feedback",
  )
  assert.equal(sanitizeChannelName("##My Project: Doing_X  Now"), "my-project-doing-x-now")
  assert.equal(sanitizeChannelName("  already-fine-123  "), "already-fine-123")
  assert.equal(sanitizeChannelName("!!!"), "")
  assert.equal(sanitizeChannelName(""), "")
  const long = sanitizeChannelName("word ".repeat(60))
  assert.ok(long.length <= 100)
  assert.ok(!long.endsWith("-"))
})

test("promptSessionForItem asks the current session, once, and never creates a channel", async () => {
  const svc = serviceWithQueue()
  const calls = []
  svc.bindSessionHost({ promptSession: async (req) => void calls.push(req) })
  const item = svc.submitFeedback(submission())

  const noSession = await svc.promptSessionForItem(item)
  assert.deepEqual(noSession, { prompted: false, reason: "no-current-session" })
  assert.equal(calls.length, 0)

  svc.activeSessionID = "ses_a" // a tool call has revealed the current session
  const prompted = await svc.promptSessionForItem(item)
  assert.equal(prompted.prompted, true)
  assert.equal(prompted.sessionID, "ses_a")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionID, "ses_a")
  assert.match(calls[0].text, /#1/)
  assert.match(calls[0].text, /Will it rain\?/)
  assert.match(calls[0].text, /discord_answer_feedback 1/)
  assert.match(buildSessionPromptText(item), /via \/ask/)

  const again = await svc.promptSessionForItem(item)
  assert.equal(again.prompted, false)
  assert.equal(again.reason, "already-prompted")
  assert.equal(calls.length, 1)
  // Slash submissions prompt the session; they must never create its channel.
  assert.equal(svc.sessionChannels.list().length, 0)
  await svc.destroy()
})

test("prompt failure is reported, not thrown, and leaves the item queued", async () => {
  const svc = serviceWithQueue()
  svc.bindSessionHost({
    promptSession: async () => {
      throw new Error("session gone boom")
    },
  })
  svc.activeSessionID = "ses_a"
  const item = svc.submitFeedback(submission())
  const result = await svc.promptSessionForItem(item)
  assert.equal(result.prompted, false)
  assert.match(result.error, /session gone boom/)
  assert.equal(svc.feedback.get(1).status, "queued")
  await svc.destroy()
})

test("no prompt while the AI is already blocked in wait_for_feedback (it receives the item directly)", async () => {
  const svc = serviceWithQueue()
  const calls = []
  svc.bindSessionHost({ promptSession: async (req) => void calls.push(req) })
  svc.activeSessionID = "ses_a"
  const waiting = svc.waitForFeedback({ timeoutSeconds: 5 })
  const item = svc.submitFeedback(submission())
  const result = await svc.promptSessionForItem(item)
  assert.equal(result.prompted, false)
  assert.equal(result.reason, "ai-already-waiting")
  const got = await waiting
  assert.equal(got.received, true)
  assert.equal(got.item.id, item.id)
  assert.equal(got.item.status, "in_progress")
  assert.equal(calls.length, 0)
  await svc.destroy()
})

test("noteSession flushes already-queued items to a newly current session (once per session)", async () => {
  const svc = serviceWithQueue()
  const calls = []
  svc.bindSessionHost({ promptSession: async (req) => void calls.push(req) })
  svc.submitFeedback(submission()) // queued while no session was current
  await svc.noteSession("ses_a")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionID, "ses_a")
  assert.match(calls[0].text, /queued submission/)
  assert.match(calls[0].text, /#1/)
  await svc.noteSession("ses_a") // same session again: no re-prompt
  assert.equal(calls.length, 1)
  await svc.noteSession("ses_b") // a different current session gets it too
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionID, "ses_b")
  await svc.destroy()
})

test("session-channel chat relays as a queued chat item prompted to its session", async () => {
  const svc = serviceWithQueue(["owner-1"])
  const calls = []
  svc.bindSessionHost({ promptSession: async (req) => void calls.push(req) })
  svc.sessionChannels.set({ sessionID: "ses_root", channelId: "sess-chan", guildId: "g1", name: "ai-ses-root" })

  svc.handleIncomingMessage({
    id: "m1", channelId: "sess-chan",
    author: { id: "owner-1", username: "sam", bot: false },
    content: "hello from the session channel", createdTimestamp: Date.now(), url: "https://discord.example/m1",
  })
  await tick()
  const chats = svc.feedback.list({ status: "queued", kind: "chat" }).items
  assert.equal(chats.length, 1)
  assert.equal(chats[0].text, "hello from the session channel")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionID, "ses_root")
  assert.match(calls[0].text, /session channel/)
  assert.match(calls[0].text, /hello from the session channel/)

  // Strangers, bots, and non-session channels are buffered only — never relayed.
  svc.handleIncomingMessage({
    id: "m2", channelId: "sess-chan",
    author: { id: "stranger", username: "eve", bot: false },
    content: "sneaky", createdTimestamp: Date.now(),
  })
  svc.handleIncomingMessage({
    id: "m3", channelId: "sess-chan",
    author: { id: "otherbot", username: "botty", bot: true },
    content: "beep", createdTimestamp: Date.now(),
  })
  svc.handleIncomingMessage({
    id: "m4", channelId: "elsewhere",
    author: { id: "owner-1", username: "sam", bot: false },
    content: "wrong channel", createdTimestamp: Date.now(),
  })
  await tick()
  assert.equal(svc.feedback.list({ status: "all" }).items.length, 1)
  assert.equal(calls.length, 1)
  await svc.destroy()
})

test("a message consumed by a waiting ask/wait tool is not relayed a second time", async () => {
  const svc = serviceWithQueue()
  const calls = []
  svc.bindSessionHost({ promptSession: async (req) => void calls.push(req) })
  svc.sessionChannels.set({ sessionID: "ses_root", channelId: "sess-chan", guildId: "g1", name: "ai-ses-root" })
  const waiting = svc.waitForBufferedMessage("sess-chan", { timeoutSeconds: 5 })
  svc.handleIncomingMessage({
    id: "m1", channelId: "sess-chan",
    author: { id: "u1", username: "sam", bot: false },
    content: "the answer is 42", createdTimestamp: Date.now(),
  })
  assert.equal((await waiting)?.content, "the answer is 42")
  await tick()
  assert.equal(svc.feedback.list({ status: "all" }).items.length, 0)
  assert.equal(calls.length, 0)
  await svc.destroy()
})

test("ensureSessionChannel without a token fails soft (no throw, no channel)", async () => {
  const svc = serviceWithQueue()
  const result = await svc.ensureSessionChannel("ses_x")
  assert.equal(result.channel, null)
  assert.match(result.error, /No Discord bot token/)
  assert.equal(svc.sessionChannels.list().length, 0)
  svc.activeSessionID = "ses_x"
  const status = await svc.status()
  assert.match(String(status.sessionChannel.error), /No Discord bot token/)
  await svc.destroy()
})

test("status without a token explains setup and leaks nothing", async () => {
  const svc = serviceWith()
  const status = await svc.status()
  assert.equal(status.configured, false)
  assert.equal(status.connected, false)
  assert.match(String(status.hint), /npm run setup/)
  assert.ok(!("token" in status))
})
