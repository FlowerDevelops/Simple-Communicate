# Simple Communicate

An [OpenCode](https://opencode.ai) plugin that gives an AI a Discord voice: it can post updates, ask questions, run questionnaires, request approvals, send files, read replies, and more — through **your** Discord bot, in **your** chosen channel.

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

Interactive tools (`ask_*`, `wait_for_reply`) block until a human answers or `timeout_seconds` elapses (default 300s, max 3600s), and return structured JSON: e.g. `ask_confirm` returns `{ "approved": true, "userId": "..." }` or `{ "approved": null, "timedOut": true }`.

## Quick start

### 1. Create the Discord bot

1. Go to the [Discord developer portal](https://discord.com/developers/applications) → **New Application**.
2. Open **Bot** → **Add Bot**. Under **Privileged Gateway Intents**, enable **Message Content Intent** (without it, the bot can't read replies — the AI would be talking into a void). The other privileged intents are not needed.
3. On the same page, **Reset Token** / **Copy** the token. **This is the secret** — don't paste it into chat, code, or config files.
4. Invite it to your server: **OAuth2 → URL Generator**, scopes `bot`, permissions at least: *View Channel, Send Messages, Send Polls, Read Message History, Embed Links, Attach Files, Add Reactions, Manage Messages, Create Public Threads*. Or build the URL manually:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot&permissions=309237771328` (the number above, pre-summed)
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

Reload OpenCode (`/reload`), then try: *"Call discord_status and tell me where your messages will go."*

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
| `tokenFile` | `tokenFile` / `SIMPLE_COMMUNICATE_TOKEN_FILE` | Alternate token file location (default `~/.config/simple-communicate/token.txt`). Non-secret path only. |
| `configFile` | `configFile` / `SIMPLE_COMMUNICATE_CONFIG_FILE` | Alternate location of the setup-written JSON config. |

Env-only: `SIMPLE_COMMUNICATE_DISCORD_TOKEN` or `DISCORD_BOT_TOKEN` (plugin process env; convenient for CI, but the file setup above is the recommended day-to-day route — anyone able to inspect the AI's environment could see these).

## Example prompts for the AI

- *"Post an update to Discord when the tests pass, and ask me on Discord before deploying."*
- *"Use a Discord questionnaire to ask: deploy target (buttons: staging/production), leave a note? (text, optional), proceed? (yes/no)."*
- *"DM me the link to the build artifact file, then wait for my reply on Discord."* → the AI uses `discord_send_file` + `discord_wait_for_reply`.
- *"Read the last 20 messages in the Discord channel and summarize what people asked for."*
- *"Create a Discord poll: 'Ship Friday or Monday?', read results in an hour."* (the AI will check back with `discord_poll_results`.)

## Development

```sh
npm install
npm test          # unit tests: config/token handling, redaction, chunking, waiters
npm run typecheck
npm run setup -- --check
```

Layout: `src/index.ts` (tool definitions), `src/service.ts` (Discord logic over discord.js, REST/gateway), `src/config.ts` (token/config resolution + redaction), `setup.mjs` (human-only interactive setup), `test/` (node:test, no network, no token needed).

To try it against a real bot, run setup, (re)load OpenCode, and ask for `discord_status` — then `discord_send_message` with something harmless. Interactive tools need a human in the channel to answer within `timeout_seconds`.

## Troubleshooting

- **`discord_status` says not configured** — run `npm run setup` (in your own terminal), check the path it prints, then `/reload` OpenCode.
- **Connect fails / disallowed intents** — enable **Message Content Intent** on the bot page in the developer portal. The `Ask`/`wait`/`read` tools need it; sending alone doesn't.
- **"No channel specified"** — pick a default in setup, set `defaultChannelId`, or pass `channel_id`. Use `discord_list_channels` to find IDs.
- **The AI times out waiting** — somebody must reply/click *in that channel* (and, if configured, be on `allowUserIds`). `ask_confirm` timeout ⇒ `approved: null`, i.e. not approved.
- **Replies ignored** — check `allowUserIds`: a non-listed user's messages and clicks never count as answers (by design).
- **Bot silent in a channel** — the bot needs View Channel + Send Messages (+ Read Message History for reads/polls) *in that specific channel*, including category overwrites.
- **Token leaked anywhere** — developer portal → your app → Bot → **Reset Token**, then `npm run setup` again. Never commit `token.txt` (it's gitignored, and lives outside the repo anyway).

## Uninstall / revoke

Remove the plugin entry (or symlink), delete `~/.config/simple-communicate/`, and reset the token in the developer portal if you no longer use the bot.

## License

MIT — see [LICENSE](LICENSE).

