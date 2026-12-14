import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * Secret handling for Simple Communicate.
 *
 * The bot token is read ONLY from an environment variable in the plugin
 * process or from a file outside the workspace (default
 * ~/.config/simple-communicate/token.txt, mode 0600, written by the
 * interactive `npm run setup` script that the human runs in their own
 * terminal). It is never accepted as a tool argument, never read from
 * `opencode.json(c)` plugin options (which an AI agent could read), and
 * never included in tool results, logs, or error messages. Everything in
 * this module that leaves the plugin is token-free by construction.
 */

export type SlashCommandScope = "guild" | "global" | "both"

export interface FileConfig {
  defaultChannelId?: string
  defaultChannelName?: string
  pingUserId?: string
  allowUserIds?: string[]
  queueFile?: string
  guildId?: string
  sessionChannelsFile?: string
  slashCommandScope?: SlashCommandScope
  slashCommandsEnabled?: boolean
  autoResolveFeedback?: boolean
}

export type PluginOptionsInput = Record<string, unknown>

export interface ResolvedConfig {
  /** The secret. Internal to the plugin process — never return this to a tool caller. */
  token: string | undefined
  tokenSource: "env" | "file" | undefined
  tokenFile: string
  configFile: string
  fileConfig: FileConfig
  defaultChannelId: string | undefined
  defaultChannelName: string | undefined
  pingUserId: string | undefined
  allowUserIds: string[]
  /** Where queued Discord feedback/questions are persisted (same config dir as the token; 0600). */
  queueFile: string
  /** Guild session channels are created in. Unset: the default channel's guild, else the bot's only guild. */
  guildId: string | undefined
  /** Where session→channel mappings persist (default sessions.json next to queue.json). */
  sessionChannelsFile: string
  /** guild = register per-guild (instant, default); global = once everywhere (~1h to propagate); both = register both ways. */
  slashCommandScope: SlashCommandScope
  /** Register/handle the /ask + /feedback slash commands at all (default true). */
  slashCommandsEnabled: boolean
  /** Auto-resolve items once an answer is delivered (no /feedback-done needed). Default true. */
  autoResolveFeedback: boolean
  hasToken: boolean
}

export function normalizeSlashScope(value: unknown): SlashCommandScope | undefined {
  const v = String(value ?? "").trim().toLowerCase()
  return v === "guild" || v === "global" || v === "both" ? v : undefined
}

/** Interpret a boolean-ish plugin option / env value; undefined when neither recognized spelling. */
export function asBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const v = value.trim().toLowerCase()
    if (["1", "true", "yes", "on"].includes(v)) return true
    if (["0", "false", "no", "off"].includes(v)) return false
  }
  return undefined
}

export const SETUP_HINT =
  "No Discord bot token found. A human must run `npm run setup` in a terminal " +
  "(the token is typed there, hidden, and stored outside the workspace at " +
  "~/.config/simple-communicate/token.txt) — or set SIMPLE_COMMUNICATE_DISCORD_TOKEN / " +
  "DISCORD_BOT_TOKEN in the environment OpenCode is launched from. Never paste the token into chat or opencode.json."

function expandHome(path: string, home: string): string {
  if (path === "~") return home
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2))
  if (path.startsWith("$HOME/")) return join(home, path.slice("$HOME/".length))
  return path
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function asStringList(value: unknown): string[] {
  if (typeof value === "string") return value.split(",").map((s) => s.trim()).filter(Boolean)
  if (Array.isArray(value)) {
    return value.flatMap((v) => (typeof v === "string" && v.trim() ? [v.trim()] : []))
  }
  return []
}

function readFileTrimmed(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined
    const text = readFileSync(path, "utf8").trim()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

function readFileConfig(path: string): FileConfig {
  try {
    if (!existsSync(path)) return {}
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    return {
      defaultChannelId: asString(obj.defaultChannelId),
      defaultChannelName: asString(obj.defaultChannelName),
      pingUserId: asString(obj.pingUserId),
      allowUserIds: asStringList(obj.allowUserIds),
      queueFile: asString(obj.queueFile),
      guildId: asString(obj.guildId),
      sessionChannelsFile: asString(obj.sessionChannelsFile),
      slashCommandScope: normalizeSlashScope(obj.slashCommandScope),
      slashCommandsEnabled: asBool(obj.slashCommandsEnabled),
    }
  } catch {
    return {}
  }
}

export interface ResolveConfigDeps {
  env?: Record<string, string | undefined>
  home?: string
  /** Reads a file and returns its trimmed contents, or undefined. Injectable for tests. */
  readTextFile?: (path: string) => string | undefined
  fileExists?: (path: string) => boolean
}

/**
 * Resolve token + non-secret settings.
 *
 * Precedence (highest first):
 * - token: env SIMPLE_COMMUNICATE_DISCORD_TOKEN, env DISCORD_BOT_TOKEN, token file
 * - token file: env SIMPLE_COMMUNICATE_TOKEN_FILE, options.tokenFile, default path
 * - config file: env SIMPLE_COMMUNICATE_CONFIG_FILE, options.configFile, default path
 * - default channel / ping user / allow list / queue file / slash scope: plugin options, env, config file
 *
 * Note there is deliberately NO `options.token`: plugin options live in
 * opencode.json(c), which the AI can legitimately read, so a token must
 * never be accepted from there.
 */
export function resolveConfig(options: PluginOptionsInput = {}, deps: ResolveConfigDeps = {}): ResolvedConfig {
  const env = deps.env ?? process.env
  const home = deps.home ?? homedir()
  const readText = deps.readTextFile ?? readFileTrimmed
  const exists = deps.fileExists ?? existsSync

  const configHome = env.XDG_CONFIG_HOME?.trim()
    ? join(env.XDG_CONFIG_HOME.trim(), "simple-communicate")
    : join(home, ".config", "simple-communicate")

  const tokenFile = expandHome(
    env.SIMPLE_COMMUNICATE_TOKEN_FILE?.trim() ||
      asString(options.tokenFile) ||
      join(configHome, "token.txt"),
    home,
  )
  const configFile = expandHome(
    env.SIMPLE_COMMUNICATE_CONFIG_FILE?.trim() ||
      asString(options.configFile) ||
      join(configHome, "config.json"),
    home,
  )

  const fileConfig = readFileConfigWith(configFile, readText, exists)

  const envToken =
    asString(env.SIMPLE_COMMUNICATE_DISCORD_TOKEN) || asString(env.DISCORD_BOT_TOKEN)
  const fileTokenRaw = envToken ? undefined : readText(tokenFile)?.trim()
  const fileToken = fileTokenRaw ? fileTokenRaw : undefined
  const token = envToken ?? fileToken

  const defaultChannelId =
    asString(options.defaultChannelId) ||
    asString(env.SIMPLE_COMMUNICATE_CHANNEL_ID) ||
    fileConfig.defaultChannelId
  const defaultChannelName =
    asString(options.defaultChannelName) ||
    asString(env.SIMPLE_COMMUNICATE_CHANNEL_NAME) ||
    fileConfig.defaultChannelName
  const pingUserId =
    asString(options.pingUserId) ||
    asString(env.SIMPLE_COMMUNICATE_PING_USER_ID) ||
    fileConfig.pingUserId

  const allowUserIds = [
    ...new Set([
      ...asStringList(options.allowUserIds),
      ...asStringList(options.allowUserId),
      ...asStringList(env.SIMPLE_COMMUNICATE_ALLOW_USER_IDS),
      ...(fileConfig.allowUserIds ?? []),
    ]),
  ]

  const queueFile = expandHome(
    env.SIMPLE_COMMUNICATE_QUEUE_FILE?.trim() || asString(options.queueFile) || fileConfig.queueFile || join(configHome, "queue.json"),
    home,
  )
  const guildId = asString(options.guildId) || asString(env.SIMPLE_COMMUNICATE_GUILD_ID) || fileConfig.guildId
  const sessionChannelsFile = expandHome(
    env.SIMPLE_COMMUNICATE_SESSION_CHANNELS_FILE?.trim() ||
      asString(options.sessionChannelsFile) ||
      fileConfig.sessionChannelsFile ||
      join(configHome, "sessions.json"),
    home,
  )
  const slashCommandScope =
    normalizeSlashScope(options.slashCommandScope) ||
    normalizeSlashScope(env.SIMPLE_COMMUNICATE_SLASH_SCOPE) ||
    fileConfig.slashCommandScope ||
    "guild"
  const slashCommandsEnabled =
    asBool(options.slashCommandsEnabled) ??
    asBool(env.SIMPLE_COMMUNICATE_SLASH_COMMANDS) ??
    fileConfig.slashCommandsEnabled ??
    true
  const autoResolveFeedback =
    asBool(options.autoResolveFeedback) ??
    asBool(env.SIMPLE_COMMUNICATE_AUTO_RESOLVE) ??
    fileConfig.autoResolveFeedback ??
    true

  return {
    token,
    tokenSource: envToken ? "env" : fileToken ? "file" : undefined,
    tokenFile,
    configFile,
    fileConfig,
    defaultChannelId,
    defaultChannelName,
    pingUserId,
    allowUserIds,
    queueFile,
    guildId,
    sessionChannelsFile,
    slashCommandScope,
    slashCommandsEnabled,
    autoResolveFeedback,
    hasToken: Boolean(token),
  }
}

function readFileConfigWith(
  path: string,
  readText: (path: string) => string | undefined,
  exists: (path: string) => boolean,
): FileConfig {
  // Prefer the synchronous fs reader for the real config.json so JSON shape
  // validation lives in one place; fall back to the injected reader in tests.
  try {
    if (exists(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        return {
          defaultChannelId: asString(obj.defaultChannelId),
          defaultChannelName: asString(obj.defaultChannelName),
          pingUserId: asString(obj.pingUserId),
          allowUserIds: asStringList(obj.allowUserIds),
          queueFile: asString(obj.queueFile),
          guildId: asString(obj.guildId),
          sessionChannelsFile: asString(obj.sessionChannelsFile),
          slashCommandScope: normalizeSlashScope(obj.slashCommandScope),
          slashCommandsEnabled: asBool(obj.slashCommandsEnabled),
          autoResolveFeedback: asBool(obj.autoResolveFeedback),
        }
      }
      return {}
    }
  } catch {
    return {}
  }
  void readText
  return {}
}

/** Remove the token (and anything that looks like a Discord bot token) from a string. */
export function redactSecrets(text: string, token?: string): string {
  let out = text
  if (token && token.length >= 8) out = out.split(token).join("[redacted]")
  // Discord bot tokens: three dot-separated base64-ish segments.
  out = out.replace(/\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}\b/g, "[redacted]")
  out = out.replace(/\bBot\s+[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{10,}\b/gi, "Bot [redacted]")
  return out
}

export function sanitizeError(error: unknown, token?: string): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactSecrets(raw, token)
}

/** Whether a message/click author may answer the AI. Empty allow-list = any human. */
export function authorAllowed(authorId: string, isBot: boolean, allowUserIds: string[]): boolean {
  if (isBot) return false
  if (allowUserIds.length === 0) return true
  return allowUserIds.includes(authorId)
}
