import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/**
 * The queued feedback/questions inbox.
 *
 * Humans submit items from Discord (`/ask`, `/feedback` — see service.ts);
 * the AI picks them up with the `discord_*feedback*` tools. Items live in a
 * small JSON file OUTSIDE the workspace (next to token.txt/config.json,
 * mode 0600) so a question typed while OpenCode is closed is still there —
 * queued — when the AI next runs, instead of vanishing with the process.
 *
 * Lifecycle: queued -> in_progress (claimed by the AI) -> answered (the AI
 * posted a reply in Discord) -> resolved, or dismissed, at any non-terminal
 * step. Terminal items stay readable but no longer count as pending.
 *
 * This module is Discord-free on purpose: the queue logic is unit-tested
 * without a bot connection, and the store is injectable (file or memory).
 */

export type FeedbackKind = "question" | "bug" | "idea" | "praise" | "other" | "chat"
export type FeedbackStatus = "queued" | "in_progress" | "answered" | "resolved" | "dismissed"
/** `pending` = queued + in_progress + answered; `all` = everything kept. */
export type FeedbackStatusFilter = FeedbackStatus | "pending" | "all"

export const FEEDBACK_KINDS: readonly FeedbackKind[] = ["question", "bug", "idea", "praise", "other", "chat"]
export const FEEDBACK_STATUSES: readonly FeedbackStatus[] = ["queued", "in_progress", "answered", "resolved", "dismissed"]
export const MAX_FEEDBACK_TEXT = 1000
export const DEFAULT_MAX_QUEUE_ITEMS = 1000
export const DEFAULT_MAX_PENDING_ITEMS = 100

export interface FeedbackEvent {
  at: number
  action: "queued" | "claimed" | "answered" | "resolved" | "dismissed" | "message_attached" | "prompted"
  actor: string
  note?: string
}

/** True when this item was already delivered to the given OpenCode session as a prompt. */
export function promptedSessionIds(item: FeedbackItem): string[] {
  return item.events
    .filter((e) => e.action === "prompted" && e.actor.startsWith("session:"))
    .map((e) => e.actor.slice("session:".length))
}

export interface FeedbackAnswer {
  text: string
  /** Recorded-at timestamp (ms); stamped by FeedbackQueue.answer when omitted. */
  at?: number
  /** How the answer reached Discord. */
  delivery?: "channel" | "dm"
  channelId?: string
  messageId?: string
}

export interface FeedbackItem {
  id: number
  kind: FeedbackKind
  text: string
  authorId: string
  authorName: string
  channelId: string
  guildId?: string
  /** The bot's acknowledgement message for this item, when Discord gave one. */
  sourceMessageId?: string
  sourceMessageUrl?: string
  isPrivate: boolean
  status: FeedbackStatus
  createdAt: number
  updatedAt: number
  claimedAt?: number
  answer?: FeedbackAnswer
  resolution?: { note?: string; at: number; by: string }
  events: FeedbackEvent[]
}

export interface EnqueueFeedbackInput {
  kind: FeedbackKind
  text: string
  authorId: string
  authorName: string
  channelId: string
  guildId?: string
  sourceMessageId?: string
  sourceMessageUrl?: string
  isPrivate?: boolean
}

export interface FeedbackFilter {
  status?: FeedbackStatusFilter
  kind?: FeedbackKind
  channelId?: string
  authorId?: string
  limit?: number
}

export interface FeedbackCounts extends Record<FeedbackStatus, number> {
  pending: number
  total: number
}

/** Persistence behind the queue. `read` returns undefined when nothing is stored yet. */
export interface FeedbackStore {
  read(): string | undefined
  write(text: string): void
}

/** In-memory store (tests, ephemeral use). */
export function createMemoryFeedbackStore(initial?: string): FeedbackStore & { text: string | undefined } {
  const store: FeedbackStore & { text: string | undefined } = {
    text: initial,
    read: () => store.text,
    write: (text: string) => {
      store.text = text
    },
  }
  return store
}

/**
 * File store: atomic replace via a temp file in the same directory, 0600
 * contents in a 0700 directory — same posture as token.txt/config.json,
 * even though feedback text is not a secret.
 */
export function createFileFeedbackStore(path: string): FeedbackStore {
  return {
    read() {
      try {
        if (!existsSync(path)) return undefined
        const text = readFileSync(path, "utf8")
        return text.length > 0 ? text : undefined
      } catch {
        return undefined
      }
    },
    write(text: string) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`
      writeFileSync(tmp, text, { mode: 0o600 })
      renameSync(tmp, path)
      try {
        chmodSync(path, 0o600)
      } catch {
        /* best-effort on platforms without POSIX modes */
      }
    },
  }
}

/** Any reasonable spelling of a queue reference: 42, "42", "#42". */
export function parseFeedbackId(value: number | string): number {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value > 0) return value
    throw new Error(`"${String(value)}" is not a feedback id. Use the number from the queue, e.g. 42 or #42 (see discord_list_feedback / /queue).`)
  }
  const m = /^#?(\d+)$/.exec(String(value).trim())
  if (!m) {
    throw new Error(`"${String(value)}" is not a feedback id. Use the number from the queue, e.g. 42 or #42 (see discord_list_feedback / /queue).`)
  }
  return Number(m[1])
}

export function normalizeFeedbackKind(value: unknown): FeedbackKind {
  const v = String(value ?? "").trim().toLowerCase()
  return (FEEDBACK_KINDS as readonly string[]).includes(v) ? (v as FeedbackKind) : "other"
}

export function isTerminalStatus(status: FeedbackStatus): boolean {
  return status === "resolved" || status === "dismissed"
}

export function formatAge(timestamp: number, now = Date.now()): string {
  const secs = Math.max(0, Math.floor((now - timestamp) / 1000))
  if (secs < 60) return "just now"
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

interface QueueWaiter {
  kind?: FeedbackKind
  channelId?: string
  authorId?: string
  claim: boolean
  resolve: (item: FeedbackItem | null) => void
  timer: ReturnType<typeof setTimeout> | null
  cleanup: () => void
}

interface StoredQueue {
  version: 1
  nextId: number
  items: FeedbackItem[]
}

export interface FeedbackQueueOptions {
  now?: () => number
  maxItems?: number
  maxPending?: number
  /** Called (token-free, queue-side message) when persisting fails; the in-memory queue keeps working. */
  onPersistError?: (error: Error) => void
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function matchesWaiter(waiter: { kind?: FeedbackKind; channelId?: string; authorId?: string }, item: FeedbackItem): boolean {
  if (waiter.kind && item.kind !== waiter.kind) return false
  if (waiter.channelId && item.channelId !== waiter.channelId) return false
  if (waiter.authorId && item.authorId !== waiter.authorId) return false
  return true
}

export class FeedbackQueue {
  /** Set when the stored file existed but could not be understood (queue started empty rather than crashing). */
  readonly loadError: string | undefined
  private readonly store: FeedbackStore
  private readonly now: () => number
  private readonly maxItems: number
  private readonly maxPending: number
  private readonly onPersistError?: (error: Error) => void
  private items: FeedbackItem[] = []
  private nextId = 1
  private waiters = new Set<QueueWaiter>()

  constructor(store: FeedbackStore, opts: FeedbackQueueOptions = {}) {
    this.store = store
    this.now = opts.now ?? Date.now
    this.maxItems = opts.maxItems ?? DEFAULT_MAX_QUEUE_ITEMS
    this.maxPending = opts.maxPending ?? DEFAULT_MAX_PENDING_ITEMS
    this.onPersistError = opts.onPersistError

    const raw = store.read()
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw) as StoredQueue
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
          throw new Error("stored queue has no items array")
        }
        this.items = parsed.items.filter(
          (i): i is FeedbackItem =>
            !!i && typeof i === "object" && typeof i.id === "number" && typeof i.text === "string" && (FEEDBACK_STATUSES as readonly string[]).includes(i.status),
        )
        const maxId = this.items.reduce((max, i) => Math.max(max, i.id), 0)
        const storedNext = typeof parsed.nextId === "number" && parsed.nextId > 0 ? Math.floor(parsed.nextId) : 0
        this.nextId = Math.max(storedNext, maxId + 1)
      } catch (error) {
        this.items = []
        this.nextId = 1
        this.loadError = `Stored feedback queue could not be read (${error instanceof Error ? error.message : String(error)}); starting with an empty queue. The old file was left untouched until the next change overwrites it.`
      }
    }
  }

  // -- queries ------------------------------------------------------------------

  counts(): FeedbackCounts {
    const counts: FeedbackCounts = { queued: 0, in_progress: 0, answered: 0, resolved: 0, dismissed: 0, pending: 0, total: this.items.length }
    for (const item of this.items) counts[item.status]++
    counts.pending = counts.queued + counts.in_progress + counts.answered
    return counts
  }

  list(filter: FeedbackFilter = {}): { items: FeedbackItem[]; counts: FeedbackCounts } {
    const status = filter.status ?? "queued"
    let items = this.items.filter((item) => {
      if (status === "pending") {
        if (isTerminalStatus(item.status)) return false
      } else if (status !== "all" && item.status !== status) {
        return false
      }
      if (filter.kind && item.kind !== filter.kind) return false
      if (filter.channelId && item.channelId !== filter.channelId) return false
      if (filter.authorId && item.authorId !== filter.authorId) return false
      return true
    })
    items = [...items].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
    const limit = filter.limit !== undefined ? Math.min(100, Math.max(1, Math.floor(filter.limit) || 20)) : undefined
    if (limit !== undefined) items = items.slice(0, limit)
    return { items: items.map((i) => clone(i)), counts: this.counts() }
  }

  get(id: number | string): FeedbackItem {
    const wanted = parseFeedbackId(id)
    const item = this.items.find((i) => i.id === wanted)
    if (!item) {
      throw new Error(`No feedback item #${wanted} in the queue. Use discord_list_feedback (or /queue in Discord) to see current ids.`)
    }
    return clone(item)
  }

  peekNext(filter: Pick<FeedbackFilter, "kind" | "channelId" | "authorId"> = {}): FeedbackItem | null {
    const next = this.items
      .filter((i) => i.status === "queued")
      .filter((i) => matchesWaiter(filter, i))
      .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)[0]
    return next ? clone(next) : null
  }

  // -- mutations ------------------------------------------------------------------

  enqueue(input: EnqueueFeedbackInput): FeedbackItem {
    const text = input.text.trim()
    if (!text) throw new Error("Feedback/question text is empty — type what you want to tell the AI.")
    if (text.length > MAX_FEEDBACK_TEXT) {
      throw new Error(`Feedback/question is ${text.length} chars; the limit is ${MAX_FEEDBACK_TEXT}. Please shorten it.`)
    }
    if (!input.authorId) throw new Error("Cannot queue feedback without an author id.")
    if (this.counts().pending >= this.maxPending) {
      throw new Error(
        `The feedback queue already has ${this.maxPending} pending items — let the AI clear some (discord_list_feedback / answer_feedback) before queuing more.`,
      )
    }
    this.pruneTerminalOverflow()
    const at = this.now()
    const item: FeedbackItem = {
      id: this.nextId++,
      kind: normalizeFeedbackKind(input.kind),
      text,
      authorId: input.authorId,
      authorName: input.authorName || input.authorId,
      channelId: input.channelId,
      ...(input.guildId ? { guildId: input.guildId } : {}),
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.sourceMessageUrl ? { sourceMessageUrl: input.sourceMessageUrl } : {}),
      isPrivate: Boolean(input.isPrivate),
      status: "queued",
      createdAt: at,
      updatedAt: at,
      events: [{ at, action: "queued", actor: input.authorId }],
    }
    this.items.push(item)
    this.persist()
    this.notifyWaiters(item)
    return clone(item)
  }

  /** Record the acknowledgement message Discord created for an item (reply target for answers). */
  attachSourceMessage(id: number | string, messageId: string, url?: string): FeedbackItem {
    const item = this.findMutable(id)
    item.sourceMessageId = messageId
    if (url) item.sourceMessageUrl = url
    item.updatedAt = this.now()
    item.events.push({ at: item.updatedAt, action: "message_attached", actor: "discord" })
    this.persist()
    return clone(item)
  }

  /** Claim one item (by id) or the oldest queued match. Re-claiming an in-progress item is a no-op. */
  claim(id?: number | string, filter: Pick<FeedbackFilter, "kind" | "channelId" | "authorId"> = {}): FeedbackItem {
    if (id !== undefined) {
      const item = this.findMutable(id)
      if (item.status === "in_progress") return clone(item)
      if (item.status !== "queued") {
        throw new Error(`Feedback #${item.id} is already ${item.status} and cannot be claimed.`)
      }
      return clone(this.markClaimed(item))
    }
    const next = this.items
      .filter((i) => i.status === "queued")
      .filter((i) => matchesWaiter(filter, i))
      .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)[0]
    if (!next) throw new Error("No queued feedback/question items match — the queue has nothing new for the AI.")
    return clone(this.markClaimed(next))
  }

  /** Record that this item was prompted into an OpenCode session (prevents duplicate prompts to that session). */
  markPrompted(id: number | string, sessionID: string): FeedbackItem {
    const item = this.findMutable(id)
    const at = this.now()
    item.updatedAt = at
    item.events.push({ at, action: "prompted", actor: `session:${sessionID}` })
    this.persist()
    return clone(item)
  }

  /** Record the AI's answer. Delivery to Discord happens in the service BEFORE this is called. */
  answer(id: number | string, answer: FeedbackAnswer, actor = "ai"): FeedbackItem {
    const item = this.findMutable(id)
    if (isTerminalStatus(item.status)) {
      throw new Error(`Feedback #${item.id} is already ${item.status}; it cannot be (re-)answered. See discord_get_feedback for its history.`)
    }
    if (!answer.text.trim()) throw new Error(`Cannot answer feedback #${item.id} with an empty answer.`)
    const at = this.now()
    item.answer = { ...answer, text: answer.text.trim(), at }
    item.status = "answered"
    item.updatedAt = at
    item.events.push({ at, action: "answered", actor, note: answer.delivery })
    this.persist()
    return clone(item)
  }

  resolve(id: number | string, opts: { by: string; note?: string; dismissed?: boolean }): FeedbackItem {
    const item = this.findMutable(id)
    if (isTerminalStatus(item.status)) {
      throw new Error(`Feedback #${item.id} is already ${item.status}${item.resolution ? ` (by ${item.resolution.by})` : ""}; nothing to change.`)
    }
    const at = this.now()
    item.status = opts.dismissed ? "dismissed" : "resolved"
    item.resolution = { by: opts.by, at, ...(opts.note?.trim() ? { note: opts.note.trim() } : {}) }
    item.updatedAt = at
    item.events.push({ at, action: item.status, actor: opts.by, ...(opts.note?.trim() ? { note: opts.note.trim() } : {}) })
    this.persist()
    return clone(item)
  }

  /**
   * Wait for the next queued item (optionally claiming it atomically).
   * Resolves immediately with the oldest queued match, on the next enqueue,
   * on timeout, or with null when aborted/destroyed.
   */
  waitForNext(
    filter: Pick<FeedbackFilter, "kind" | "channelId" | "authorId"> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal; claim?: boolean } = {},
  ): Promise<FeedbackItem | null> {
    const existing = filter && (opts.claim ?? true) ? this.tryClaimNext(filter) : this.peekNext(filter)
    if (existing) return Promise.resolve(existing)

    const timeoutMs = opts.timeoutMs ?? 300_000
    if (timeoutMs <= 0) return Promise.resolve(null)
    if (opts.signal?.aborted) return Promise.resolve(null)

    return new Promise<FeedbackItem | null>((resolvePromise) => {
      const waiter: QueueWaiter = {
        kind: filter.kind,
        channelId: filter.channelId,
        authorId: filter.authorId,
        claim: opts.claim ?? true,
        resolve: resolvePromise,
        timer: null,
        cleanup: () => {
          opts.signal?.removeEventListener("abort", onAbort)
        },
      }
      const finish = (item: FeedbackItem | null) => {
        this.waiters.delete(waiter)
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.cleanup()
        resolvePromise(item)
      }
      const onAbort = () => finish(null)
      waiter.timer = setTimeout(() => finish(null), timeoutMs)
      // A submit racing registration may already be queued.
      const raced = this.peekNext(filter)
      if (raced) {
        if (waiter.timer) clearTimeout(waiter.timer)
        if (waiter.claim) {
          waiter.cleanup()
          resolvePromise(clone(this.markClaimed(this.findMutable(raced.id))))
          return
        }
        finish(raced)
        return
      }
      this.waiters.add(waiter)
      opts.signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  /** Wake every waiter with null (used on shutdown). */
  destroy(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.cleanup()
      waiter.resolve(null)
    }
    this.waiters.clear()
  }

  // -- internals ------------------------------------------------------------------

  private findMutable(id: number | string): FeedbackItem {
    const wanted = parseFeedbackId(id)
    const item = this.items.find((i) => i.id === wanted)
    if (!item) {
      throw new Error(`No feedback item #${wanted} in the queue. Use discord_list_feedback (or /queue in Discord) to see current ids.`)
    }
    return item
  }

  private markClaimed(item: FeedbackItem): FeedbackItem {
    const at = this.now()
    item.status = "in_progress"
    item.claimedAt = at
    item.updatedAt = at
    item.events.push({ at, action: "claimed", actor: "ai" })
    this.persist()
    return item
  }

  private tryClaimNext(filter: Pick<FeedbackFilter, "kind" | "channelId" | "authorId">): FeedbackItem | null {
    const next = this.peekNext(filter)
    return next ? clone(this.markClaimed(this.findMutable(next.id))) : null
  }

  private notifyWaiters(item: FeedbackItem): void {
    for (const waiter of [...this.waiters]) {
      if (!matchesWaiter(waiter, item)) continue
      this.waiters.delete(waiter)
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.cleanup()
      if (waiter.claim) {
        // Claim synchronously before resolving so no second waiter/tool can grab it.
        const current = this.items.find((i) => i.id === item.id)
        waiter.resolve(current && current.status === "queued" ? clone(this.markClaimed(current)) : clone(item))
      } else {
        waiter.resolve(clone(item))
      }
    }
  }

  private pruneTerminalOverflow(): void {
    if (this.items.length < this.maxItems) return
    const terminalOldestFirst = this.items
      .filter((i) => isTerminalStatus(i.status))
      .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
    for (const old of terminalOldestFirst) {
      if (this.items.length < this.maxItems) break
      this.items = this.items.filter((i) => i.id !== old.id)
    }
    if (this.items.length >= this.maxItems) {
      throw new Error(
        `The feedback archive is full (${this.maxItems} items, all still pending). Let the AI answer/resolve some items, or raise the cap — new feedback is not being dropped silently.`,
      )
    }
  }

  private persist(): void {
    try {
      const payload: StoredQueue = { version: 1, nextId: this.nextId, items: this.items }
      this.store.write(JSON.stringify(payload, null, 2))
    } catch (error) {
      // The in-memory queue remains authoritative for this session; surface the failure via the callback.
      this.onPersistError?.(error instanceof Error ? error : new Error(String(error)))
    }
  }
}
