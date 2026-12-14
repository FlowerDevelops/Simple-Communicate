import { randomUUID } from "node:crypto"
import { statSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ComponentType,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  Partials,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  ChannelType,
} from "discord.js"
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  DMChannel,
  Guild,
  GuildTextBasedChannel,
  Interaction,
  Message,
  MessageComponentInteraction,
  StringSelectMenuInteraction,
  TextChannel,
  ThreadChannel,
} from "discord.js"
import { authorAllowed, redactSecrets, sanitizeError, SETUP_HINT } from "./config.ts"
import type { ResolvedConfig } from "./config.ts"
import {
  FEEDBACK_KINDS,
  FeedbackQueue,
  createFileFeedbackStore,
  formatAge,
  isTerminalStatus,
  normalizeFeedbackKind,
  parseFeedbackId,
} from "./feedback.ts"
import type { EnqueueFeedbackInput, FeedbackItem, FeedbackKind, FeedbackStatusFilter } from "./feedback.ts"

export const DISCORD_MESSAGE_LIMIT = 2000
export const DEFAULT_TIMEOUT_SECONDS = 300
export const MAX_TIMEOUT_SECONDS = 3600
const MAX_BUFFERED_MESSAGES = 500
const MAX_FILE_BYTES = 25 * 1024 * 1024

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without Discord)
// ---------------------------------------------------------------------------

/** Split text into <=limit-char chunks, preferring newline/space breaks. */
export function chunkText(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  if (text.length === 0) return []
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit)
    if (cut < limit * 0.4) cut = rest.lastIndexOf(" ", limit)
    if (cut < limit * 0.4) cut = limit
    // Never split a surrogate pair.
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, "")
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks
}

export function clampTimeoutSeconds(value: unknown, fallback = DEFAULT_TIMEOUT_SECONDS): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(5, Math.floor(n)))
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

const NAMED_COLORS: Record<string, number> = {
  blurple: 0x5865f2,
  green: 0x57f287,
  success: 0x57f287,
  yellow: 0xfee75c,
  warning: 0xfee75c,
  orange: 0xe67e22,
  red: 0xed4245,
  error: 0xed4245,
  danger: 0xed4245,
  purple: 0x9b59b6,
  blue: 0x3498db,
  grey: 0x95a5a6,
  gray: 0x95a5a6,
  white: 0xffffff,
}

export function parseColor(value: unknown, fallback = 0x5865f2): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(0xffffff, Math.floor(value)))
  }
  if (typeof value === "string") {
    const v = value.trim().toLowerCase().replace(/^#/, "")
    if (/^[0-9a-f]{6}$/.test(v)) return parseInt(v, 16)
    const named = NAMED_COLORS[v]
    if (named !== undefined) return named
  }
  return fallback
}

export function normalizeChannelName(name: string): string {
  return name.trim().replace(/^#+/, "").toLowerCase()
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

// ---------------------------------------------------------------------------
// Slash commands: the human -> AI feedback/questions entry point
// ---------------------------------------------------------------------------

export const FEEDBACK_BUTTON_DONE_PREFIX = "scfb:done:"
export const FEEDBACK_BUTTON_DISMISS_PREFIX = "scfb:dismiss:"

export const FEEDBACK_KIND_LABELS: Record<FeedbackKind, string> = {
  question: "Question",
  bug: "Bug report",
  idea: "Idea",
  praise: "Praise",
  other: "Feedback",
}

const FEEDBACK_STATUS_LABELS: Record<string, string> = {
  queued: "📥 Queued for the AI",
  in_progress: "🔧 With the AI — being worked on",
  answered: "💬 Answered — awaiting your ✓",
  resolved: "✅ Done",
  dismissed: "🗑️ Dismissed",
}

export interface SlashCommandDefinition {
  name: string
  toJSON: () => ReturnType<SlashCommandBuilder["toJSON"]>
}

const PRIVATE_OPTION_DESCRIPTION = "Only you + the AI: acknowledgement is ephemeral and the answer arrives by DM."

/** The Discord application commands people use to reach the AI. Built fresh so registration/tests share one definition. */
export function buildSlashCommands(): SlashCommandDefinition[] {
  const commands: SlashCommandDefinition[] = [
    new SlashCommandBuilder()
      .setName("ask")
      .setDescription("Ask the AI a question — it is queued and the AI answers here")
      .addStringOption((o) => o.setName("question").setDescription("Your question for the AI").setRequired(true).setMaxLength(1000))
      .addBooleanOption((o) => o.setName("private").setDescription(PRIVATE_OPTION_DESCRIPTION)) as SlashCommandDefinition,
    new SlashCommandBuilder()
      .setName("feedback")
      .setDescription("Send feedback to the AI — queued for the AI to read and act on")
      .addStringOption((o) => o.setName("message").setDescription("What you want to tell the AI").setRequired(true).setMaxLength(1000))
      .addStringOption((o) =>
        o
          .setName("kind")
          .setDescription("What kind of feedback (default: other)")
          .addChoices(
            { name: "🐛 Bug report", value: "bug" },
            { name: "💡 Idea", value: "idea" },
            { name: "👍 Praise", value: "praise" },
            { name: "📝 Other", value: "other" },
          ),
      )
      .addBooleanOption((o) => o.setName("private").setDescription(PRIVATE_OPTION_DESCRIPTION)) as SlashCommandDefinition,
    new SlashCommandBuilder().setName("queue").setDescription("Show feedback/questions waiting for the AI"),
    new SlashCommandBuilder()
      .setName("feedback-status")
      .setDescription("Check one queued feedback/question by its number, e.g. 42")
      .addStringOption((o) => o.setName("id").setDescription("Queue number, e.g. 42").setRequired(true)),
    new SlashCommandBuilder()
      .setName("feedback-done")
      .setDescription("Mark a feedback/question resolved, e.g. after the AI answered it")
      .addStringOption((o) => o.setName("id").setDescription("Queue number, e.g. 42").setRequired(true))
      .addStringOption((o) => o.setName("note").setDescription("Optional closing note").setMaxLength(500)),
    new SlashCommandBuilder()
      .setName("feedback-dismiss")
      .setDescription("Dismiss a queued feedback/question the AI no longer needs")
      .addStringOption((o) => o.setName("id").setDescription("Queue number, e.g. 42").setRequired(true))
      .addStringOption((o) => o.setName("reason").setDescription("Optional reason").setMaxLength(500)),
    new SlashCommandBuilder().setName("feedback-help").setDescription("How /ask and /feedback queueing for the AI works"),
  ]
  return commands
}

export const FEEDBACK_COMMAND_NAMES: readonly string[] = buildSlashCommands().map((b) => b.name)

/** Reduce a command (builder JSON or Discord's fetched copy) to the fields we set, for change detection. */
export function normalizeSlashCommandData(command: unknown): unknown {
  const c = (command ?? {}) as Record<string, any>
  const options = Array.isArray(c.options)
    ? c.options.map((raw: any) => {
        const o = (raw ?? {}) as Record<string, any>
        return {
          type: o.type ?? null,
          name: o.name ?? null,
          description: o.description ?? "",
          required: Boolean(o.required),
          autocomplete: Boolean(o.autocomplete),
          max_length: o.max_length ?? o.maxLength ?? null,
          min_length: o.min_length ?? o.minLength ?? null,
          choices: Array.isArray(o.choices) ? o.choices.map((ch: any) => ({ name: ch?.name ?? null, value: ch?.value ?? null })) : [],
        }
      })
    : []
  return { name: c.name ?? null, description: c.description ?? "", type: c.type ?? 1, options }
}

/** True when Discord already has exactly the commands we would register (avoids burning PUT quota on every reload). */
export function sameSlashCommandSet(existing: unknown[], desired: unknown[]): boolean {
  const norm = (list: unknown[]) =>
    list.map((c) => JSON.stringify(normalizeSlashCommandData(c))).sort()
  const a = norm(existing)
  const b = norm(desired)
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** The messages answer_feedback sends for an item: header + chunked answer + a close-the-loop footer. */
export function buildAnswerChunks(item: Pick<FeedbackItem, "id" | "kind" | "text">, answer: string): string[] {
  const label = FEEDBACK_KIND_LABELS[item.kind] ?? "Feedback"
  const chunks = chunkText(`🤖 **Answer to your ${label.toLowerCase()} #${item.id}**\n\n${answer.trim()}`)
  const footer = `\n\n—\nSatisfied? Close the loop with \`/feedback-done ${item.id}\` (or the Done button on the original card).`
  const last = chunks[chunks.length - 1] ?? ""
  if (last.length + footer.length <= DISCORD_MESSAGE_LIMIT) {
    chunks[chunks.length - 1] = `${last}${footer}`
  } else {
    chunks.push(footer.trim())
  }
  return chunks
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BufferedMessage {
  id: string
  channelId: string
  authorId: string
  authorName: string
  content: string
  isBot: boolean
  timestamp: number
  url?: string
}

export interface SentMessage {
  id: string
  channelId: string
  url: string
  content: string
}

export interface ChoiceOption {
  label: string
  value?: string
  description?: string
  emoji?: string
  style?: "primary" | "secondary" | "success" | "danger"
}

export interface AskTextOptions {
  channelId?: string
  timeoutSeconds?: number
  contains?: string
  includeBots?: boolean
  signal?: AbortSignal
}

export interface AskTextResult {
  answered: boolean
  text?: string
  authorId?: string
  authorName?: string
  messageId?: string
  channelId?: string
  timedOut?: boolean
  aborted?: boolean
}

export interface ChoiceResult {
  answered: boolean
  value?: string
  label?: string
  userId?: string
  userName?: string
  messageId?: string
  channelId?: string
  timedOut?: boolean
  aborted?: boolean
}

export interface QuestionnaireQuestion {
  key: string
  label: string
  type: "text" | "choice" | "select" | "confirm"
  options?: ChoiceOption[]
  required?: boolean
  timeoutSeconds?: number
}

export type UpdateLevel = "info" | "success" | "warning" | "error" | "urgent"

const LEVEL_META: Record<UpdateLevel, { emoji: string; color: number; label: string }> = {
  info: { emoji: "ℹ️", color: 0x5865f2, label: "Info" },
  success: { emoji: "✅", color: 0x57f287, label: "Done" },
  warning: { emoji: "⚠️", color: 0xfee75c, label: "Warning" },
  error: { emoji: "❌", color: 0xed4245, label: "Error" },
  urgent: { emoji: "🚨", color: 0xed4245, label: "Urgent" },
}

/** A channel the bot can post plain messages in (excludes the partial group-DM type). */
type AnyTextChannel = GuildTextBasedChannel | DMChannel | ThreadChannel

interface Waiter {
  predicate: (msg: BufferedMessage) => boolean
  resolve: (msg: BufferedMessage) => void
  timer: ReturnType<typeof setTimeout>
  onAbort?: () => void
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class DiscordCommunicateService {
  readonly config: ResolvedConfig
  /** Persistent queue of Discord-submitted feedback/questions (survives restarts; see feedback.ts). */
  readonly feedback: FeedbackQueue
  private client: Client | null = null
  private connectPromise: Promise<Client> | null = null
  private buffer: BufferedMessage[] = []
  private waiters = new Set<Waiter>()
  private destroyed = false

  constructor(config: ResolvedConfig) {
    this.config = config
    this.feedback = new FeedbackQueue(createFileFeedbackStore(config.queueFile), {
      onPersistError: (error) => {
        console.error(`[simple-communicate] Could not persist the feedback queue to ${config.queueFile}: ${sanitizeError(error, config.token)}`)
      },
    })
    if (this.feedback.loadError) {
      console.error(`[simple-communicate] Feedback queue: ${this.feedback.loadError} (${config.queueFile})`)
    }
  }

  // -- connection -----------------------------------------------------------

  get connected(): boolean {
    return this.client !== null && this.client.isReady()
  }

  /** Connect (once). Retries from scratch after a failed attempt. Never logs the token. */
  async connect(): Promise<Client> {
    if (this.client && this.client.isReady()) return this.client
    if (this.connectPromise) return this.connectPromise
    if (!this.config.token) throw new Error(SETUP_HINT)
    this.destroyed = false
    const token = this.config.token

    this.connectPromise = (async () => {
      const client = new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.MessageContent,
          GatewayIntentBits.DirectMessages,
        ],
        partials: [Partials.Channel, Partials.Message, Partials.User],
      })
      client.on(Events.MessageCreate, (message) => {
        this.handleIncomingMessage(message)
      })
      if (this.config.slashCommandsEnabled) {
        client.on(Events.InteractionCreate, (interaction) => {
          void this.handleInteraction(interaction).catch((error) => {
            console.error(`[simple-communicate] Slash command handling failed: ${sanitizeError(error, token)}`)
          })
        })
        client.on(Events.GuildCreate, (guild) => {
          if (this.config.slashCommandScope === "global") return
          void this.registerSlashCommandsForGuild(client, guild).catch((error) => {
            console.error(`[simple-communicate] Slash command registration failed for a new guild: ${sanitizeError(error, token)}`)
          })
        })
      }
      try {
        await client.login(token)
      } catch (error) {
        try {
          client.destroy()
        } catch {
          /* ignore */
        }
        this.client = null
        throw new Error(
          `Could not connect to Discord with the configured bot token. Check the token is valid, the bot is invited to the guild, and the Message Content intent is enabled in the Discord developer portal. (${sanitizeError(error, token)})`,
        )
      }
      this.client = client
      if (this.config.slashCommandsEnabled) {
        // Fire-and-forget: tools stay usable while Discord propagates registrations.
        void this.registerSlashCommands(client).catch((error) => {
          console.error(`[simple-communicate] Slash command registration failed: ${sanitizeError(error, token)}`)
        })
      }
      return client
    })()

    try {
      return await this.connectPromise
    } finally {
      // Allow the next call to retry after failure, keep the fast path after success.
      if (!this.client) this.connectPromise = null
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true
    this.feedback.destroy()
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      if (waiter.onAbort) waiter.onAbort()
    }
    this.waiters.clear()
    try {
      this.client?.destroy()
    } catch {
      /* ignore */
    }
    this.client = null
    this.connectPromise = null
  }

  private requireClient(): Client {
    if (!this.client) throw new Error("Discord client is not connected. Call discord_status first.")
    return this.client
  }

  // -- incoming messages / waiting ------------------------------------------

  /** Normalize + buffer an incoming message and wake any matching waiters. Exposed for tests. */
  handleIncomingMessage(raw: {
    id: string
    channelId: string
    author: { id: string; username?: string; tag?: string; bot?: boolean }
    content: string
    createdTimestamp?: number
    url?: string
  }): void {
    const selfId = this.client?.user?.id
    if (selfId && raw.author.id === selfId) return
    const msg: BufferedMessage = {
      id: raw.id,
      channelId: raw.channelId,
      authorId: raw.author.id,
      authorName: raw.author.tag ?? raw.author.username ?? raw.author.id,
      content: raw.content,
      isBot: raw.author.bot ?? false,
      timestamp: raw.createdTimestamp ?? Date.now(),
      url: raw.url,
    }
    this.buffer.push(msg)
    if (this.buffer.length > MAX_BUFFERED_MESSAGES) {
      this.buffer.splice(0, this.buffer.length - MAX_BUFFERED_MESSAGES)
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(msg)) {
        this.waiters.delete(waiter)
        clearTimeout(waiter.timer)
        waiter.onAbort?.()
        waiter.resolve(msg)
      }
    }
  }

  bufferedMessages(channelId?: string): BufferedMessage[] {
    return channelId ? this.buffer.filter((m) => m.channelId === channelId) : [...this.buffer]
  }

  private waitForBufferedMessage(
    channelId: string,
    opts: { contains?: string; includeBots?: boolean; timeoutSeconds?: number; signal?: AbortSignal },
  ): Promise<BufferedMessage | null> {
    const timeoutMs = clampTimeoutSeconds(opts.timeoutSeconds) * 1000
    const matches = (msg: BufferedMessage): boolean => {
      if (msg.channelId !== channelId) return false
      // Humans only unless includeBots; a configured allow-list always applies.
      if (!opts.includeBots && msg.isBot) return false
      if (!opts.includeBots && !authorAllowed(msg.authorId, msg.isBot, this.config.allowUserIds)) return false
      if (opts.contains && !msg.content.toLowerCase().includes(opts.contains.toLowerCase())) return false
      return true
    }

    return new Promise<BufferedMessage | null>((resolvePromise) => {
      if (opts.signal?.aborted) {
        resolvePromise(null)
        return
      }
      const startedAt = Date.now()
      const waiter: Waiter = {
        predicate: matches,
        resolve: (msg) => resolvePromise(msg),
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolvePromise(null)
        }, timeoutMs),
        onAbort: opts.signal
          ? () => {
              opts.signal?.removeEventListener("abort", onAbort)
            }
          : undefined,
      }
      const onAbort = () => {
        this.waiters.delete(waiter)
        clearTimeout(waiter.timer)
        resolvePromise(null)
      }
      waiter.onAbort = () => {
        opts.signal?.removeEventListener("abort", onAbort)
        clearTimeout(waiter.timer)
      }
      this.waiters.add(waiter)
      opts.signal?.addEventListener("abort", onAbort, { once: true })

      // A matching reply may have raced in between connecting and registering.
      const raced = this.buffer.find((m) => m.timestamp >= startedAt - 1000 && matches(m))
      if (raced) {
        this.waiters.delete(waiter)
        clearTimeout(waiter.timer)
        opts.signal?.removeEventListener("abort", onAbort)
        resolvePromise(raced)
      }
    })
  }

  // -- channel resolution -----------------------------------------------------

  private async resolveChannel(channelId?: string): Promise<AnyTextChannel> {
    const client = await this.connect()
    const wanted = channelId?.trim()
    if (wanted) return this.fetchTextChannel(client, wanted)

    if (this.config.defaultChannelId) {
      return this.fetchTextChannel(client, this.config.defaultChannelId)
    }
    if (this.config.defaultChannelName) {
      const byName = await this.findChannelByName(client, this.config.defaultChannelName)
      if (byName) return byName
      throw new Error(
        `No text channel named "${this.config.defaultChannelName}" was found in any guild the bot is in. ` +
          `Use discord_list_channels to see channel IDs, or fix defaultChannelName.`,
      )
    }
    throw new Error(
      "No Discord channel specified. Pass channel_id to the tool, or set a default channel when running `npm run setup` " +
      `(they can re-run it and pick one) or set defaultChannelId/defaultChannelName in plugin options. ` +
      `Use discord_list_channels to find IDs.`,
    )
  }

  private async fetchTextChannel(client: Client, id: string): Promise<AnyTextChannel> {
    let channel
    try {
      channel = await client.channels.fetch(id)
    } catch (error) {
      throw new Error(
        `Could not fetch Discord channel ${id}. Make sure the ID is correct (enable Developer Mode in Discord to copy IDs) ` +
        `and the bot has View Channel access there. (${sanitizeError(error, this.config.token)})`,
      )
    }
    if (!channel || !channel.isTextBased()) {
      throw new Error(`Discord channel ${id} is not a text channel, thread, or DM channel the bot can message in. Forum channels need a thread first — use discord_create_thread on a text channel.`)
    }
    return channel as AnyTextChannel
  }

  private async findChannelByName(client: Client, rawName: string): Promise<AnyTextChannel | null> {
    const wanted = normalizeChannelName(rawName)
    const matches: AnyTextChannel[] = []
    const guilds = client.guilds.cache
    for (const guild of guilds.values()) {
      const channels = await guild.channels.fetch().catch(() => null)
      if (!channels) continue
      for (const channel of channels.values()) {
        if (channel && channel.isTextBased() && normalizeChannelName(channel.name) === wanted) {
          matches.push(channel as AnyTextChannel)
        }
      }
    }
    if (matches.length === 0) return null
    if (matches.length > 1) {
      throw new Error(
        `Multiple channels are named "${rawName}" (${matches.map((c) => c.id).join(", ")}). ` +
        `Set defaultChannelId to disambiguate.`,
      )
    }
    return matches[0] ?? null
  }

  // -- status -----------------------------------------------------------------

  async status(): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = {
      configured: this.config.hasToken,
      tokenSource: this.config.tokenSource ?? null,
      tokenFile: this.config.tokenFile,
      defaultChannelId: this.config.defaultChannelId ?? null,
      defaultChannelName: this.config.defaultChannelName ?? null,
      pingUserConfigured: Boolean(this.config.pingUserId),
      allowUserIds: this.config.allowUserIds,
      feedback: {
        ...this.feedback.counts(),
        queueFile: this.config.queueFile,
        slashCommandsEnabled: this.config.slashCommandsEnabled,
        slashCommandScope: this.config.slashCommandScope,
        ...(this.feedback.loadError ? { loadError: this.feedback.loadError } : {}),
      },
      connected: false,
    }
    if (!this.config.hasToken) {
      base.hint = SETUP_HINT
      return base
    }
    try {
      const client = await this.connect()
      base.connected = true
      base.bot = { id: client.user?.id, username: client.user?.username }
      base.guilds = [...client.guilds.cache.values()].map((g) => ({ id: g.id, name: g.name }))
      try {
        const channel = await this.resolveChannel()
        base.defaultChannel = { id: channel.id, name: "name" in channel ? channel.name : null }
      } catch (error) {
        base.defaultChannelError = sanitizeError(error, this.config.token)
      }
    } catch (error) {
      base.connected = false
      base.error = sanitizeError(error, this.config.token)
    }
    return base
  }

  // -- sending ------------------------------------------------------------------

  async sendMessage(input: {
    content: string
    channelId?: string
    replyTo?: string
    embeds?: EmbedBuilder[]
    files?: string[]
    poll?: { question: string; answers: string[]; durationHours: number; allowMultiselect: boolean }
  }): Promise<SentMessage & { messageIds: string[] }> {
    const channel = await this.resolveChannel(input.channelId)
    const sent: SentMessage[] = []

    if (input.poll) {
      if (!input.poll.question.trim()) throw new Error("Poll needs a question.")
      if (!Array.isArray(input.poll.answers) || input.poll.answers.length < 2) {
        throw new Error("A Discord poll needs at least 2 answers.")
      }
      const message = await channel.send({
        poll: {
          question: { text: truncate(input.poll.question, 300) },
          answers: input.poll.answers.slice(0, 10).map((a) => ({ text: truncate(a, 55) })),
          duration: Math.min(168, Math.max(1, Math.floor(input.poll.durationHours || 24))),
          allowMultiselect: Boolean(input.poll.allowMultiselect),
        },
      })
      sent.push({ id: message.id, channelId: message.channelId, url: message.url, content: input.poll.question })
      return { ...sent[0]!, messageIds: sent.map((m) => m.id) }
    }

    if (!input.content && !input.embeds?.length && !input.files?.length) {
      throw new Error("Nothing to send: content is empty.")
    }
    const chunks = input.content ? chunkText(input.content) : [""]
    for (let i = 0; i < chunks.length; i++) {
      const isFirst = i === 0
      const isLast = i === chunks.length - 1
      const message = await channel.send({
        content: chunks[i]!.slice(0, DISCORD_MESSAGE_LIMIT) || undefined,
        embeds: isLast && input.embeds ? input.embeds : undefined,
        files: isLast && input.files ? input.files : undefined,
        reply: isFirst && input.replyTo ? { messageReference: input.replyTo, failIfNotExists: false } : undefined,
      })
      sent.push({ id: message.id, channelId: message.channelId, url: message.url, content: chunks[i] ?? "" })
    }
    return { ...sent[0]!, messageIds: sent.map((m) => m.id) }
  }

  async sendUpdate(input: {
    level: UpdateLevel
    title?: string
    message: string
    channelId?: string
    ping?: boolean
  }): Promise<SentMessage & { messageIds: string[] }> {
    const meta = LEVEL_META[input.level] ?? LEVEL_META.info
    const embed = new EmbedBuilder()
      .setTitle(truncate(`${meta.emoji} ${input.title?.trim() || meta.label}`, 256))
      .setDescription(truncate(input.message, 4096))
      .setColor(meta.color)
      .setTimestamp()
    const channel = await this.resolveChannel(input.channelId)
    const shouldPing = input.ping ?? (input.level === "urgent" && Boolean(this.config.pingUserId))
    const content = shouldPing && this.config.pingUserId ? `<@${this.config.pingUserId}>` : undefined
    const message = await channel.send({
      content,
      embeds: [embed],
      allowedMentions: content ? { users: [this.config.pingUserId!] } : { parse: [] },
    })
    return {
      id: message.id,
      channelId: message.channelId,
      url: message.url,
      content: input.message,
      messageIds: [message.id],
    }
  }

  async sendDm(userId: string, content: string): Promise<SentMessage & { messageIds: string[] }> {
    const client = await this.connect()
    const user = await client.users.fetch(userId).catch((error) => {
      throw new Error(`Could not fetch Discord user ${userId}. (${sanitizeError(error, this.config.token)})`)
    })
    const sent: SentMessage[] = []
    for (const chunk of chunkText(content)) {
      const message = await user.send(chunk)
      sent.push({ id: message.id, channelId: message.channelId, url: message.url, content: chunk })
    }
    return { ...sent[0]!, messageIds: sent.map((m) => m.id) }
  }

  async sendEmbed(input: {
    title?: string
    description?: string
    color?: unknown
    url?: string
    footer?: string
    fields?: { name: string; value: string; inline?: boolean }[]
    channelId?: string
    content?: string
  }): Promise<SentMessage & { messageIds: string[] }> {
    const embed = new EmbedBuilder()
      .setColor(parseColor(input.color))
      .setTimestamp()
    if (input.title) embed.setTitle(truncate(input.title, 256))
    if (input.description) embed.setDescription(truncate(input.description, 4096))
    if (input.url) embed.setURL(input.url)
    if (input.footer) embed.setFooter({ text: truncate(input.footer, 2048) })
    if (input.fields?.length) {
      embed.setFields(
        input.fields.slice(0, 25).map((f) => ({
          name: truncate(f.name, 256),
          value: truncate(f.value, 1024),
          inline: Boolean(f.inline),
        })),
      )
    }
    const channel = await this.resolveChannel(input.channelId)
    const message = await channel.send({
      content: input.content ? truncate(input.content, DISCORD_MESSAGE_LIMIT) : undefined,
      embeds: [embed],
      allowedMentions: input.content?.includes("@") ? undefined : { parse: [] },
    })
    return { id: message.id, channelId: message.channelId, url: message.url, content: input.content ?? "", messageIds: [message.id] }
  }

  async sendFile(input: {
    filePath: string
    channelId?: string
    caption?: string
    baseDirectory: string
  }): Promise<SentMessage & { messageIds: string[] }> {
    const resolved = isAbsolute(input.filePath) ? input.filePath : resolve(input.baseDirectory, input.filePath)
    let size: number
    try {
      const stat = statSync(resolved)
      if (!stat.isFile()) throw new Error(`Not a file: ${resolved}`)
      size = stat.size
    } catch (error) {
      throw new Error(`Could not read file to send: ${sanitizeError(error, this.config.token)}`)
    }
    if (size > MAX_FILE_BYTES) {
      throw new Error(`File is ${(size / 1024 / 1024).toFixed(1)} MB; Discord bots without boosting can only upload up to 25 MB.`)
    }
    const channel = await this.resolveChannel(input.channelId)
    const message = await channel.send({
      content: input.caption ? truncate(input.caption, DISCORD_MESSAGE_LIMIT) : undefined,
      files: [new AttachmentBuilder(resolved)],
      allowedMentions: { parse: [] },
    })
    return { id: message.id, channelId: message.channelId, url: message.url, content: input.caption ?? "", messageIds: [message.id] }
  }

  // -- asking -------------------------------------------------------------------

  async askText(question: string, opts: AskTextOptions = {}): Promise<AskTextResult> {
    const channel = await this.resolveChannel(opts.channelId)
    for (const chunk of chunkText(question)) {
      await channel.send({ content: chunk, allowedMentions: { parse: [] } })
    }
    const reply = await this.waitForBufferedMessage(channel.id, opts)
    if (!reply) {
      return { answered: false, timedOut: !opts.signal?.aborted, aborted: Boolean(opts.signal?.aborted), channelId: channel.id }
    }
    return {
      answered: true,
      text: reply.content,
      authorId: reply.authorId,
      authorName: reply.authorName,
      messageId: reply.id,
      channelId: reply.channelId,
    }
  }

  async waitForReply(opts: AskTextOptions = {}): Promise<AskTextResult> {
    const channel = await this.resolveChannel(opts.channelId)
    const reply = await this.waitForBufferedMessage(channel.id, opts)
    if (!reply) {
      return { answered: false, timedOut: !opts.signal?.aborted, aborted: Boolean(opts.signal?.aborted), channelId: channel.id }
    }
    return {
      answered: true,
      text: reply.content,
      authorId: reply.authorId,
      authorName: reply.authorName,
      messageId: reply.id,
      channelId: reply.channelId,
    }
  }

  private buttonStyle(style: ChoiceOption["style"]): ButtonStyle {
    switch (style) {
      case "success": return ButtonStyle.Success
      case "danger": return ButtonStyle.Danger
      case "secondary": return ButtonStyle.Secondary
      default: return ButtonStyle.Primary
    }
  }

  private async awaitComponent<T extends MessageComponentInteraction>(
    message: Message,
    componentType: ComponentType.Button | ComponentType.StringSelect,
    filter: (interaction: T) => boolean,
    timeoutSeconds: number | undefined,
    signal?: AbortSignal,
  ): Promise<T | null> {
    const timeoutMs = clampTimeoutSeconds(timeoutSeconds) * 1000
    return new Promise<T | null>((resolvePromise) => {
      let settled = false
      const finish = (value: T | null) => {
        if (settled) return
        settled = true
        try { collector.stop() } catch { /* ignore */ }
        signal?.removeEventListener("abort", onAbort)
        resolvePromise(value)
      }
      const onAbort = () => finish(null)
      const collector = message.createMessageComponentCollector({
        componentType,
        time: timeoutMs,
        filter: (interaction) => {
          if (interaction.user.bot) return false
          if (!authorAllowed(interaction.user.id, interaction.user.bot ?? false, this.config.allowUserIds)) return false
          return filter(interaction as T)
        },
      })
      collector.on("collect", (interaction) => finish(interaction as T))
      collector.on("end", () => finish(null))
      if (signal) {
        if (signal.aborted) finish(null)
        else signal.addEventListener("abort", onAbort, { once: true })
      }
    })
  }

  private async disableComponents(message: Message, suffix: string): Promise<void> {
    try {
      const content = truncate(`${message.content}${suffix}`, DISCORD_MESSAGE_LIMIT)
      await message.edit({ content, components: [] })
    } catch {
      try {
        await message.edit({ components: [] })
      } catch {
        /* message may be gone; the answer still counts */
      }
    }
  }

  async askChoice(
    question: string,
    options: ChoiceOption[],
    opts: { channelId?: string; timeoutSeconds?: number; signal?: AbortSignal } = {},
  ): Promise<ChoiceResult> {
    if (!Array.isArray(options) || options.length === 0 || options.length > 10) {
      throw new Error("ask_choice needs between 1 and 10 options (Discord shows at most 10 buttons). For more options use ask_select (up to 25).")
    }
    const channel = await this.resolveChannel(opts.channelId)
    const prefix = `sc-${randomUUID().slice(0, 8)}`
    const rows = chunkArray(
      options.map((opt, i) => {
        const b = new ButtonBuilder()
          .setCustomId(`${prefix}:${i}`)
          .setLabel(truncate(opt.label, 80))
          .setStyle(this.buttonStyle(opt.style))
        if (opt.emoji) b.setEmoji(truncate(opt.emoji, 32))
        return b
      }),
      5,
    ).map((row) => new ActionRowBuilder<ButtonBuilder>().addComponents(...row))

    const chunks = chunkText(question)
    for (let i = 0; i < chunks.length - 1; i++) {
      await channel.send({ content: chunks[i], allowedMentions: { parse: [] } })
    }
    const message = await channel.send({
      content: chunks[chunks.length - 1] ?? "Choose:",
      components: rows,
      allowedMentions: { parse: [] },
    })

    const interaction = await this.awaitComponent<ButtonInteraction>(
      message,
      ComponentType.Button,
      (i) => i.customId.startsWith(prefix),
      opts.timeoutSeconds,
      opts.signal,
    )
    if (!interaction) {
      await this.disableComponents(message, "\n\n⌛ _No answer received._")
      return { answered: false, timedOut: !opts.signal?.aborted, aborted: Boolean(opts.signal?.aborted), messageId: message.id, channelId: channel.id }
    }
    const index = Number(interaction.customId.split(":")[1] ?? "0")
    const chosen = options[index] ?? options[0]!
    try { await interaction.deferUpdate() } catch { /* ignore */ }
    await this.disableComponents(
      message,
      `\n\n✅ **Selected:** ${chosen.label} (by <@${interaction.user.id}>)`,
    )
    return {
      answered: true,
      value: chosen.value ?? chosen.label,
      label: chosen.label,
      userId: interaction.user.id,
      userName: interaction.user.username,
      messageId: message.id,
      channelId: channel.id,
    }
  }

  async askSelect(
    question: string,
    options: ChoiceOption[],
    opts: { channelId?: string; timeoutSeconds?: number; placeholder?: string; signal?: AbortSignal } = {},
  ): Promise<ChoiceResult> {
    if (!Array.isArray(options) || options.length === 0 || options.length > 25) {
      throw new Error("ask_select needs between 1 and 25 options (Discord's select-menu limit).")
    }
    const channel = await this.resolveChannel(opts.channelId)
    const prefix = `scs-${randomUUID().slice(0, 8)}`
    const menu = new StringSelectMenuBuilder()
      .setCustomId(prefix)
      .setPlaceholder(truncate(opts.placeholder ?? "Choose…", 150))
      .addOptions(
        options.map((opt, i) => ({
          label: truncate(opt.label, 100),
          value: `opt-${i}`,
          ...(opt.description ? { description: truncate(opt.description, 100) } : {}),
          ...(opt.emoji ? { emoji: truncate(opt.emoji, 32) } : {}),
        })),
      )
    const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)
    const chunks = chunkText(question)
    for (let i = 0; i < chunks.length - 1; i++) {
      await channel.send({ content: chunks[i], allowedMentions: { parse: [] } })
    }
    const message = await channel.send({
      content: chunks[chunks.length - 1] ?? "Choose:",
      components: [row],
      allowedMentions: { parse: [] },
    })
    const interaction = await this.awaitComponent<StringSelectMenuInteraction>(
      message,
      ComponentType.StringSelect,
      (i) => i.customId === prefix,
      opts.timeoutSeconds,
      opts.signal,
    )
    if (!interaction) {
      await this.disableComponents(message, "\n\n⌛ _No answer received._")
      return { answered: false, timedOut: !opts.signal?.aborted, aborted: Boolean(opts.signal?.aborted), messageId: message.id, channelId: channel.id }
    }
    const index = Number((interaction.values[0] ?? "opt-0").replace("opt-", ""))
    const chosen = options[index] ?? options[0]!
    try { await interaction.deferUpdate() } catch { /* ignore */ }
    await this.disableComponents(message, `\n\n✅ **Selected:** ${chosen.label} (by <@${interaction.user.id}>)`)
    return {
      answered: true,
      value: chosen.value ?? chosen.label,
      label: chosen.label,
      userId: interaction.user.id,
      userName: interaction.user.username,
      messageId: message.id,
      channelId: channel.id,
    }
  }

  async askConfirm(
    question: string,
    opts: {
      channelId?: string
      timeoutSeconds?: number
      confirmLabel?: string
      cancelLabel?: string
      signal?: AbortSignal
    } = {},
  ): Promise<{ approved: boolean | null; answered: boolean; label?: string; userId?: string; messageId?: string; timedOut?: boolean; aborted?: boolean }> {
    const result = await this.askChoice(
      question,
      [
        { label: opts.confirmLabel?.trim() || "Yes", value: "__yes__", style: "success" },
        { label: opts.cancelLabel?.trim() || "No", value: "__no__", style: "danger" },
      ],
      opts,
    )
    return {
      approved: !result.answered ? null : result.value === "__yes__",
      answered: result.answered,
      label: result.label,
      userId: result.userId,
      messageId: result.messageId,
      timedOut: result.timedOut,
      aborted: result.aborted,
    }
  }

  async askQuestionnaire(input: {
    title: string
    intro?: string
    questions: QuestionnaireQuestion[]
    channelId?: string
    timeoutSeconds?: number
    signal?: AbortSignal
  }): Promise<{
    completed: boolean
    title: string
    answers: Record<string, string | boolean | null>
    missing?: string
    timedOut?: boolean
    aborted?: boolean
  }> {
    if (!Array.isArray(input.questions) || input.questions.length === 0 || input.questions.length > 20) {
      throw new Error("ask_questionnaire needs between 1 and 20 questions.")
    }
    const seen = new Set<string>()
    for (const q of input.questions) {
      if (!/^[A-Za-z0-9_-]+$/.test(q.key)) throw new Error(`Questionnaire question key "${q.key}" is invalid; use letters, digits, _ or -.`)
      if (seen.has(q.key)) throw new Error(`Duplicate questionnaire question key "${q.key}".`)
      seen.add(q.key)
      if (!q.label?.trim()) throw new Error(`Questionnaire question "${q.key}" needs a label.`)
    }
    const channel = await this.resolveChannel(input.channelId)
    const intro = new EmbedBuilder()
      .setTitle(truncate(`📋 ${input.title}`, 256))
      .setColor(0x5865f2)
      .setTimestamp()
    if (input.intro) intro.setDescription(truncate(input.intro, 4096))
    intro.setFooter({ text: "Please answer each question below. The AI is waiting for your replies." })
    await channel.send({ embeds: [intro], allowedMentions: { parse: [] } })

    const answers: Record<string, string | boolean | null> = {}
    let missing: string | undefined
    let timedOut = false
    let aborted = false

    for (let i = 0; i < input.questions.length; i++) {
      const q = input.questions[i]!
      const header = `**Question ${i + 1}/${input.questions.length}: ${q.label}**`
      const timeoutSeconds = q.timeoutSeconds ?? input.timeoutSeconds
      let answer: string | boolean | null = null
      let got = false

      if (q.type === "text") {
        const r = await this.askText(header, { channelId: channel.id, timeoutSeconds, signal: input.signal })
        got = r.answered
        answer = r.text ?? null
        timedOut = timedOut || Boolean(r.timedOut)
        aborted = aborted || Boolean(r.aborted)
      } else if (q.type === "choice" || q.type === "select") {
        if (!q.options?.length) throw new Error(`Question "${q.key}" of type ${q.type} needs options.`)
        const r = q.type === "choice"
          ? await this.askChoice(header, q.options, { channelId: channel.id, timeoutSeconds, signal: input.signal })
          : await this.askSelect(header, q.options, { channelId: channel.id, timeoutSeconds, signal: input.signal })
        got = r.answered
        answer = r.value ?? null
        timedOut = timedOut || Boolean(r.timedOut)
        aborted = aborted || Boolean(r.aborted)
      } else {
        // confirm
        const r = await this.askConfirm(header, { channelId: channel.id, timeoutSeconds, signal: input.signal })
        got = r.answered
        answer = r.approved
        timedOut = timedOut || Boolean(r.timedOut)
        aborted = aborted || Boolean(r.aborted)
      }

      answers[q.key] = answer
      if (!got) {
        missing = q.key
        if (q.required !== false) break
        // optional question: record null and continue
        missing = undefined
      }
    }

    const completed = !missing && !aborted
    const summary = new EmbedBuilder()
      .setTitle(truncate(`${completed ? "✅" : "⌛"} ${input.title} — answers`, 256))
      .setColor(completed ? 0x57f287 : 0xfee75c)
      .setTimestamp()
    summary.setFields(
      input.questions
        .filter((q) => q.key in answers)
        .slice(0, 25)
        .map((q) => ({
          name: truncate(q.label, 256),
          value: truncate(answers[q.key] === null ? "_(no answer)_" : String(answers[q.key]), 1024) || "_(empty)_",
          inline: false,
        })),
    )
    if (!completed) {
      summary.setFooter({ text: missing ? `Stopped at unanswered required question: ${missing}` : "Stopped before finishing." })
    }
    await channel.send({ embeds: [summary], allowedMentions: { parse: [] } }).catch(() => undefined)

    return {
      completed,
      title: input.title,
      answers,
      ...(missing ? { missing } : {}),
      ...(timedOut ? { timedOut } : {}),
      ...(aborted ? { aborted } : {}),
    }
  }

  // -- feedback queue: slash commands in, answers back out --------------------------
  //
  // Humans run /ask and /feedback in Discord; submissions are acknowledged in
  // Discord and persisted to the queue (feedback.ts). The AI drains the queue
  // with list/wait/claim tools and closes the loop with answer_feedback,
  // which posts the reply back to the same channel (or by DM when private).

  private feedbackRefusal(): string {
    return "⛔ Only users on the owner's allow-list can leave feedback/questions for the AI here. (If that is you, check `allowUserIds` in the plugin config — see discord_status.)"
  }

  private canUseFeedback(userId: string, isBot: boolean): boolean {
    return authorAllowed(userId, isBot, this.config.allowUserIds)
  }

  /** Queue a submission (authorisation + validation live here so tools/tests share the slash path). */
  submitFeedback(input: EnqueueFeedbackInput): FeedbackItem {
    if (!authorAllowed(input.authorId, false, this.config.allowUserIds)) {
      throw new Error("Only allow-listed Discord users can queue feedback/questions for the AI (the owner configured allowUserIds — see discord_status).")
    }
    return this.feedback.enqueue(input)
  }

  listFeedback(input: { status?: FeedbackStatusFilter; kind?: FeedbackKind; channelId?: string; authorId?: string; limit?: number } = {}): {
    items: FeedbackItem[]
    counts: ReturnType<FeedbackQueue["counts"]>
  } {
    if (input.kind && !(FEEDBACK_KINDS as readonly string[]).includes(input.kind)) {
      throw new Error(`Unknown feedback kind "${input.kind}". Use one of: ${FEEDBACK_KINDS.join(", ")}.`)
    }
    if (
      input.status &&
      !(["queued", "in_progress", "answered", "resolved", "dismissed", "pending", "all"] as readonly string[]).includes(input.status)
    ) {
      throw new Error(`Unknown feedback status "${input.status}". Use queued|in_progress|answered|resolved|dismissed|pending|all.`)
    }
    return this.feedback.list({
      status: input.status ?? "queued",
      kind: input.kind,
      channelId: input.channelId,
      authorId: input.authorId,
      limit: input.limit ?? 20,
    })
  }

  getFeedback(id: number | string): FeedbackItem {
    return this.feedback.get(id)
  }

  claimFeedback(input: { id?: number | string; kind?: FeedbackKind; channelId?: string } = {}): FeedbackItem {
    if (input.kind && !(FEEDBACK_KINDS as readonly string[]).includes(input.kind)) {
      throw new Error(`Unknown feedback kind "${input.kind}". Use one of: ${FEEDBACK_KINDS.join(", ")}.`)
    }
    return this.feedback.claim(input.id, { kind: input.kind, channelId: input.channelId })
  }

  async waitForFeedback(input: { kind?: FeedbackKind; channelId?: string; timeoutSeconds?: number; claim?: boolean; signal?: AbortSignal } = {}): Promise<{
    received: boolean
    timedOut?: boolean
    aborted?: boolean
    item?: FeedbackItem
    counts: ReturnType<FeedbackQueue["counts"]>
  }> {
    if (input.kind && !(FEEDBACK_KINDS as readonly string[]).includes(input.kind)) {
      throw new Error(`Unknown feedback kind "${input.kind}". Use one of: ${FEEDBACK_KINDS.join(", ")}.`)
    }
    const item = await this.feedback.waitForNext(
      { kind: input.kind, channelId: input.channelId },
      { timeoutMs: clampTimeoutSeconds(input.timeoutSeconds) * 1000, signal: input.signal, claim: input.claim ?? true },
    )
    if (!item) {
      return { received: false, timedOut: !input.signal?.aborted, aborted: Boolean(input.signal?.aborted), counts: this.feedback.counts() }
    }
    return { received: true, item, counts: this.feedback.counts() }
  }

  /** Post the AI's answer back in Discord (reply to the ack card, or DM when private), then mark the item answered. */
  async answerFeedback(
    idInput: number | string,
    answerText: string,
    _opts: { signal?: AbortSignal } = {},
  ): Promise<{ item: FeedbackItem; delivery: "channel" | "dm"; messageIds: string[] }> {
    void _opts
    const item = this.feedback.get(idInput)
    if (isTerminalStatus(item.status)) {
      throw new Error(`Feedback #${item.id} is already ${item.status}; it cannot be (re-)answered. See discord_get_feedback for its history.`)
    }
    if (!answerText?.trim()) throw new Error(`Cannot answer feedback #${item.id} with an empty answer.`)

    const chunks = buildAnswerChunks(item, answerText)
    const channel = await this.resolveChannel(item.channelId)
    const messageIds: string[] = []
    let delivery: "channel" | "dm" = "channel"
    let deliveryChannelId = channel.id

    if (item.isPrivate) {
      delivery = "dm"
      let user
      try {
        user = await this.requireClient().users.fetch(item.authorId)
      } catch (error) {
        throw new Error(
          `Could not fetch the author of #${item.id} to DM the answer. The item stays ${item.status} — fix the problem and call discord_answer_feedback again. (${sanitizeError(error, this.config.token)})`,
        )
      }
      for (const chunk of chunks) {
        let sent
        try {
          sent = await user.send({ content: chunk, allowedMentions: { parse: [] } })
        } catch (error) {
          throw new Error(
            `Could not DM the answer for #${item.id} (their DMs may be closed). The item stays ${item.status} — ask them to open DMs or re-submit publicly, then call discord_answer_feedback again. (${sanitizeError(error, this.config.token)})`,
          )
        }
        messageIds.push(sent.id)
        deliveryChannelId = sent.channelId
      }
    } else {
      const ack = item.sourceMessageId ? await channel.messages.fetch(item.sourceMessageId).catch(() => null) : null
      for (let i = 0; i < chunks.length; i++) {
        const isFirst = i === 0
        const content = isFirst && !ack ? `<@${item.authorId}> ${chunks[i]}` : chunks[i]!
        const sent = await channel.send({
          content,
          reply: isFirst && ack ? { messageReference: ack.id, failIfNotExists: false } : undefined,
          allowedMentions: isFirst && ack ? { repliedUser: true } : isFirst ? { users: [item.authorId] } : { parse: [] },
        })
        messageIds.push(sent.id)
        deliveryChannelId = sent.channelId
      }
    }

    const recorded = this.feedback.answer(
      item.id,
      { text: answerText, delivery, channelId: deliveryChannelId, messageId: messageIds[messageIds.length - 1] },
      "ai",
    )
    return { item: recorded, delivery, messageIds }
  }

  resolveFeedback(id: number | string, opts: { dismissed?: boolean; note?: string } = {}): FeedbackItem {
    return this.feedback.resolve(id, { by: "ai", note: opts.note, dismissed: opts.dismissed })
  }

  // -- slash command registration --------------------------------------------------

  private async registerSlashCommandsForGuild(client: Client, guild: Guild): Promise<"updated" | "unchanged"> {
    void client
    const desired = buildSlashCommands().map((b) => b.toJSON())
    const existing = await guild.commands.fetch().catch(() => null)
    if (existing && sameSlashCommandSet([...existing.values()].map((c) => c.toJSON()), desired)) return "unchanged"
    await guild.commands.set(desired)
    return "updated"
  }

  async registerSlashCommands(client?: Client): Promise<{ scope: string; updated: number; unchanged: number; failed: number }> {
    const summary = { scope: this.config.slashCommandScope, updated: 0, unchanged: 0, failed: 0 }
    const active = client ?? this.client
    if (!active) return summary
    const desired = buildSlashCommands().map((b) => b.toJSON())
    const scope = this.config.slashCommandScope

    if (scope === "global" || scope === "both") {
      try {
        if (!active.application) throw new Error("Discord application object not ready yet")
        const existing = await active.application.commands.fetch().catch(() => null)
        if (existing && sameSlashCommandSet([...existing.values()].map((c) => c.toJSON()), desired)) {
          summary.unchanged++
        } else {
          await active.application.commands.set(desired)
          summary.updated++
        }
      } catch (error) {
        summary.failed++
        console.error(`[simple-communicate] Global slash command registration failed: ${sanitizeError(error, this.config.token)}`)
      }
    }

    if (scope === "guild" || scope === "both") {
      for (const guildId of [...active.guilds.cache.keys()]) {
        try {
          const guild = active.guilds.cache.get(guildId) ?? (await active.guilds.fetch(guildId).catch(() => null))
          if (!guild) {
            summary.failed++
            continue
          }
          const result = await this.registerSlashCommandsForGuild(active, guild)
          if (result === "updated") summary.updated++
          else summary.unchanged++
        } catch (error) {
          summary.failed++
          console.error(`[simple-communicate] Slash registration failed for guild ${guildId}: ${sanitizeError(error, this.config.token)}`)
        }
      }
    }

    console.log(
      `[simple-communicate] Slash commands ready (${scope} scope): ${summary.updated} updated, ${summary.unchanged} already current, ${summary.failed} failed. Try /ask in Discord.`,
    )
    return summary
  }

  // -- slash interaction handling ----------------------------------------------------

  private buildFeedbackEmbed(item: FeedbackItem): EmbedBuilder {
    const emoji: Record<FeedbackKind, string> = { question: "❓", bug: "🐛", idea: "💡", praise: "👍", other: "📝" }
    const colors: Record<string, number> = { queued: 0x5865f2, in_progress: 0xfee75c, answered: 0x57f287, resolved: 0x57f287, dismissed: 0x95a5a6 }
    const embed = new EmbedBuilder()
      .setTitle(truncate(`${emoji[item.kind] ?? "📝"} ${FEEDBACK_KIND_LABELS[item.kind] ?? "Feedback"} #${item.id}`, 256))
      .setDescription(truncate(item.text, 1024))
      .setColor(colors[item.status] ?? 0x5865f2)
      .setTimestamp(new Date(item.createdAt))
      .setFields(
        { name: "Status", value: FEEDBACK_STATUS_LABELS[item.status] ?? item.status, inline: true },
        { name: "From", value: `<@${item.authorId}>`, inline: true },
        { name: "Queued", value: formatAge(item.createdAt), inline: true },
      )
    if (item.answer) {
      embed.setFooter({ text: `Answered ${formatAge(item.answer.at ?? item.updatedAt)} — mark /feedback-done ${item.id} when satisfied.` })
    } else if (item.resolution) {
      embed.setFooter({ text: truncate(`Closed (${item.status}) by ${item.resolution.by}${item.resolution.note ? `: ${item.resolution.note}` : ""}`, 2048) })
    } else if (item.isPrivate) {
      embed.setFooter({ text: "Private submission — the AI's answer will arrive by DM." })
    } else {
      embed.setFooter({ text: `The AI picks queued items up from the queue — no need to wait in this chat. Close with /feedback-done ${item.id}.` })
    }
    return embed
  }

  private feedbackButtons(itemId: number): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${FEEDBACK_BUTTON_DONE_PREFIX}${itemId}`).setLabel("Done").setEmoji("✅").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`${FEEDBACK_BUTTON_DISMISS_PREFIX}${itemId}`).setLabel("Dismiss").setEmoji("🗑️").setStyle(ButtonStyle.Secondary),
    )
  }

  private async refreshAckMessage(item: FeedbackItem): Promise<void> {
    if (item.isPrivate || !item.sourceMessageId) return
    try {
      const channel = await this.resolveChannel(item.channelId)
      const message = await channel.messages.fetch(item.sourceMessageId).catch(() => null)
      await message?.edit({ embeds: [this.buildFeedbackEmbed(item)], components: [] }).catch(() => undefined)
    } catch {
      /* the ack card may be gone; the queue state still counts */
    }
  }

  async handleInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isButton()) {
      await this.handleFeedbackButton(interaction)
      return
    }
    if (!interaction.isChatInputCommand()) return
    if (interaction.user.bot) return
    try {
      switch (interaction.commandName) {
        case "ask":
        case "feedback":
          await this.handleFeedbackSubmission(interaction)
          break
        case "queue":
          await this.handleQueueCommand(interaction)
          break
        case "feedback-status":
          await this.handleFeedbackStatusCommand(interaction)
          break
        case "feedback-done":
          await this.handleFeedbackCloseCommand(interaction, false)
          break
        case "feedback-dismiss":
          await this.handleFeedbackCloseCommand(interaction, true)
          break
        case "feedback-help":
          await interaction.reply({ embeds: [this.buildFeedbackHelpEmbed()], ephemeral: true })
          break
        default:
          return
      }
    } catch (error) {
      const message = truncate(sanitizeError(error, this.config.token), 500)
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ content: `⚠️ ${message}`, ephemeral: true })
        } else {
          await interaction.reply({ content: `⚠️ ${message}`, ephemeral: true })
        }
      } catch {
        /* interaction token expired (3s window); the caller logs the original error */
      }
    }
  }

  private buildFeedbackHelpEmbed(): EmbedBuilder {
    return new EmbedBuilder()
      .setTitle("📥 Feedback & questions for the AI")
      .setColor(0x5865f2)
      .setDescription(
        [
          "**`/ask <question>`** — ask the AI something; it is queued and answered here (or by DM with `private:true`).",
          "**`/feedback <message>`** — send feedback (bug / idea / praise) to the AI; also queued.",
          "**`/queue`** — see what is waiting for the AI.",
          "**`/feedback-status 42`** — check one item by its queue number.",
          "**`/feedback-done 42`** / the ✅ button — close an item once the AI has dealt with it.",
          "**`/feedback-dismiss 42`** — dismiss an item that no longer matters.",
          "",
          "Queued items are saved on disk, so they survive the AI being busy or OpenCode restarting. The AI picks them up with its Discord tools, works on them, and posts the answer back in this conversation.",
        ].join("\n"),
      )
      .setFooter({ text: "Only allow-listed users (if configured) can submit or manage items." })
  }

  private async handleFeedbackSubmission(interaction: ChatInputCommandInteraction): Promise<void> {
    const user = interaction.user
    if (!this.canUseFeedback(user.id, user.bot)) {
      await interaction.reply({ content: this.feedbackRefusal(), ephemeral: true })
      return
    }
    const isAsk = interaction.commandName === "ask"
    const text = interaction.options.getString(isAsk ? "question" : "message", true) ?? ""
    const kind: FeedbackKind = isAsk ? "question" : normalizeFeedbackKind(interaction.options.getString("kind"))
    const isPrivate = interaction.options.getBoolean("private") ?? false
    if (!interaction.channelId) throw new Error("This command was used outside a channel the bot can reply in.")
    const item = this.submitFeedback({
      kind,
      text,
      authorId: user.id,
      authorName: user.tag,
      channelId: interaction.channelId,
      guildId: interaction.guildId ?? undefined,
      isPrivate,
    })
    const embed = this.buildFeedbackEmbed(item)
    await interaction.reply(
      isPrivate
        ? { embeds: [embed], ephemeral: true }
        : { embeds: [embed], components: [this.feedbackButtons(item.id)] },
    )
    const ack = await interaction.fetchReply().catch(() => null)
    if (ack) this.feedback.attachSourceMessage(item.id, ack.id, ack.url)
  }

  private async handleQueueCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.canUseFeedback(interaction.user.id, interaction.user.bot)) {
      await interaction.reply({ content: this.feedbackRefusal(), ephemeral: true })
      return
    }
    const { items, counts } = this.feedback.list({ status: "pending" })
    const description =
      items.length === 0
        ? "🎉 Nothing is waiting — the AI has seen everything."
        : items
            .slice(0, 10)
            .map((i) => `#${i.id} **${FEEDBACK_KIND_LABELS[i.kind].toLowerCase()}** (${i.status}) — “${truncate(i.text.replace(/\n/g, " "), 80)}” — <@${i.authorId}> · ${formatAge(i.createdAt)}`)
            .join("\n") + (items.length > 10 ? `\n…plus ${items.length - 10} more` : "")
    const embed = new EmbedBuilder()
      .setTitle("📥 Feedback queue")
      .setColor(0x5865f2)
      .setDescription(truncate(description, 4096))
      .setFields(
        { name: "Queued", value: String(counts.queued), inline: true },
        { name: "With the AI", value: String(counts.in_progress), inline: true },
        { name: "Answered", value: String(counts.answered), inline: true },
      )
      .setFooter({ text: "Items stay here until the AI answers them and they are marked done/dismissed." })
    await interaction.reply({ embeds: [embed], ephemeral: true })
  }

  private async handleFeedbackStatusCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.canUseFeedback(interaction.user.id, interaction.user.bot)) {
      await interaction.reply({ content: this.feedbackRefusal(), ephemeral: true })
      return
    }
    const item = this.feedback.get(interaction.options.getString("id", true) ?? "")
    const embed = this.buildFeedbackEmbed(item)
    if (item.answer) embed.addFields({ name: "AI answer", value: truncate(item.answer.text, 1024), inline: false })
    if (item.resolution) {
      embed.addFields({
        name: "Closed",
        value: truncate(`${item.status} by ${item.resolution.by}${item.resolution.note ? ` — ${item.resolution.note}` : ""}`, 1024),
        inline: false,
      })
    }
    await interaction.reply({ embeds: [embed], ephemeral: true })
  }

  private async handleFeedbackCloseCommand(interaction: ChatInputCommandInteraction, dismissed: boolean): Promise<void> {
    if (!this.canUseFeedback(interaction.user.id, interaction.user.bot)) {
      await interaction.reply({ content: this.feedbackRefusal(), ephemeral: true })
      return
    }
    const note = interaction.options.getString(dismissed ? "reason" : "note") ?? undefined
    const item = this.feedback.resolve(interaction.options.getString("id", true) ?? "", {
      by: `user:${interaction.user.id}`,
      note,
      dismissed,
    })
    await interaction.reply({
      content: dismissed ? `🗑️ #${item.id} dismissed.` : `✅ #${item.id} marked done — thanks!`,
      ephemeral: true,
    })
    await this.refreshAckMessage(item)
  }

  private async handleFeedbackButton(interaction: ButtonInteraction): Promise<void> {
    const customId = interaction.customId
    const dismissed = customId.startsWith(FEEDBACK_BUTTON_DISMISS_PREFIX)
    const done = customId.startsWith(FEEDBACK_BUTTON_DONE_PREFIX)
    if (!dismissed && !done) return
    if (interaction.user.bot) return
    if (!this.canUseFeedback(interaction.user.id, interaction.user.bot)) {
      await interaction.reply({ content: this.feedbackRefusal(), ephemeral: true }).catch(() => undefined)
      return
    }
    const ref = customId.slice(dismissed ? FEEDBACK_BUTTON_DISMISS_PREFIX.length : FEEDBACK_BUTTON_DONE_PREFIX.length)
    try {
      const item = this.feedback.resolve(ref, { by: `user:${interaction.user.id}`, dismissed })
      await interaction.update({ embeds: [this.buildFeedbackEmbed(item)], components: [] })
    } catch (error) {
      const message = truncate(sanitizeError(error, this.config.token), 500)
      await interaction.reply({ content: `ℹ️ ${message}`, ephemeral: true }).catch(() => undefined)
    }
  }

  // -- polls ----------------------------------------------------------------------

  async pollResults(channelId: string | undefined, messageId: string): Promise<Record<string, unknown>> {
    const channel = await this.resolveChannel(channelId)
    const message = await channel.messages.fetch(messageId).catch(() => null)
    if (!message) throw new Error(`Message ${messageId} not found in this channel (the bot needs Read Message History).`)
    if (!message.poll) throw new Error(`Message ${messageId} is not a Discord poll. Use discord_poll to create one.`)
    const poll = await message.poll.fetch().catch(() => message.poll!)
    return {
      question: poll.question.text,
      allowMultiselect: poll.allowMultiselect,
      finalized: poll.resultsFinalized,
      expiresAt: poll.expiresAt?.toISOString() ?? null,
      answers: [...poll.answers.values()].map((a) => ({
        id: a.id,
        text: a.text,
        votes: a.voteCount,
      })),
    }
  }

  async endPoll(channelId: string | undefined, messageId: string): Promise<Record<string, unknown>> {
    const channel = await this.resolveChannel(channelId)
    const message = await channel.messages.fetch(messageId).catch(() => null)
    if (!message?.poll) throw new Error(`Message ${messageId} is not a Discord poll.`)
    await message.poll.end()
    return { ended: true, messageId, channelId: channel.id }
  }

  // -- reading / moderation-lite ----------------------------------------------------

  async readMessages(input: { channelId?: string; limit?: number; includeBots?: boolean }): Promise<{ messages: BufferedMessage[] }> {
    const channel = await this.resolveChannel(input.channelId)
    const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 20) || 20))
    const fetched = await channel.messages.fetch({ limit })
    const selfId = this.requireClient().user?.id
    const messages = [...fetched.values()]
      .filter((m) => m.author.id !== selfId)
      .filter((m) => input.includeBots || !m.author.bot)
      .map((m) => ({
        id: m.id,
        channelId: m.channelId,
        authorId: m.author.id,
        authorName: m.author.tag,
        content: m.content,
        isBot: m.author.bot,
        timestamp: m.createdTimestamp,
        url: m.url,
      }))
      .sort((a, b) => a.timestamp - b.timestamp)
    return { messages }
  }

  async editMessage(input: { channelId: string; messageId: string; content: string }): Promise<SentMessage> {
    const channel = await this.resolveChannel(input.channelId)
    const message = await channel.messages.fetch(input.messageId).catch(() => null)
    if (!message) throw new Error(`Message ${input.messageId} not found in this channel.`)
    const chunks = chunkText(input.content)
    if (chunks.length !== 1) {
      throw new Error(`Edited message is ${input.content.length} chars; Discord limits a single edited message to ${DISCORD_MESSAGE_LIMIT}. Shorten it, or delete + send fresh chunks with discord_send_message.`)
    }
    const edited = await message.edit(chunks[0]!)
    return { id: edited.id, channelId: edited.channelId, url: edited.url, content: edited.content }
  }

  async deleteMessage(input: { channelId: string; messageId: string }): Promise<{ deleted: boolean; messageId: string; channelId: string }> {
    const channel = await this.resolveChannel(input.channelId)
    const message = await channel.messages.fetch(input.messageId).catch(() => null)
    if (!message) throw new Error(`Message ${input.messageId} not found in this channel.`)
    await message.delete()
    return { deleted: true, messageId: input.messageId, channelId: channel.id }
  }

  async react(input: { channelId: string; messageId: string; emoji: string }): Promise<{ reacted: boolean; emoji: string; messageId: string }> {
    const channel = await this.resolveChannel(input.channelId)
    const message = await channel.messages.fetch(input.messageId).catch(() => null)
    if (!message) throw new Error(`Message ${input.messageId} not found in this channel.`)
    await message.react(input.emoji)
    return { reacted: true, emoji: input.emoji, messageId: input.messageId }
  }

  async setPinned(input: { channelId: string; messageId: string; pinned: boolean }): Promise<{ pinned: boolean; messageId: string }> {
    const channel = await this.resolveChannel(input.channelId)
    const message = await channel.messages.fetch(input.messageId).catch(() => null)
    if (!message) throw new Error(`Message ${input.messageId} not found in this channel.`)
    if (input.pinned) await message.pin()
    else await message.unpin()
    return { pinned: input.pinned, messageId: input.messageId }
  }

  // -- discovery / threads -------------------------------------------------------------

  async listChannels(guildId?: string): Promise<{ channels: { id: string; name: string; guildId: string; guildName: string; type: number }[] }> {
    const client = await this.connect()
    const guildList: Guild[] = guildId
      ? [await client.guilds.fetch(guildId).catch(() => null)].filter((g): g is Guild => g !== null)
      : [...client.guilds.cache.values()]
    if (guildId && guildList.length === 0) throw new Error(`Guild ${guildId} not found (is the bot a member?).`)
    const out: { id: string; name: string; guildId: string; guildName: string; type: number }[] = []
    for (const guild of guildList) {
      const channels = await guild.channels.fetch().catch(() => null)
      if (!channels) continue
      for (const channel of channels.values()) {
        if (!channel) continue
        if (
          channel.type === ChannelType.GuildText ||
          channel.type === ChannelType.GuildAnnouncement ||
          channel.type === ChannelType.GuildForum
        ) {
          out.push({ id: channel.id, name: channel.name, guildId: guild.id, guildName: guild.name, type: channel.type })
        }
      }
    }
    out.sort((a, b) => a.guildName.localeCompare(b.guildName) || a.name.localeCompare(b.name))
    return { channels: out.slice(0, 500) }
  }

  async createThread(input: {
    name: string
    channelId?: string
    messageId?: string
    archiveMinutes?: number
  }): Promise<{ id: string; name: string; channelId?: string; url?: string }> {
    const channel = await this.resolveChannel(input.channelId)
    const allowed = [60, 1440, 4320, 10080]
    const archive = allowed.includes(input.archiveMinutes ?? 1440) ? (input.archiveMinutes ?? 1440) : 1440
    const name = truncate(input.name, 100)

    if (input.messageId) {
      const message = await channel.messages.fetch(input.messageId).catch(() => null)
      if (!message) throw new Error(`Message ${input.messageId} not found in this channel to start a thread from.`)
      const thread = await message.startThread({ name, autoArchiveDuration: archive as 60 | 1440 | 4320 | 10080 })
      return { id: thread.id, name: thread.name, url: (thread as ThreadChannel).url }
    }
    const threads = (channel as TextChannel).threads as
      | { create: (o: { name: string; autoArchiveDuration: 60 | 1440 | 4320 | 10080; type: ChannelType.PublicThread }) => Promise<ThreadChannel> }
      | undefined
    if (!threads?.create) {
      throw new Error("Threads can only be created in server text channels (or from a specific message with message_id).")
    }
    const thread = await threads.create({ name, autoArchiveDuration: archive as 60 | 1440 | 4320 | 10080, type: ChannelType.PublicThread })
    return { id: thread.id, name: thread.name, url: (thread as ThreadChannel).url }
  }
}

export { redactSecrets }
export type { ChatInputCommandInteraction, Interaction }
