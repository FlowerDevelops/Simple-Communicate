#!/usr/bin/env node
/**
 * Human-run setup for Simple Communicate.
 *
 * Run this yourself in a terminal — never ask an AI to run it for you, and
 * never paste your token into chat. The token prompt is hidden (no echo on
 * POSIX terminals), validated against Discord, and written to a 0600 file
 * OUTSIDE any workspace:
 *
 *   ~/.config/simple-communicate/token.txt   (the secret, mode 0600)
 *   ~/.config/simple-communicate/config.json (default channel, ping user)
 *
 * The OpenCode plugin reads those files itself; the token is never passed
 * to the AI, never a tool argument, and is scrubbed from errors/logs.
 *
 * Usage:
 *   node setup.mjs                 interactive setup
 *   node setup.mjs --check         verify the stored token + config, print bot/channel
 *   node setup.mjs --channel <id>  set default channel non-interactively (with --check-style token prompt)
 *   node setup.mjs --ping <userId> user to ping / accept answers from
 *   node setup.mjs --allow <id,id> extra allowed user IDs
 *   --token-file <path>  --config-file <path>  --queue-file <path>   override locations
 */
import { createInterface } from "node:readline/promises"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const API = "https://discord.com/api/v10"

function parseArgs(argv) {
  const args = { check: false, channel: undefined, ping: undefined, allow: undefined, tokenFile: undefined, configFile: undefined, queueFile: undefined }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--check") args.check = true
    else if (a === "--channel") args.channel = argv[++i]
    else if (a === "--ping") args.ping = argv[++i]
    else if (a === "--allow") args.allow = argv[++i]
    else if (a === "--token-file") args.tokenFile = argv[++i]
    else if (a === "--config-file") args.configFile = argv[++i]
    else if (a === "--queue-file") args.queueFile = argv[++i]
    else if (a === "--help" || a === "-h") {
      console.log("Usage: node setup.mjs [--check] [--channel <id>] [--ping <userId>] [--allow <id,id>] [--token-file <path>] [--config-file <path>] [--queue-file <path>]")
      process.exit(0)
    } else {
      console.error(`Unknown argument: ${a}\nRun with --help.`)
      process.exit(2)
    }
  }
  return args
}

function defaultPaths(args) {
  const home = homedir()
  const configHome = process.env.XDG_CONFIG_HOME?.trim()
    ? join(process.env.XDG_CONFIG_HOME.trim(), "simple-communicate")
    : join(home, ".config", "simple-communicate")
  const expand = (p) =>
    !p ? undefined : p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p
  return {
    tokenFile: expand(args.tokenFile) || process.env.SIMPLE_COMMUNICATE_TOKEN_FILE || join(configHome, "token.txt"),
    configFile: expand(args.configFile) || process.env.SIMPLE_COMMUNICATE_CONFIG_FILE || join(configHome, "config.json"),
    queueFile: expand(args.queueFile) || process.env.SIMPLE_COMMUNICATE_QUEUE_FILE || join(configHome, "queue.json"),
  }
}

function readTokenFile(path) {
  try {
    if (!existsSync(path)) return undefined
    const t = readFileSync(path, "utf8").trim()
    return t.length > 0 ? t : undefined
  } catch {
    return undefined
  }
}

function readConfig(path) {
  try {
    if (!existsSync(path)) return {}
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function discordGet(token, path) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bot ${token}` } })
  const body = await res.json().catch(() => ({}))
  return { status: res.status, body }
}

async function validateToken(token) {
  const { status, body } = await discordGet(token, "/users/@me")
  if (status !== 200) {
    const hint =
      status === 401
        ? "Discord rejected this token (401). Copy the token from your bot page (Bot → Token → Copy) — not the client secret, not the application ID."
        : `Discord returned HTTP ${body?.message ? `${status}: ${body.message}` : status}.`
    throw new Error(hint)
  }
  return body // { id, username, ... }
}

async function listTextChannels(token) {
  const { body: guilds } = await discordGet(token, "/users/@me/guilds")
  if (!Array.isArray(guilds)) return []
  const out = []
  for (const g of guilds) {
    const { body: channels } = await discordGet(token, `/guilds/${g.id}/channels`)
    if (!Array.isArray(channels)) continue
    for (const c of channels) {
      // 0 = GUILD_TEXT, 5 = GUILD_ANNOUNCEMENT, 15 = GUILD_FORUM
      if ([0, 5, 15].includes(c.type)) out.push({ id: c.id, name: c.name, guildId: g.id, guildName: g.name, type: c.type })
    }
  }
  return out
}

/** Prompt with echo disabled where the terminal supports it. Falls back to a visible prompt. */
async function promptHidden(question) {
  if (!process.stdin.isTTY) {
    // Non-interactive stdin: read one line (will be visible in the pipe — warn).
    console.error("Warning: stdin is not a TTY, so the token prompt will not be hidden. Run this in a real terminal.")
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    const answer = await rl.question(question)
    rl.close()
    return answer.trim()
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    let value = ""
    const cleanup = () => {
      stdin.off("data", onData)
      try { stdin.setRawMode(wasRaw ?? false) } catch {}
      process.stderr.write("\n")
    }
    const onData = (buf) => {
      const s = buf.toString()
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          cleanup()
          resolvePromise(value.trim())
          return
        }
        if (ch === "\x03") {
          cleanup()
          rejectPromise(new Error("Setup cancelled."))
          return
        }
        if (ch === "\x7f" || ch === "\b") value = value.slice(0, -1)
        else if (ch >= " ") value += ch
      }
    }
    process.stderr.write(question)
    try { stdin.setRawMode(true) } catch {}
    stdin.resume()
    stdin.on("data", onData)
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { tokenFile, configFile, queueFile } = defaultPaths(args)

  if (args.check) {
    const token =
      process.env.SIMPLE_COMMUNICATE_DISCORD_TOKEN?.trim() ||
      process.env.DISCORD_BOT_TOKEN?.trim() ||
      readTokenFile(tokenFile)
    if (!token) {
      console.error(`No token found (checked env and ${tokenFile}).\nRun interactive setup:  npm run setup`)
      process.exit(1)
    }
    const me = await validateToken(token)
    console.log(`Bot: ${me.username} (id ${me.id}) — token OK (source: ${process.env.SIMPLE_COMMUNICATE_DISCORD_TOKEN || process.env.DISCORD_BOT_TOKEN ? "env" : "file"})`)
    const cfg = readConfig(configFile)
    const channelId = args.channel || cfg.defaultChannelId
    console.log(`Config file: ${configFile}`)
    if (channelId) {
      const channels = await listTextChannels(token)
      const found = channels.find((c) => c.id === channelId)
      console.log(`Default channel: ${channelId}${found ? ` (#${found.name} in ${found.guildName})` : " (not found in the bot's guilds — check the ID / bot membership)"}`)
    } else if (cfg.defaultChannelName) {
      console.log(`Default channel name: ${cfg.defaultChannelName} (no ID set)`)
    } else {
      console.log("Default channel: not set — messages will require channel_id until you re-run setup and pick one.")
    }
    if (cfg.pingUserId) console.log(`Ping user: ${cfg.pingUserId}`)
    if (Array.isArray(cfg.allowUserIds) && cfg.allowUserIds.length) console.log(`Allow-listed answerers: ${cfg.allowUserIds.join(", ")}`)
    console.log(`Feedback queue file: ${queueFile}`)
    try {
      if (existsSync(queueFile)) {
        const items = JSON.parse(readFileSync(queueFile, "utf8"))?.items
        if (Array.isArray(items)) {
          const pending = items.filter((i) => ["queued", "in_progress", "answered"].includes(i?.status)).length
          console.log(`Queued feedback/questions: ${pending} pending (${items.length} total stored)`)
        }
      } else {
        console.log("Queued feedback/questions: none yet (created on the first /ask or /feedback).")
      }
    } catch {
      console.log("Queued feedback/questions: queue file exists but could not be parsed — the plugin will report a load error in discord_status.")
    }
    return
  }

  console.log("Simple Communicate setup")
  console.log("Your token is typed hidden and stored OUTSIDE the workspace. The AI will never see it.\n")

  let token = process.env.SIMPLE_COMMUNICATE_DISCORD_TOKEN?.trim() || process.env.DISCORD_BOT_TOKEN?.trim()
  let me = null
  if (token) {
    try {
      me = await validateToken(token)
      console.log(`Using token from environment — OK as @${me.username}. (It will NOT be written to disk.)`)
    } catch (err) {
      console.error(`Env token invalid: ${err.message}\nFalling back to asking for a token to store in ${tokenFile}.`)
      token = undefined
    }
  }
  for (let attempt = 1; !token && attempt <= 3; attempt++) {
    const entered = await promptHidden("Paste your Discord bot token (hidden, Enter to confirm): ")
    if (!entered) continue
    try {
      me = await validateToken(entered)
      token = entered
      console.log(`Token OK — bot is @${me.username}.`)
      break
    } catch (err) {
      console.error(err.message)
    }
  }
  if (!token) {
    console.error("No valid token provided. Aborting — nothing was written.")
    process.exit(1)
  }

  // Default channel: pick from the bot's guilds, paste an ID, or skip.
  const channels = await listTextChannels(token).catch(() => [])
  let defaultChannelId = args.channel?.trim() || undefined
  if (!defaultChannelId) {
    if (channels.length > 0) {
      console.log("\nText channels the bot can see:")
      channels.forEach((c, i) => console.log(`  ${i + 1}. #${c.name}  (in ${c.guildName})  id=${c.id}`))
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const choice = (await rl.question("\nPick a number for the DEFAULT channel, paste a channel ID, or press Enter to skip: ")).trim()
      rl.close()
      if (choice) {
        const idx = Number(choice)
        if (Number.isInteger(idx) && idx >= 1 && idx <= channels.length) defaultChannelId = channels[idx - 1].id
        else if (/^\d{15,25}$/.test(choice)) defaultChannelId = choice
        else {
          const byName = channels.find((c) => c.name.toLowerCase() === choice.replace(/^#/, "").toLowerCase())
          if (byName) defaultChannelId = byName.id
          else console.log("Didn't recognize that — leaving the default channel unset (you can pass channel_id per message).")
        }
      }
    } else {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const choice = (await rl.question("\nNo guild channels found (is the bot invited to a server?). Paste a default channel ID, or press Enter to skip: ")).trim()
      rl.close()
      if (/^\d{15,25}$/.test(choice)) defaultChannelId = choice
    }
  }

  // Ping / allow user (your own Discord ID → only you can answer the AI).
  const existing = readConfig(configFile)
  let pingUserId = args.ping?.trim() || existing.pingUserId
  let allowUserIds = args.allow ? args.allow.split(",").map((s) => s.trim()).filter(Boolean) : existing.allowUserIds
  if (!args.ping && !args.allow) {
    console.log("\nOptional: your Discord user ID (Discord app → Settings → Advanced → Developer Mode ON, then right-click yourself → Copy User ID).")
    console.log("If set, urgent updates ping you and only you can answer the AI's questions.")
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const answer = (await rl.question("Your user ID (press Enter to skip): ")).trim()
    rl.close()
    if (/^\d{15,25}$/.test(answer)) {
      pingUserId = answer
      allowUserIds = [answer]
    }
  }

  const config = {}
  if (defaultChannelId) config.defaultChannelId = defaultChannelId
  if (pingUserId) config.pingUserId = pingUserId
  if (Array.isArray(allowUserIds) && allowUserIds.length) config.allowUserIds = allowUserIds

  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 })
  const tokenFromEnv = Boolean(process.env.SIMPLE_COMMUNICATE_DISCORD_TOKEN || process.env.DISCORD_BOT_TOKEN)
  if (!tokenFromEnv) {
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })
    try { chmodSync(tokenFile, 0o600) } catch {}
    console.log(`\nToken saved to ${tokenFile} (mode 0600).`)
  }
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(configFile, 0o600) } catch {}
  console.log(`Config saved to ${configFile}.`)
  if (defaultChannelId) {
    const found = channels.find((c) => c.id === defaultChannelId)
    console.log(`Default channel: ${defaultChannelId}${found ? ` (#${found.name})` : ""} — the AI's messages go here unless a tool call passes channel_id.`)
  }
  console.log("\nDone. Start/reload OpenCode and ask the AI to use discord_status to verify.")
  console.log("In Discord, people can then run /ask and /feedback — submissions queue for the AI (see README, “Feedback & questions from Discord”).")
  console.log("Tip: run `npm run setup -- --check` anytime to verify without printing the token.")
}

main().catch((err) => {
  console.error(`Setup failed: ${err.message}`)
  process.exit(1)
})
