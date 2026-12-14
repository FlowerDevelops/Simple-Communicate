import assert from "node:assert/strict"
import { existsSync, mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  FeedbackQueue,
  createFileFeedbackStore,
  createMemoryFeedbackStore,
  formatAge,
  normalizeFeedbackKind,
  parseFeedbackId,
  promptedSessionIds,
} from "../src/feedback.ts"

function queueWith(opts = {}, store = createMemoryFeedbackStore()) {
  let nowValue = 1_000_000
  const queue = new FeedbackQueue(store, { now: () => (nowValue += 1000), ...opts })
  return { queue, store }
}

const sample = (overrides = {}) => ({
  kind: "question",
  text: "Why did the deploy fail?",
  authorId: "u1",
  authorName: "sam",
  channelId: "chan-1",
  ...overrides,
})

test("enqueue assigns sequential ids, queues FIFO, and counts by status", () => {
  const { queue } = queueWith()
  const a = queue.enqueue(sample())
  const b = queue.enqueue(sample({ kind: "bug", text: "It broke" }))
  assert.equal(a.id, 1)
  assert.equal(b.id, 2)
  assert.equal(a.status, "queued")
  assert.deepEqual(queue.list().items.map((i) => i.id), [1, 2])
  assert.deepEqual(queue.list({ kind: "bug" }).items.map((i) => i.id), [2])
  assert.deepEqual(queue.list({ status: "pending" }).items.map((i) => i.id), [1, 2])
  assert.equal(queue.counts().pending, 2)
  assert.equal(queue.counts().queued, 2)
  assert.equal(queue.peekNext()?.id, 1)
})

test("enqueue validates text and applies kind normalization", () => {
  const { queue } = queueWith()
  assert.throws(() => queue.enqueue(sample({ text: "   " })), /empty/)
  assert.throws(() => queue.enqueue(sample({ text: "x".repeat(1001) })), /limit is 1000/)
  const item = queue.enqueue(sample({ kind: "Banana" }))
  assert.equal(item.kind, "other")
  assert.equal(normalizeFeedbackKind("BUG"), "bug")
  assert.equal(normalizeFeedbackKind(undefined), "other")
})

test("claim moves queued -> in_progress, is idempotent in progress, and claims oldest match", () => {
  const { queue } = queueWith()
  queue.enqueue(sample())
  queue.enqueue(sample({ kind: "idea", text: "dark mode pls" }))
  const claimed = queue.claim()
  assert.equal(claimed.id, 1)
  assert.equal(claimed.status, "in_progress")
  assert.ok(claimed.claimedAt)
  assert.equal(queue.claim(1).status, "in_progress") // re-claim is a no-op, not an error
  assert.equal(queue.claim(undefined, { kind: "idea" }).id, 2)
  assert.throws(() => queue.claim(), /nothing new/)
  assert.deepEqual(queue.list().items, []) // default list = queued only
  assert.equal(queue.list({ status: "in_progress" }).items.length, 2)
})

test("answer records delivery and moves to answered; terminal items reject answers/claims", () => {
  const { queue } = queueWith()
  const item = queue.enqueue(sample())
  queue.claim(item.id)
  const answered = queue.answer(item.id, { text: "  Because reasons.  ", delivery: "channel", channelId: "chan-1", messageId: "m9" })
  assert.equal(answered.status, "answered")
  assert.equal(answered.answer.text, "Because reasons.")
  assert.equal(answered.answer.delivery, "channel")
  // re-answering an answered item is allowed (correction), resolving is not reversible
  assert.equal(queue.answer(item.id, { text: "Correction: other reasons." }).status, "answered")
  queue.resolve(item.id, { by: "user:u1" })
  assert.throws(() => queue.answer(item.id, { text: "too late" }), /already resolved/)
  assert.throws(() => queue.claim(item.id), /already resolved/)
  assert.throws(() => queue.resolve(item.id, { by: "ai" }), /already resolved/)
})

test("resolve and dismiss record who closed the item and reject double-closing", () => {
  const { queue } = queueWith()
  const a = queue.enqueue(sample())
  const resolved = queue.resolve(a.id, { by: "user:u1", note: "fixed, thanks" })
  assert.equal(resolved.status, "resolved")
  assert.equal(resolved.resolution.by, "user:u1")
  assert.equal(resolved.resolution.note, "fixed, thanks")
  const b = queue.enqueue(sample({ text: "never mind" }))
  const dismissed = queue.resolve(b.id, { by: "user:u1", dismissed: true, note: "duplicate" })
  assert.equal(dismissed.status, "dismissed")
  assert.throws(() => queue.resolve(b.id, { by: "ai", dismissed: true }), /already dismissed/)
  assert.equal(queue.counts().pending, 0)
  assert.equal(queue.list({ status: "all" }).items.length, 2)
})

test("ids accept 42 / '42' / '#42' and reject junk; unknown ids explain where to look", () => {
  const { queue } = queueWith()
  queue.enqueue(sample())
  assert.equal(parseFeedbackId(1), 1)
  assert.equal(parseFeedbackId(" #1 "), 1)
  assert.throws(() => parseFeedbackId("abc"), /not a feedback id/)
  assert.throws(() => parseFeedbackId(0), /not a feedback id/)
  assert.equal(queue.get("#1").text, "Why did the deploy fail?")
  assert.throws(() => queue.get(99), /No feedback item #99.*list_feedback/s)
})

test("queue persists through the store and ids continue after reload", () => {
  const store = createMemoryFeedbackStore()
  const first = queueWith({}, store).queue
  first.enqueue(sample())
  first.claim(1)
  const second = queueWith({}, store).queue
  assert.equal(second.get(1).status, "in_progress")
  assert.equal(second.enqueue(sample({ text: "second question" })).id, 2)
})

test("file store writes 0600 JSON in a created directory and reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-queue-"))
  const path = join(dir, "nested", "queue.json")
  const queue = new FeedbackQueue(createFileFeedbackStore(path))
  queue.enqueue(sample({ isPrivate: true }))
  assert.ok(existsSync(path))
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const reloaded = new FeedbackQueue(createFileFeedbackStore(path))
  assert.equal(reloaded.get(1).isPrivate, true)
  assert.equal(reloaded.counts().queued, 1)
})

test("a corrupt stored queue starts empty with a loadError instead of crashing", () => {
  const { queue } = queueWith({}, createMemoryFeedbackStore("{not json"))
  assert.match(queue.loadError, /could not be read/)
  assert.equal(queue.counts().total, 0)
  assert.equal(queue.enqueue(sample()).id, 1)
})

test("persist failures are reported via callback but the in-memory queue keeps working", () => {
  const errors = []
  const store = { read: () => undefined, write: () => { throw new Error("disk full") } }
  const { queue } = queueWith({ onPersistError: (e) => errors.push(e.message) }, store)
  assert.equal(queue.enqueue(sample()).id, 1)
  assert.deepEqual(errors, ["disk full"])
  assert.equal(queue.get(1).status, "queued")
})

test("pending cap refuses new items; archive cap prunes oldest terminal items first", () => {
  const { queue: capped } = queueWith({ maxPending: 2 })
  capped.enqueue(sample())
  capped.enqueue(sample())
  assert.throws(() => capped.enqueue(sample()), /already has 2 pending/)

  const { queue } = queueWith({ maxItems: 3, maxPending: 10 })
  queue.enqueue(sample())
  queue.enqueue(sample())
  queue.enqueue(sample())
  queue.resolve(1, { by: "user:u1" })
  const fourth = queue.enqueue(sample({ text: "fourth" }))
  assert.equal(fourth.id, 4)
  assert.equal(queue.counts().total, 3) // resolved #1 was pruned, pending kept
  assert.throws(() => queue.get(1), /No feedback item #1/)
  assert.equal(queue.get(4).status, "queued")
})

test("waitForNext returns an already-queued item immediately (claimed atomically)", async () => {
  const { queue } = queueWith()
  queue.enqueue(sample())
  const item = await queue.waitForNext({}, { timeoutMs: 5000 })
  assert.equal(item.id, 1)
  assert.equal(item.status, "in_progress")
  assert.equal(queue.counts().in_progress, 1)
})

test("waitForNext peek mode does not claim", async () => {
  const { queue } = queueWith()
  queue.enqueue(sample())
  const item = await queue.waitForNext({}, { timeoutMs: 5000, claim: false })
  assert.equal(item.status, "queued")
  assert.equal(queue.get(1).status, "queued")
})

test("waitForNext wakes on the next matching enqueue and ignores other kinds", async () => {
  const { queue } = queueWith()
  const waiting = queue.waitForNext({ kind: "question" }, { timeoutMs: 5000 })
  queue.enqueue(sample({ kind: "praise", text: "nice bot" }))
  queue.enqueue(sample({ kind: "question", text: "actual question" }))
  const item = await waiting
  assert.equal(item.kind, "question")
  assert.equal(item.status, "in_progress")
})

test("waitForNext times out and honours abort", async () => {
  const { queue } = queueWith()
  assert.equal(await queue.waitForNext({}, { timeoutMs: 30 }), null)
  const controller = new AbortController()
  const waiting = queue.waitForNext({}, { timeoutMs: 5000, signal: controller.signal })
  controller.abort()
  assert.equal(await waiting, null)
})

test("attachSourceMessage records the ack message for later reply targeting", () => {
  const { queue } = queueWith()
  queue.enqueue(sample())
  const item = queue.attachSourceMessage(1, "m123", "https://discord.example/m123")
  assert.equal(item.sourceMessageId, "m123")
  assert.equal(item.sourceMessageUrl, "https://discord.example/m123")
  assert.equal(item.status, "queued")
})

test("markPrompted records which session was asked, without changing status", () => {
  const { queue } = queueWith()
  queue.enqueue(sample())
  const item = queue.markPrompted(1, "ses_a")
  assert.equal(item.status, "queued")
  assert.deepEqual(promptedSessionIds(item), ["ses_a"])
  queue.markPrompted(1, "ses_b")
  assert.deepEqual(promptedSessionIds(queue.get(1)), ["ses_a", "ses_b"])
})

test("formatAge renders human ages", () => {
  const now = 10_000_000
  assert.equal(formatAge(now - 5_000, now), "just now")
  assert.equal(formatAge(now - 5 * 60_000, now), "5m ago")
  assert.equal(formatAge(now - 3 * 3_600_000, now), "3h ago")
  assert.equal(formatAge(now - 2 * 86_400_000, now), "2d ago")
})
