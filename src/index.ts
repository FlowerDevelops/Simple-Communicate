import { Plugin } from "@opencode/plugin"
import { resolveConfig, sanitizeError } from "./config.ts"
import { DiscordCommunicateService } from "./service.ts"
import type { ChoiceOption, QuestionnaireQuestion, UpdateLevel } from "./service.ts"

/**
 * Simple Communicate — an OpenCode plugin giving the AI a Discord voice.
 *
 * Tools (namespace `discord`): send messages/updates/embeds/DMs/files, ask
 * free-text questions, multiple-choice and dropdown questions, yes/no
 * approval requests, multi-question questionnaires, native polls, wait for
 * and read replies, edit/delete/react/pin, threads, channel discovery — plus
 * the queued feedback loop: humans run /ask and /feedback in Discord, those
 * submissions queue persistently, and list/wait/claim/answer/resolve tools
 * here let the AI pick them up and answer back in Discord.
 *
 * The bot token is read by this plugin process only (env var or a 0600 file
 * outside the workspace written by `npm run setup`). It is never a tool
 * argument, never in tool results, and errors are scrubbed of it.
 */

type AnyRecord = Record<string, any>

const str = (description: string) => ({ type: "string", description })
const num = (description: string) => ({ type: "number", description })
const bool = (description: string) => ({ type: "boolean", description })
const channelProp = str(
  "Discord channel/thread/DM ID. Omit to use the default channel the user configured (see discord_status).",
)
const timeoutProp = num(
  "Seconds to wait for a human to answer before giving up (default 300, min 5, max 3600).",
)

function schema(properties: AnyRecord, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false }
}

const choiceOptionSchema = {
  type: "object",
  properties: {
    label: str("Text shown to the user (required)."),
    value: str("Machine value returned to you instead of the label. Defaults to the label."),
    description: str("Optional small description (select menus only)."),
    emoji: str("Optional emoji shown next to the option."),
    style: { type: "string", enum: ["primary", "secondary", "success", "danger"], description: "Button color (buttons only)." },
  },
  required: ["label"],
  additionalProperties: false,
}

function choiceOptions(input: unknown): ChoiceOption[] {
  if (!Array.isArray(input)) return []
  return input.map((item) => {
    const o = (item ?? {}) as AnyRecord
    return {
      label: String(o.label ?? ""),
      ...(o.value !== undefined ? { value: String(o.value) } : {}),
      ...(o.description !== undefined ? { description: String(o.description) } : {}),
      ...(o.emoji !== undefined ? { emoji: String(o.emoji) } : {}),
      ...(o.style !== undefined ? { style: o.style } : {}),
    }
  })
}

function questionnaireQuestions(input: unknown): QuestionnaireQuestion[] {
  if (!Array.isArray(input)) return []
  return input.map((item) => {
    const q = (item ?? {}) as AnyRecord
    const type = ["text", "choice", "select", "confirm"].includes(String(q.type)) ? q.type : "text"
    return {
      key: String(q.key ?? ""),
      label: String(q.label ?? ""),
      type,
      ...(q.options !== undefined ? { options: choiceOptions(q.options) } : {}),
      ...(q.required !== undefined ? { required: Boolean(q.required) } : {}),
      ...(q.timeoutSeconds !== undefined ? { timeoutSeconds: Number(q.timeoutSeconds) } : {}),
    } as QuestionnaireQuestion
  })
}

export default Plugin.define({
  id: "simple-communicate",
  async setup(ctx) {
    const config = resolveConfig((ctx.options ?? {}) as AnyRecord)
    const service = new DiscordCommunicateService(config)
    const baseDirectory = ctx.location.directory

    // Let Discord slash submissions actually ASK the current session: every tool
    // call reveals its session (subagents resolve to their root session), and new
    // queued items are prompted into that session instead of just sitting in the queue.
    service.bindSessionHost({
      resolveRootSessionID: async (sessionID) => {
        let current = sessionID
        const seen = new Set<string>()
        for (let depth = 0; depth < 5 && !seen.has(current); depth++) {
          seen.add(current)
          const info = await ctx.session.get({ sessionID: current }).catch(() => null)
          const parent = info?.parentID ? String(info.parentID) : undefined
          if (!parent) break
          current = parent
        }
        return current
      },
      promptSession: async ({ sessionID, text }) => {
        await ctx.session.prompt({ sessionID, text, delivery: "queue", resume: true })
      },
    })

    const run = async (
      fn: () => Promise<unknown>,
      context?: { progress?: (u: AnyRecord) => Promise<void>; sessionID?: unknown },
    ) => {
      try {
        if (context?.sessionID) await service.noteSession(String(context.sessionID))
        const result = await fn()
        return { content: JSON.stringify(result, null, 2) }
      } catch (error) {
        // Surface a clean, token-free error the model can act on.
        void context
        throw new Error(sanitizeError(error, config.token))
      }
    }
    const progress = async (context: { progress?: (u: AnyRecord) => Promise<void> }, status: string) => {
      try {
        await context.progress?.({ status })
      } catch {
        /* progress UI is best-effort */
      }
    }

    type ToolDef = {
      name: string
      description: string
      input: ReturnType<typeof schema>
      execute: (input: any, context: any) => Promise<{ content: string }>
    }

    const tools: ToolDef[] = [
      {
        name: "status",
        description:
          "Check Discord connection: whether a token is configured (never returns it), the bot identity, guilds, the default channel, your session's Discord channel (created at session start when the AI first uses these tools; your messages default there), and feedback-queue counts. Call this first if unsure where messages will go or whether anyone is waiting.",
        input: schema({}),
        execute: async (_input, context) => run(() => service.status(), context),
      },
      {
        name: "list_channels",
        description:
          "List text channels (id, name, guild) the bot can see, so you can pass channel_id explicitly or tell the user what to configure as the default. Optionally filter to one guild_id.",
        input: schema({ guild_id: str("Optional guild/server ID to limit the list.") }),
        execute: async (input: AnyRecord, context) =>
          run(() => service.listChannels(input.guild_id ? String(input.guild_id) : undefined), context),
      },
      {
        name: "send_message",
        description:
          "Send a plain message to the default channel (user-configured) or channel_id. Long messages are automatically split into <=2000-character chunks. Use reply_to (a message ID) to reply to a specific message.",
        input: schema(
          { content: str("Message text to send."), channel_id: channelProp, reply_to: str("Optional message ID to reply to.") },
          ["content"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.sendMessage({
                content: String(input.content ?? ""),
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                replyTo: input.reply_to ? String(input.reply_to) : undefined,
              }),
            context,
          ),
      },
      {
        name: "send_update",
        description:
          "Post a status update as a colored embed. level must be one of info|success|warning|error|urgent, and message is required. urgent pings the configured user if one is set; ping:true forces a ping. Best for progress/completion notices.",
        input: schema(
          {
            level: { type: "string", enum: ["info", "success", "warning", "error", "urgent"], description: "Severity/styling." },
            message: str("Update body."),
            title: str("Optional headline; defaults to the level name."),
            channel_id: channelProp,
            ping: bool("Ping the configured user (default: only urgent pings)."),
          },
          ["level", "message"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.sendUpdate({
                level: (["info", "success", "warning", "error", "urgent"].includes(String(input.level))
                  ? input.level
                  : "info") as UpdateLevel,
                title: input.title ? String(input.title) : undefined,
                message: String(input.message ?? ""),
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                ping: input.ping !== undefined ? Boolean(input.ping) : undefined,
              }),
            context,
          ),
      },
      {
        name: "send_embed",
        description:
          "Send a rich embed (title, description, colored sidebar, fields, footer, link) — good for structured reports, summaries, and tables-ish data. fields: up to 25 {name, value, inline}.",
        input: schema(
          {
            title: str("Embed title (max 256)."),
            description: str("Embed body (max 4096)."),
            color: str("Hex like #5865F2 or a name: blurple/green/yellow/red/blue/purple/grey."),
            url: str("Optional link the title points to."),
            footer: str("Optional footer text."),
            content: str("Optional plain message text above the embed."),
            fields: {
              type: "array",
              items: schema(
                { name: str("Field name."), value: str("Field value."), inline: bool("Show side-by-side.") },
                ["name", "value"],
              ),
              description: "Up to 25 fields.",
            },
            channel_id: channelProp,
          },
          [],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.sendEmbed({
                title: input.title ? String(input.title) : undefined,
                description: input.description ? String(input.description) : undefined,
                color: input.color,
                url: input.url ? String(input.url) : undefined,
                footer: input.footer ? String(input.footer) : undefined,
                content: input.content ? String(input.content) : undefined,
                fields: Array.isArray(input.fields)
                  ? input.fields.map((f: AnyRecord) => ({ name: String(f.name ?? ""), value: String(f.value ?? ""), inline: Boolean(f.inline) }))
                  : undefined,
                channelId: input.channel_id ? String(input.channel_id) : undefined,
              }),
            context,
          ),
      },
      {
        name: "dm_user",
        description:
          "Send a direct message to a specific Discord user by user ID (get IDs by enabling Developer Mode in Discord; also shown as authorId in replies). Long content is auto-chunked.",
        input: schema({ user_id: str("Discord user ID."), content: str("Message text.") }, ["user_id", "content"]),
        execute: async (input: AnyRecord, context) =>
          run(() => service.sendDm(String(input.user_id ?? ""), String(input.content ?? "")), context),
      },
      {
        name: "send_file",
        description:
          "Attach a file from the workspace (relative path, or absolute) to a Discord message — screenshots, logs, generated artifacts. Max 25 MB. caption is optional message text.",
        input: schema(
          { file_path: str("Path to the file, relative to the project or absolute."), caption: str("Optional accompanying text."), channel_id: channelProp },
          ["file_path"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.sendFile({
                filePath: String(input.file_path ?? ""),
                caption: input.caption ? String(input.caption) : undefined,
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                baseDirectory,
              }),
            context,
          ),
      },
      {
        name: "ask_question",
        description:
          "Ask the user a free-text question in Discord and WAIT for their reply (blocks until they answer or timeout_seconds elapses). Returns {answered, text, authorId, ...} or {answered:false, timedOut:true}. Only replies from humans (and from allow-listed users, if configured) count. Ask one question at a time per channel.",
        input: schema(
          {
            question: str("The question to post."),
            channel_id: channelProp,
            timeout_seconds: timeoutProp,
            contains: str("Optional substring; only a reply containing this (case-insensitive) counts."),
          },
          ["question"],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Waiting for a Discord reply…")
          return run(
            () =>
              service.askText(String(input.question ?? ""), {
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                contains: input.contains ? String(input.contains) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "ask_choice",
        description:
          "Ask a multiple-choice question with Discord buttons (1–10 options) and WAIT for a click. Returns the chosen value/label and who clicked, or answered:false on timeout. Options: [{label, value?, emoji?, style?}]. For >10 options use ask_select.",
        input: schema(
          {
            question: str("The question to post above the buttons."),
            options: { type: "array", items: choiceOptionSchema, description: "1–10 options, each {label, value?, emoji?, style?}." },
            channel_id: channelProp,
            timeout_seconds: timeoutProp,
          },
          ["question", "options"],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Waiting for a Discord button choice…")
          return run(
            () =>
              service.askChoice(String(input.question ?? ""), choiceOptions(input.options), {
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "ask_select",
        description:
          "Ask a multiple-choice question with a Discord dropdown (1–25 options) and WAIT for a selection. Returns chosen value/label and who picked. Use when there are too many options for buttons.",
        input: schema(
          {
            question: str("The question to post above the dropdown."),
            options: { type: "array", items: choiceOptionSchema, description: "1–25 options {label, value?, description?, emoji?}." },
            channel_id: channelProp,
            timeout_seconds: timeoutProp,
            placeholder: str("Dropdown placeholder text."),
          },
          ["question", "options"],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Waiting for a Discord dropdown selection…")
          return run(
            () =>
              service.askSelect(String(input.question ?? ""), choiceOptions(input.options), {
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                placeholder: input.placeholder ? String(input.placeholder) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "ask_confirm",
        description:
          "Request explicit approval in Discord with Yes/No buttons and WAIT for the answer — e.g. 'Deploy to production?' Returns {approved: true|false|null}; null means timeout/abort (treat as NOT approved unless the user told you otherwise). confirm_label/cancel_label customize button text.",
        input: schema(
          {
            question: str("The decision being requested."),
            confirm_label: str("Affirmative button label (default 'Yes')."),
            cancel_label: str("Negative button label (default 'No')."),
            channel_id: channelProp,
            timeout_seconds: timeoutProp,
          },
          ["question"],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Waiting for Discord approval…")
          return run(
            () =>
              service.askConfirm(String(input.question ?? ""), {
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                confirmLabel: input.confirm_label ? String(input.confirm_label) : undefined,
                cancelLabel: input.cancel_label ? String(input.cancel_label) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "ask_questionnaire",
        description:
          "Run a multi-question questionnaire in Discord: posts an intro card, then asks each question in turn (text reply, buttons, dropdown, or yes/no) waiting for each answer, then posts a summary embed. questions: [{key, label, type: text|choice|select|confirm, options?, required? (default true), timeout_seconds?}]. Returns {completed, answers:{key:value}, missing?}. A required question timing out stops the questionnaire.",
        input: schema(
          {
            title: str("Questionnaire title."),
            intro: str("Optional instructions shown first."),
            questions: {
              type: "array",
              description: "1–20 questions.",
              items: schema(
                {
                  key: str("Stable answer key, e.g. 'deploy_target'. Letters/digits/_/- only."),
                  label: str("Human-readable question text."),
                  type: { type: "string", enum: ["text", "choice", "select", "confirm"], description: "How to ask." },
                  options: { type: "array", items: choiceOptionSchema, description: "For choice (≤10) / select (≤25)." },
                  required: bool("If false, a timeout records null and continues. Default true."),
                  timeout_seconds: timeoutProp,
                },
                ["key", "label", "type"],
              ),
            },
            channel_id: channelProp,
            timeout_seconds: timeoutProp,
          },
          ["title", "questions"],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Running Discord questionnaire…")
          return run(
            () =>
              service.askQuestionnaire({
                title: String(input.title ?? "Questionnaire"),
                intro: input.intro ? String(input.intro) : undefined,
                questions: questionnaireQuestions(input.questions),
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "poll",
        description:
          "Post a native Discord poll (2–10 answers, duration_hours 1–168, optional allow_multiselect) and return immediately with its message_id. Unlike ask_choice this does NOT wait — results are read later with poll_results (results may be partial until the poll expires or is ended).",
        input: schema(
          {
            question: str("Poll question."),
            answers: { type: "array", items: { type: "string" }, description: "2–10 answer strings." },
            duration_hours: num("How long the poll runs in hours (default 24, max 168)."),
            allow_multiselect: bool("Allow voting for multiple answers."),
            channel_id: channelProp,
          },
          ["question", "answers"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.sendMessage({
                content: "",
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                poll: {
                  question: String(input.question ?? ""),
                  answers: Array.isArray(input.answers) ? input.answers.map(String) : [],
                  durationHours: input.duration_hours !== undefined ? Number(input.duration_hours) : 24,
                  allowMultiselect: Boolean(input.allow_multiselect),
                },
              }),
            context,
          ),
      },
      {
        name: "poll_results",
        description:
          "Fetch current results (vote counts per answer) for a poll created by discord_poll, by message_id (channel_id optional if it's in the default channel).",
        input: schema({ message_id: str("Poll message ID."), channel_id: channelProp }, ["message_id"]),
        execute: async (input: AnyRecord, context) =>
          run(
            () => service.pollResults(input.channel_id ? String(input.channel_id) : undefined, String(input.message_id ?? "")),
            context,
          ),
      },
      {
        name: "end_poll",
        description: "End a Discord poll early by message_id (channel_id optional if in the default channel).",
        input: schema({ message_id: str("Poll message ID."), channel_id: channelProp }, ["message_id"]),
        execute: async (input: AnyRecord, context) =>
          run(
            () => service.endPoll(input.channel_id ? String(input.channel_id) : undefined, String(input.message_id ?? "")),
            context,
          ),
      },
      {
        name: "wait_for_reply",
        description:
          "Block and wait for the next human message in a channel (default channel if omitted) — e.g. after sending an update, wait for the human to respond. contains optionally filters. Returns the message or answered:false on timeout. (Messages arriving while the bot is connected are also captured for read_messages.)",
        input: schema(
          { channel_id: channelProp, timeout_seconds: timeoutProp, contains: str("Optional required substring (case-insensitive).") },
          [],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Listening on Discord for a reply…")
          return run(
            () =>
              service.waitForReply({
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                contains: input.contains ? String(input.contains) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "read_messages",
        description:
          "Read recent messages (default 20, max 100) from a channel, oldest first, excluding the bot's own messages (include_bots to include them). Use to catch up on what humans said while you were busy.",
        input: schema(
          { channel_id: channelProp, limit: num("How many recent messages (default 20, max 100)."), include_bots: bool("Include bot messages instead of only humans'.") },
          [],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.readMessages({
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                limit: input.limit !== undefined ? Number(input.limit) : undefined,
                includeBots: Boolean(input.include_bots),
              }),
            context,
          ),
      },
      {
        name: "list_feedback",
        description:
          "List queued feedback/questions people submitted in Discord with the /ask and /feedback slash commands (persisted across restarts; a submission also prompts the current session automatically when one is known — check me when a turn starts, or see counts in discord_status). Default status=queued (new, unclaimed), oldest first; peek only — nothing is claimed or removed. The loop: list_feedback (or wait_for_feedback) -> claim_feedback -> do the work -> answer_feedback (posts the reply back in Discord) -> the human closes with /feedback-done or you resolve_feedback.",
        input: schema(
          {
            status: {
              type: "string",
              enum: ["queued", "in_progress", "answered", "resolved", "dismissed", "pending", "all"],
              description: "Which items to return (default queued = new and waiting for the AI). pending = queued+in_progress+answered.",
            },
            kind: { type: "string", enum: ["question", "bug", "idea", "praise", "other", "chat"], description: "Only this kind (question = /ask; bug/idea/praise/other = /feedback; chat = plain messages relayed from the session channel)." },
            channel_id: channelProp,
            author_id: str("Only items from this Discord user ID."),
            limit: num("Max items, oldest first (default 20, max 100)."),
          },
          [],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            async () =>
              service.listFeedback({
                status: input.status ? input.status : undefined,
                kind: input.kind ? input.kind : undefined,
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                authorId: input.author_id ? String(input.author_id) : undefined,
                limit: input.limit !== undefined ? Number(input.limit) : undefined,
              }),
            context,
          ),
      },
      {
        name: "get_feedback",
        description:
          "Fetch one queued feedback/question item by its queue number (id like \"42\" or \"#42\"), including status, the AI's recorded answer, resolution, and event history.",
        input: schema({ id: str("Queue number, e.g. 42 or #42.") }, ["id"]),
        execute: async (input: AnyRecord, context) => run(async () => service.getFeedback(String(input.id ?? "")), context),
      },
      {
        name: "claim_feedback",
        description:
          "Claim a queued item so it moves queued -> in_progress (\"with the AI\"). Pass id to claim a specific item, or omit it to claim the oldest queued match (optional kind/channel_id filter). Re-claiming an in-progress item is a harmless no-op. Claim before doing the work so a restart/crash leaves a visible in-progress item instead of a silently lost one.",
        input: schema(
          {
            id: str("Queue number to claim (e.g. 42). Omit to claim the oldest queued item."),
            kind: { type: "string", enum: ["question", "bug", "idea", "praise", "other", "chat"], description: "With no id: only claim this kind." },
            channel_id: channelProp,
          },
          [],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            async () =>
              service.claimFeedback({
                id: input.id ? String(input.id) : undefined,
                kind: input.kind ? input.kind : undefined,
                channelId: input.channel_id ? String(input.channel_id) : undefined,
              }),
            context,
          ),
      },
      {
        name: "wait_for_feedback",
        description:
          "Block until the next feedback/question is queued in Discord (or a timeout passes) and return it — claimed (in_progress) by default, so the handling loop is: wait_for_feedback -> work -> answer_feedback. Use this when told to 'wait for questions/feedback on Discord': the human runs /ask or /feedback whenever ready, even mid-session. If items are already queued this returns the oldest immediately. Filters: kind, channel_id. claim:false peeks without claiming.",
        input: schema(
          {
            kind: { type: "string", enum: ["question", "bug", "idea", "praise", "other", "chat"], description: "Only wait for this kind." },
            channel_id: channelProp,
            timeout_seconds: timeoutProp,
            claim: bool("Claim the item (default true). Set false to peek at the next queued item without claiming it."),
          },
          [],
        ),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Waiting for Discord feedback/questions…")
          return run(
            () =>
              service.waitForFeedback({
                kind: input.kind ? input.kind : undefined,
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                timeoutSeconds: input.timeout_seconds !== undefined ? Number(input.timeout_seconds) : undefined,
                claim: input.claim !== undefined ? Boolean(input.claim) : undefined,
                signal: context.signal,
              }),
            context,
          )
        },
      },
      {
        name: "answer_feedback",
        description:
          "Answer a queued feedback/question (#id) and post the answer back in Discord: as a reply to the submission's acknowledgement card in the same channel, or by DM when the item was submitted privately. Marks the item answered (records delivery + message ids); the human then closes it with /feedback-done or the Done button. Long answers are chunked at Discord's 2000-char limit. If delivery fails (e.g. DMs closed) the item stays claimable and the error says so — fix and call again. Prefer this over resolve_feedback so the person actually gets their answer.",
        input: schema({ id: str("Queue number, e.g. 42 or #42."), answer: str("The answer/feedback-response text to post in Discord.") }, ["id", "answer"]),
        execute: async (input: AnyRecord, context) => {
          await progress(context, "Posting the Discord answer…")
          return run(() => service.answerFeedback(String(input.id ?? ""), String(input.answer ?? "")), context)
        },
      },
      {
        name: "resolve_feedback",
        description:
          "Close a feedback item without (another) Discord post: resolved by default, or dismissed:true with an optional note. Use after answer_feedback when the human has confirmed, or to dismiss stale/no-longer-needed items. Prefer answer_feedback first so the submitter hears back.",
        input: schema(
          {
            id: str("Queue number, e.g. 42 or #42."),
            dismissed: bool("true = dismiss instead of resolve."),
            note: str("Optional closing note recorded on the item."),
          },
          ["id"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            async () =>
              service.resolveFeedback(String(input.id ?? ""), {
                dismissed: Boolean(input.dismissed),
                note: input.note ? String(input.note) : undefined,
              }),
            context,
          ),
      },
      {
        name: "edit_message",
        description:
          "Edit the bot's own message in place (≤2000 chars) — e.g. update a status/progress message instead of spamming new ones. channel_id + message_id required.",
        input: schema(
          { channel_id: str("Channel ID."), message_id: str("Message ID to edit."), content: str("New content (max 2000 chars).") },
          ["channel_id", "message_id", "content"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.editMessage({
                channelId: String(input.channel_id ?? ""),
                messageId: String(input.message_id ?? ""),
                content: String(input.content ?? ""),
              }),
            context,
          ),
      },
      {
        name: "delete_message",
        description: "Delete one of the bot's messages by channel_id + message_id (mistake cleanup).",
        input: schema({ channel_id: str("Channel ID."), message_id: str("Message ID to delete.") }, ["channel_id", "message_id"]),
        execute: async (input: AnyRecord, context) =>
          run(
            () => service.deleteMessage({ channelId: String(input.channel_id ?? ""), messageId: String(input.message_id ?? "") }),
            context,
          ),
      },
      {
        name: "react",
        description:
          "Add an emoji reaction (unicode like ✅, or a custom emoji name:id) to a message by channel_id + message_id — a lightweight acknowledgement.",
        input: schema(
          { channel_id: str("Channel ID."), message_id: str("Message ID."), emoji: str("Emoji to add.") },
          ["channel_id", "message_id", "emoji"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.react({
                channelId: String(input.channel_id ?? ""),
                messageId: String(input.message_id ?? ""),
                emoji: String(input.emoji ?? "✅"),
              }),
            context,
          ),
      },
      {
        name: "pin_message",
        description: "Pin or unpin a message by channel_id + message_id (pinned:true/false). Good for anchoring the current status/request.",
        input: schema(
          { channel_id: str("Channel ID."), message_id: str("Message ID."), pinned: bool("true to pin, false to unpin.") },
          ["channel_id", "message_id", "pinned"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.setPinned({
                channelId: String(input.channel_id ?? ""),
                messageId: String(input.message_id ?? ""),
                pinned: Boolean(input.pinned),
              }),
            context,
          ),
      },
      {
        name: "create_thread",
        description:
          "Create a public thread in the default (or given) channel — optionally branched from message_id — for a focused side-discussion. Returns the thread ID; message it by passing it as channel_id. archive_minutes must be 60|1440|4320|10080.",
        input: schema(
          {
            name: str("Thread name (max 100 chars)."),
            channel_id: channelProp,
            message_id: str("Optional message to start the thread from."),
            archive_minutes: num("Inactivity auto-archive: 60, 1440 (default), 4320, or 10080."),
          },
          ["name"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.createThread({
                name: String(input.name ?? ""),
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                messageId: input.message_id ? String(input.message_id) : undefined,
                archiveMinutes: input.archive_minutes !== undefined ? Number(input.archive_minutes) : undefined,
              }),
            context,
          ),
      },
      {
        name: "create_private_channel",
        description:
          "Create (or reuse) a PRIVATE text channel with a name you choose — e.g. '<project>-ai-comms' for session/project-scoped comms. @everyone gets no access; only the bot and the owner's allow-listed user(s) can view/post. Idempotent by name within the guild. Returns the channel ID — pass it as channel_id to keep this session's messages/updates/questions there. (Complements the automatic per-session #ai-<session> channels.)",
        input: schema(
          {
            name: str("Channel name you want (e.g. 'mccr-ai-comms'). Lowercased by Discord; spaces become hyphens."),
            guild_id: str("Optional guild ID. Omit to use the default channel's guild (or the bot's first guild)."),
            topic: str("Optional channel topic."),
          },
          ["name"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.ensurePrivateChannel({
                name: String(input.name ?? ""),
                guildId: input.guild_id ? String(input.guild_id) : undefined,
                topic: input.topic ? String(input.topic) : undefined,
              }),
            context,
          ),
      },
      {
        name: "rename_channel",
        description:
          "Rename a Discord text channel — by default THIS session's own channel — to reflect what you are currently doing and on which project (e.g. 'simple-communicate-answering-discord-feedback'), instead of the opaque auto-generated ai-<session> name. The name is sanitized to Discord rules (lowercase, spaces/punctuation become hyphens, max 100 chars); the session-channel registry is updated to match. Optionally also set topic. Discord limits renames to 2 per 10 minutes per channel.",
        input: schema(
          {
            name: str("New channel name (e.g. '<project>-<activity>'). Sanitized to lowercase hyphens."),
            channel_id: channelProp,
            topic: str("Optional new channel topic describing current activity/project."),
          },
          ["name"],
        ),
        execute: async (input: AnyRecord, context) =>
          run(
            () =>
              service.renameChannel({
                name: String(input.name ?? ""),
                channelId: input.channel_id ? String(input.channel_id) : undefined,
                topic: input.topic !== undefined ? String(input.topic) : undefined,
              }),
            context,
          ),
      },
    ]

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "discord",
        description:
          "Communicate with people over Discord via the user's bot: send updates/messages/embeds/DMs/files, ask questions (text, buttons, dropdowns, yes/no approvals, questionnaires, polls), wait for and read replies, edit/react/pin, threads, channel discovery — and drain the feedback queue: people run /ask and /feedback slash commands in Discord, which queue persistently; use list_feedback / wait_for_feedback to pick items up, claim_feedback, then answer_feedback to reply in Discord (items auto-resolve on delivery by default — no /feedback-done needed — unless autoResolveFeedback is off). The bot token is never available to tools; the default channel is the one the user configured.",
      })
      for (const tool of tools) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.input,
          options: { namespace: "discord", codemode: true },
          execute: tool.execute,
        } as never)
      }
    })

    // Connect eagerly (when a token exists) so replies arriving while the AI
    // is doing other work are buffered instead of missed. Failures are
    // logged token-free; tools will surface a clean error and retry.
    if (config.hasToken) {
      void service.connect().catch((error) => {
        console.error(`[simple-communicate] ${sanitizeError(error, config.token)}`)
      })
    } else {
      console.log(
        "[simple-communicate] No Discord token configured yet — run `npm run setup` in a terminal to enable the discord tools.",
      )
    }

    return async () => {
      await service.destroy()
    }
  },
})
