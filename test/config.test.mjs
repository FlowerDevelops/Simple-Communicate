import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { authorAllowed, redactSecrets, resolveConfig } from "../src/config.ts"

function fakeDeps({ files = {}, home = "/home/test" } = {}) {
  return {
    env: {},
    home,
    readTextFile: (p) => files[p],
    fileExists: (p) => p in files,
  }
}

test("token comes from the file outside the workspace, never from options", () => {
  const tokenFile = "/home/test/.config/simple-communicate/token.txt"
  const cfg = resolveConfig(
    { token: "should-be-ignored", defaultChannelId: "123" },
    fakeDeps({ files: { [tokenFile]: "file-token-value\n" } }),
  )
  assert.equal(cfg.token, "file-token-value")
  assert.equal(cfg.tokenSource, "file")
  assert.equal(cfg.hasToken, true)
  assert.equal(cfg.defaultChannelId, "123")
})

test("env token takes precedence over the file", () => {
  const tokenFile = "/home/test/.config/simple-communicate/token.txt"
  const deps = fakeDeps({ files: { [tokenFile]: "file-token" } })
  deps.env = { SIMPLE_COMMUNICATE_DISCORD_TOKEN: "env-token" }
  const cfg = resolveConfig({}, deps)
  assert.equal(cfg.token, "env-token")
  assert.equal(cfg.tokenSource, "env")
})

test("DISCORD_BOT_TOKEN env fallback works", () => {
  const deps = fakeDeps()
  deps.env = { DISCORD_BOT_TOKEN: "fallback-token" }
  assert.equal(resolveConfig({}, deps).token, "fallback-token")
})

test("no token anywhere -> hasToken false, paths still resolved", () => {
  const cfg = resolveConfig({}, fakeDeps())
  assert.equal(cfg.hasToken, false)
  assert.match(cfg.tokenFile, /simple-communicate\/token\.txt$/)
  assert.match(cfg.configFile, /simple-communicate\/config\.json$/)
})

test("custom tokenFile option + ~ expansion", () => {
  const cfg = resolveConfig({ tokenFile: "~/secrets/bot.txt" }, fakeDeps({ files: { "/home/test/secrets/bot.txt": "tok123456" } }))
  assert.equal(cfg.tokenFile, "/home/test/secrets/bot.txt")
  assert.equal(cfg.token, "tok123456")
})

test("default channel/ping/allow list from options + env", () => {
  const deps = fakeDeps()
  deps.env = { SIMPLE_COMMUNICATE_ALLOW_USER_IDS: "111, 222" }
  const cfg = resolveConfig({ defaultChannelName: "#alerts", pingUserId: "999" }, deps)
  assert.equal(cfg.defaultChannelName, "#alerts")
  assert.equal(cfg.pingUserId, "999")
  assert.deepEqual(cfg.allowUserIds, ["111", "222"])
})

test("config.json in the config dir supplies defaults (real fs)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-test-"))
  const configFile = join(dir, "config.json")
  writeFileSync(configFile, JSON.stringify({ defaultChannelId: "4242", pingUserId: "77", allowUserIds: ["77"] }))
  const cfg = resolveConfig(
    { configFile },
    { env: {}, home: "/home/test", readTextFile: () => undefined, fileExists: () => false },
  )
  // fileExists override above would hide the file; use the real resolver instead:
  void cfg
  const real = resolveConfig({ configFile }, { env: {}, home: "/home/test" })
  assert.equal(real.defaultChannelId, "4242")
  assert.equal(real.pingUserId, "77")
  assert.deepEqual(real.allowUserIds, ["77"])
})

test("redactSecrets removes the configured token and token-shaped strings", () => {
  const token = "MTIz456789012345678.xxxxxx.AbCdEfGhIjKlMnOpQrStUvWx"
  const out = redactSecrets(`failed with Bot ${token} oops`, token)
  assert.ok(!out.includes(token))
  assert.match(out, /\[redacted\]/)
  const generic = redactSecrets("leak MTEyMzQ1Njc4OTAxMjM0NTY3ODkw.Gabcde.AbCdEfGhIjKlMnOpQrStUvWx end")
  assert.ok(!generic.includes("AbCdEfGhIjKlMnOpQrStUvWx"))
  // Ordinary prose mentioning a bot token must survive untouched.
  assert.equal(redactSecrets("No Discord bot token found. Run setup."), "No Discord bot token found. Run setup.")
})

test("queue file defaults next to token.txt; option/env override it, ~ expands", () => {
  const cfg = resolveConfig({}, fakeDeps())
  assert.match(cfg.queueFile, /simple-communicate\/queue\.json$/)
  const custom = resolveConfig({ queueFile: "~/queues/feedback.json" }, fakeDeps())
  assert.equal(custom.queueFile, "/home/test/queues/feedback.json")
  const deps = fakeDeps()
  deps.env = { SIMPLE_COMMUNICATE_QUEUE_FILE: "/tmp/env-queue.json" }
  assert.equal(resolveConfig({ queueFile: "/tmp/opt.json" }, deps).queueFile, "/tmp/env-queue.json")
})

test("slash command scope + enable flag: defaults, validation, and precedence", () => {
  const dflt = resolveConfig({}, fakeDeps())
  assert.equal(dflt.slashCommandScope, "guild")
  assert.equal(dflt.slashCommandsEnabled, true)
  assert.equal(resolveConfig({ slashCommandScope: "both" }, fakeDeps()).slashCommandScope, "both")
  assert.equal(resolveConfig({ slashCommandScope: "nonsense" }, fakeDeps()).slashCommandScope, "guild")
  const deps = fakeDeps()
  deps.env = { SIMPLE_COMMUNICATE_SLASH_SCOPE: "global", SIMPLE_COMMUNICATE_SLASH_COMMANDS: "false" }
  const fromEnv = resolveConfig({}, deps)
  assert.equal(fromEnv.slashCommandScope, "global")
  assert.equal(fromEnv.slashCommandsEnabled, false)
  // A boolean option false must win over a true-looking env (no ||-style swallowing).
  assert.equal(resolveConfig({ slashCommandsEnabled: false }, deps).slashCommandsEnabled, false)
})

test("guildId + session channels file resolve from options/env/file config", () => {
  assert.equal(resolveConfig({}, fakeDeps()).guildId, undefined)
  assert.match(resolveConfig({}, fakeDeps()).sessionChannelsFile, /simple-communicate\/sessions\.json$/)
  const deps = fakeDeps()
  deps.env = { SIMPLE_COMMUNICATE_GUILD_ID: "env-guild", SIMPLE_COMMUNICATE_SESSION_CHANNELS_FILE: "/tmp/env-sessions.json" }
  const fromEnv = resolveConfig({}, deps)
  assert.equal(fromEnv.guildId, "env-guild")
  assert.equal(fromEnv.sessionChannelsFile, "/tmp/env-sessions.json")
  assert.equal(resolveConfig({ guildId: "opt-guild" }, deps).guildId, "opt-guild")
})

test("authorAllowed: bots never answer; allow-list restricts humans", () => {
  assert.equal(authorAllowed("1", true, []), false)
  assert.equal(authorAllowed("1", false, []), true)
  assert.equal(authorAllowed("1", false, ["2"]), false)
  assert.equal(authorAllowed("2", false, ["2"]), true)
})
