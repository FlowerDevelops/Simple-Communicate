# Simple Communicate

An [OpenCode](https://opencode.ai) plugin that gives an AI a Discord voice: it can post updates, ask questions, run questionnaires, request approvals, send files, read replies, and more — through **your** Discord bot, in **your** chosen channel. It also works the other way: people in your Discord can run **`/ask` / `/feedback` slash commands** to queue questions and feedback for the AI, and the AI picks them up, answers back in Discord, and closes the loop (see [Feedback & questions from Discord](#feedback--questions-from-discord-slash-commands)). Each session also gets its own Discord channel (created at session start, never by a slash command) where the AI asks/answers and plain chat relays straight into the session.

The bot token is the interesting part. You type it into a setup script that *you* run in a terminal. It's stored in a `0600` file **outside your workspace**, read only by the plugin process. It is never a tool argument, never in `opencode.json(c)`, never in tool results, and it's scrubbed from every error message — so the AI can talk all day without ever seeing (or being able to leak) it. See [How the token stays secret](#how-the-token-stays-secret-and-its-limits) for the honest details and limits.

## What the AI can do

Tools are registered in the `discord` namespace:

| Tool | What it does |
| --- | --- |
| `discord_status` | Connection check: bot identity, guilds, default channel (never returns the token) |
| `discord_list_channels` | List text channels + IDs the bot can see |
| `discord_send_message` | Plain message (auto-split at Discord's 2000-char limit), optional reply |
| `discord_send_update` | Colored status embed — `info` / `success` / `warning` / `error` / `urgent` (urgent can ping you) |
| `discord_send_embed` | Rich embeds with fields, color, link, footer |
| `discord_dm_user` | DM a specific user by ID |
| `discord_send_file` | Attach a workspace file (screenshot, log, artifact; ≤25 MB) |
| `discord_ask_question` | Free-text question; **waits** for the human's reply |
| `discord_ask_choice` | Multiple-choice with buttons (≤10); waits for a click |
| `discord_ask_select` | Multiple-choice dropdown (≤25); waits for a pick |
| `discord_ask_confirm` | Yes/No approval request ("Deploy?"); waits, timeout ⇒ `approved: null` |
| `discord_ask_questionnaire` | Multi-question form (text / choice / select / confirm), asked in turn, with a summary card |
| `discord_poll` | Native Discord poll (doesn't block) |
| `discord_poll_results` / `discord_end_poll` | Read vote counts / close a poll early |
| `discord_wait_for_reply` | Block until the next human message in a channel |
| `discord_read_messages` | Catch up on recent channel messages (humans only by default) |
| `discord_edit_message` / `discord_delete_message` | Fix or remove the bot's own messages |
| `discord_react` / `discord_pin_message` | Emoji reactions, pin/unpin |
| `discord_create_thread` | Start a thread for a side discussion |
| `discord_create_private_channel` | Create/reuse a private project channel (e.g. `<project>-ai-comms`) |
| `discord_rename_channel` | Rename a channel (default: this session's) to `<project>-<current activity>`, optional topic; updates the session registry (Discord allows 2 renames/10 min/channel) |
| `discord_list_feedback` | List queued `/ask` + `/feedback` submissions (peek; counts included) |
| `discord_wait_for_feedback` | Block until the next queued submission arrives, then claim it |
| `discord_claim_feedback` | Claim an item (`queued → in_progress`) before working on it |
| `discord_get_feedback` | One queued item by number, with answer/resolution/history |
| `discord_answer_feedback` | Post the AI's answer back in Discord; marks the item `answered` |
| `discord_resolve_feedback` | Close an item (`resolved` / `dismissed`) with an optional note |

Interactive tools (`ask_*`, `wait_for_reply`) block until a human answers or `timeout_seconds` elapses (default 300s, max 3600s), and return structured JSON: e.g. `ask_confirm` returns `{ "approved": true, "userId": "..." }` or `{ "approved": null, "timedOut": true }`.

## Feedback & questions from Discord (slash commands)

The AI isn't the only one who can start a conversation. When the plugin connects, it registers Discord **slash commands** on your bot (per-guild by default — they appear instantly; see `slashCommandScope` below). Anyone who passes the allow-list (everyone, if none is configured — strongly consider setting `allowUserIds`) can then queue work for the AI without waiting for it to ask something first:

| Command | What happens |
| --- | --- |
| `/ask question:… [private:true]` | Queues a **question** for the AI |
| `/feedback message:… [kind: bug\|idea\|praise\|other] [private:true]` | Queues **feedback** |
| `/queue` | Private overview: what's waiting, counts by status |
| `/feedback-status 42` | One item's status, answer, and closure note |
| `/feedback-done 42` · `/feedback-dismiss 42` | Close an item (or use the ✅/🗑️ buttons on its card) |
| `/feedback-help` | The above, in Discord |

**The loop, end to end:**

1. A person runs `/ask` or `/feedback`. Discord shows an acknowledgement card with the queue number (`#42`), and the submission is **persisted to a queue file outside the workspace** (`~/.config/simple-communicate/queue.json`, mode `0600`, atomic writes) — so it survives the AI being busy, OpenCode restarting, or the bot reconnecting. With `private:true` the card is ephemeral and the answer will arrive by DM instead of in-channel.
2. The AI drains the queue: `discord_list_feedback` to peek (or `discord_status`, which reports pending counts), `discord_wait_for_feedback` to block until the next submission lands, then `discord_claim_feedback` (`queued → in_progress`). Items the AI has claimed but not finished stay visible as `in_progress` if something crashes.
3. The AI does the work and calls `discord_answer_feedback 42 "…"`, which **posts the answer back in Discord** — as a reply to the submission's card in the same channel, or by DM for private items — and marks it `answered`. Long answers are chunked at Discord's 2000-char limit. If the DM can't be delivered (closed DMs), the tool says so and the item stays claimable for a retry; nothing is marked answered until Discord accepted the message.
4. Items **auto-resolve once the answer is delivered** (default; disable with `autoResolveFeedback=false` / `SIMPLE_COMMUNICATE_AUTO_RESOLVE=0`) — no `/feedback-done` needed. The submitter can still re-close/reopen via `/feedback-done 42` or the card's **✅ Done** button (🗑️ dismisses instead), and either side can close via `discord_resolve_feedback`. Every transition is recorded on the item's timeline (`discord_get_feedback`).

**Actually asking the AI:** a submission doesn't just sit in the queue. Every Discord tool call reveals its session, and a new submission is **prompted into the current session** (queued delivery — it won't interrupt a running turn; an idle session resumes and handles it, then answers via `discord_answer_feedback`). If the AI is already blocked in `discord_wait_for_feedback`/an `ask_*` tool, it receives the item through that tool instead — no double delivery. If no session is known yet (nobody has called a Discord tool since startup), the item waits in the queue and is prompted into the next session that shows up. The queue caps at 100 pending items and 1000 stored items (oldest resolved/dismissed are pruned first); a full queue refuses new submissions out loud instead of dropping them.

### Session channels

At the **start of a session** (its first Discord tool call — never from a slash command), the plugin creates a dedicated text channel for that (root) session, `#ai-<session>`, in the configured guild (see `guildId` below), posts an intro there, and remembers the mapping across restarts. If `allowUserIds` is set, the channel is private to the bot + those users. From then on, that session's messages default to its channel (an explicit `channel_id` still wins), so the AI asks and answers there.

Plain chat in a session channel **relays properly**: a message from an allowed user is queued as a `chat` item and prompted into that session — unless the AI is already blocked in an `ask_*`/`wait_for_reply` call for that channel, in which case the message goes straight to the waiting tool. Bots and non-allow-listed users are never relayed. `discord_status` reports the current session's channel (or why creation failed). Each session gets its own channel; delete old ones in Discord whenever — the mapping is verified on reuse and recreated if the channel is gone.

Creating channels needs the **Manage Channels** permission for the bot (see the updated invite permissions in Quick start). If it's missing, everything else keeps working — messages just go to the default channel as before.

Commands are visible to everyone who can use apps in the server (Discord has no per-user command ACLs), but submissions and management are enforced in the handler against `allowUserIds` — strangers get an ephemeral refusal and nothing is queued. Registration is idempotent: unchanged command sets aren't re-PUT on every reload.

## Quick start

### 1. Create the Discord bot

1. Go to the [Discord developer portal](https://discord.com/developers/applications) → **New Application**.
2. Open **Bot** → **Add Bot**. Under **Privileged Gateway Intents**, enable **Message Content Intent** (without it, the bot can't read replies — the AI would be talking into a void). The other privileged intents are not needed.
3. On the same page, **Reset Token** / **Copy** the token. **This is the secret** — don't paste it into chat, code, or config files.
4. Invite it to your server: **OAuth2 → URL Generator**, scopes `bot`, permissions at least: *View Channel, Send Messages, Send Polls, Read Message History, Embed Links, Attach Files, Add Reactions, Manage Messages, Manage Channels, Create Public Threads*. Or build the URL manually:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot&permissions=309237771344` (the number above, pre-summed; `Manage Channels` is for creating per-session channels)
5. In Discord, enable **Settings → Advanced → Developer Mode** so you can copy channel/user IDs (right-click a channel or user → *Copy ID*).

### 2. Store the token (you run this, in your own terminal)

```sh
git clone https://github.com/FlowerDevelops/Simple-Communicate.git
cd Simple-Communicate
npm install
npm run setup
```

Setup asks for the token with hidden input, validates it against Discord, then walks you through picking:

- **the default channel** — the channel everything goes to unless a tool call passes `channel_id` (pick from a numbered list of the bot's channels, paste an ID, or skip),
- optionally **your user ID** — urgent updates ping you, and only you can answer the AI (recommended).

It writes, outside any workspace:

```
~/.config/simple-communicate/token.txt    the token, mode 0600
~/.config/simple-communicate/config.json  default channel / ping user / allow-list, mode 0600
```

Verify anytime without printing the token:

```sh
npm run setup -- --check
```

> ⚠️ Run setup yourself in a separate terminal. Don't ask the AI to run it, and never paste the token into a chat prompt.

### 3. Enable the plugin in OpenCode

**Option A — just this repo** (dogfooding): open OpenCode inside the clone. The included `opencode.jsonc` loads the plugin from `./`.

**Option B — a specific project:** add to that project's `opencode.jsonc` (adjust the path):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/Simple-Communicate",
      "options": {
        // Everything below is NON-secret. There is deliberately no token option.
        "defaultChannelId": "123456789012345678",   // optional if setup already stored one
        "pingUserId": "987654321098765432",          // optional
        "allowUserIds": ["987654321098765432"]      // optional: only these users may answer
      }
    }
  ]
}
```

**Option C — everywhere, via symlink:** `ln -s /absolute/path/to/Simple-Communicate ~/.config/opencode/plugins/simple-communicate` — plugins under `.opencode/plugins/` (or the global `~/.config/opencode/plugins/`) load automatically.

Reload OpenCode (`/reload`), then try: *"Call discord_status and tell me where your messages will go."* On connect the plugin also registers the `/ask` + `/feedback` slash commands on your bot — try `/feedback-help` in Discord right after reloading.

## How the token stays secret (and its limits)

- The plugin reads the token from, in order: `SIMPLE_COMMUNICATE_DISCORD_TOKEN` / `DISCORD_BOT_TOKEN` environment variable, or the token file (`~/.config/simple-communicate/token.txt`, overridable via `SIMPLE_COMMUNICATE_TOKEN_FILE` / the `tokenFile` plugin option).
- There is **no token plugin option and no token tool argument**. Options live in `opencode.json(c)`, which the AI may legitimately read — so a token placed there would be visible to it. The plugin simply refuses that design.
- Tool results never include the token, connection errors are scrubbed of it (and of token-shaped strings), and `discord_status` reports only booleans/IDs (`configured`, `tokenSource`, file path).
- The token file is outside every workspace, sits in a `0700` directory, and is written `0600`, so other local users (and casual workspace reads) can't get at it.

**Honest limit:** the AI runs as your OS user. An agent with unrestricted shell/file access *as you* could still go hunting for the file — permissions rules in OpenCode are a policy layer, not a sandbox boundary. For a hard boundary, also deny the AI access to the config directory:

```jsonc
{
  "permissions": [
    { "action": "read", "resource": "~/.config/simple-communicate/**", "effect": "deny" },
    { "action": "external_directory", "resource": "~/.config/simple-communicate/**", "effect": "deny" },
    { "action": "shell", "resource": "*", "effect": "ask" }
  ]
}
```

That makes the normal read/shell paths refuse the token location; a deliberately malicious agent running arbitrary code as your user is out of scope for any same-user tool. If the token is ever exposed, reset it in the developer portal (Bot → Reset Token) and re-run setup.

## Configuration reference

All non-secret. Precedence: plugin options > environment > `config.json` written by setup.

| Setting | Option / env var | Meaning |
| --- | --- | --- |
| `defaultChannelId` | `defaultChannelId` / `SIMPLE_COMMUNICATE_CHANNEL_ID` | Channel everything posts to by default. **Set this (or pick one in setup) to choose where messages go.** Any tool's `channel_id` overrides it per-call. |
| `defaultChannelName` | `defaultChannelName` / `SIMPLE_COMMUNICATE_CHANNEL_NAME` | Fallback: resolve the default channel by name across the bot's guilds. Ambiguous names error with the matching IDs. |
| `pingUserId` | `pingUserId` / `SIMPLE_COMMUNICATE_PING_USER_ID` | User pinged by `urgent` updates (or any update with `ping: true`). |
| `allowUserIds` | `allowUserIds` / `SIMPLE_COMMUNICATE_ALLOW_USER_IDS` | If set, only these users' replies/clicks count as answers. Strongly recommended. |
| `queueFile` | `queueFile` / `SIMPLE_COMMUNICATE_QUEUE_FILE` | Where queued `/ask` + `/feedback` submissions persist (default `~/.config/simple-communicate/queue.json`, mode `0600`). Delete the file to reset the queue. |
| `guildId` | `guildId` / `SIMPLE_COMMUNICATE_GUILD_ID` | Guild that per-session channels are created in. Unset: the default channel's guild, else the bot's only guild (creation is skipped with a `discord_status` explanation if that's ambiguous). |
| `sessionChannelsFile` | `sessionChannelsFile` / `SIMPLE_COMMUNICATE_SESSION_CHANNELS_FILE` | Where session→channel mappings persist (default `~/.config/simple-communicate/sessions.json`, mode `0600`). |
| `slashCommandScope` | `slashCommandScope` / `SIMPLE_COMMUNICATE_SLASH_SCOPE` | Where to register slash commands: `guild` (default — per-server, appears **instantly**), `global` (once for all servers/DMs, can take ~1h to propagate), or `both`. |
| `slashCommandsEnabled` | `slashCommandsEnabled` / `SIMPLE_COMMUNICATE_SLASH_COMMANDS` | Set `false`/`0` to disable slash-command registration/handling entirely (e.g. if another bot owns those names). |
| `tokenFile` | `tokenFile` / `SIMPLE_COMMUNICATE_TOKEN_FILE` | Alternate token file location (default `~/.config/simple-communicate/token.txt`). Non-secret path only. |
| `configFile` | `configFile` / `SIMPLE_COMMUNICATE_CONFIG_FILE` | Alternate location of the setup-written JSON config. |

Env-only: `SIMPLE_COMMUNICATE_DISCORD_TOKEN` or `DISCORD_BOT_TOKEN` (plugin process env; convenient for CI, but the file setup above is the recommended day-to-day route — anyone able to inspect the AI's environment could see these).

## Example prompts for the AI

- *"Post an update to Discord when the tests pass, and ask me on Discord before deploying."*
- *"Use a Discord questionnaire to ask: deploy target (buttons: staging/production), leave a note? (text, optional), proceed? (yes/no)."*
- *"DM me the link to the build artifact file, then wait for my reply on Discord."* → the AI uses `discord_send_file` + `discord_wait_for_reply`.
- *"Read the last 20 messages in the Discord channel and summarize what people asked for."*
- *"Create a Discord poll: 'Ship Friday or Monday?', read results in an hour."* (the AI will check back with `discord_poll_results`.)
- *"Wait for questions/feedback on Discord with discord_wait_for_feedback, and answer each one with discord_answer_feedback."* → then anyone can run `/ask …` in Discord and get a queued answer back.
- *"Check discord_list_feedback — if anyone queued feedback, work through it, answer each item, and tell me what you did."*

## Development

```sh
npm install
npm test          # unit tests: config/token handling, redaction, chunking, waiters, feedback queue
npm run typecheck
npm run setup -- --check
```

Layout: `src/index.ts` (tool definitions, session host binding), `src/service.ts` (Discord logic over discord.js, REST/gateway, slash-command registration/handling, session-channel creation/routing/relay, answer delivery, prompting the current session), `src/feedback.ts` (the persistent queue: lifecycle, caps, waiters — Discord-free and unit-tested), `src/session-channels.ts` (session→channel registry), `src/config.ts` (token/config resolution + redaction), `setup.mjs` (human-only interactive setup), `test/` (node:test, no network, no token needed).

To try it against a real bot, run setup, (re)load OpenCode, and ask for `discord_status` — then `discord_send_message` with something harmless. Interactive tools need a human in the channel to answer within `timeout_seconds`.

## Troubleshooting

- **`discord_status` says not configured** — run `npm run setup` (in your own terminal), check the path it prints, then `/reload` OpenCode.
- **Connect fails / disallowed intents** — enable **Message Content Intent** on the bot page in the developer portal. The `Ask`/`wait`/`read` tools need it; sending alone doesn't.
- **"No channel specified"** — pick a default in setup, set `defaultChannelId`, or pass `channel_id`. Use `discord_list_channels` to find IDs.
- **The AI times out waiting** — somebody must reply/click *in that channel* (and, if configured, be on `allowUserIds`). `ask_confirm` timeout ⇒ `approved: null`, i.e. not approved.
- **Replies ignored** — check `allowUserIds`: a non-listed user's messages and clicks never count as answers (by design).
- **Bot silent in a channel** — the bot needs View Channel + Send Messages (+ Read Message History for reads/polls) *in that specific channel*, including category overwrites.
- **Token leaked anywhere** — developer portal → your app → Bot → **Reset Token**, then `npm run setup` again. Never commit `token.txt` (it's gitignored, and lives outside the repo anyway).
- **Slash commands don't show up in Discord** — they register per-guild on OpenCode load (check the `[simple-communicate]` log lines for registration counts/failures), so `/reload` OpenCode and wait a few seconds. With `slashCommandScope: "global"` propagation can take up to ~1 hour. The bot must be a member of that server, and *you* need permission to use apps/commands in the channel. Also check `slashCommandsEnabled` isn't off and `discord_status` reports `slashCommandsEnabled: true`.
- **`/ask` says only allow-listed users…** — by design when `allowUserIds` is set: add your ID (or set `pingUserId` via setup, which allow-lists you).
- **The queue refuses new items ("already has 100 pending")** — ask the AI to drain it (`discord_list_feedback` → `discord_answer_feedback`/`discord_resolve_feedback`), or close stale items with `/feedback-done` / `/feedback-dismiss`.
- **Answers to private `/ask`s fail to DM** — the submitter has DMs from server members closed. The item stays `in_progress`; have them open DMs (or re-submit without `private:true`), then retry `discord_answer_feedback`.
- **No per-session channel was created** — check `discord_status` → `sessionChannel.error`. Usual causes: the bot lacks **Manage Channels** in that server (re-invite with the updated permissions URL above), or the guild is ambiguous (set `guildId` / a default channel). Creation is retried on later tool calls. Chat relay and session prompting only apply to channels in the registry.
- **`/ask` queued but the AI didn't react** — prompting needs a known session: if no Discord tool had been called yet, the item is prompted into the first session that calls one. Check `discord_status` → `feedback.currentSessionId`, and the plugin log for prompt failures (archived/deleted sessions reject prompts; the item stays queued for `discord_list_feedback`).

## Uninstall / revoke

Remove the plugin entry (or symlink), delete `~/.config/simple-communicate/`, and reset the token in the developer portal if you no longer use the bot.

## License

MIT — see [LICENSE](LICENSE).

