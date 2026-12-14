import { createFileFeedbackStore } from "./feedback.ts"
import type { FeedbackStore } from "./feedback.ts"

/**
 * Registry mapping OpenCode sessions to their Discord channels.
 *
 * One text channel per (root) session, created at the start of the session
 * (first Discord tool call — see service.ensureSessionChannel), never by a
 * slash command. The mapping persists next to the feedback queue so a
 * restarted plugin reuses the same channel instead of creating a new one,
 * and incoming-message relay can route a channel back to its session.
 */

export interface SessionChannelInfo {
  sessionID: string
  channelId: string
  guildId: string
  name: string
  createdAt: number
}

interface StoredSessions {
  version: 1
  sessions: SessionChannelInfo[]
}

export interface SessionChannelRegistryOptions {
  now?: () => number
  onPersistError?: (error: Error) => void
}

/** File-backed registry in the config dir (same 0600/atime posture as the queue). */
export function createFileSessionChannelRegistry(path: string): SessionChannelRegistry {
  return new SessionChannelRegistry(createFileFeedbackStore(path))
}

export class SessionChannelRegistry {
  /** Set when the stored file existed but could not be understood (registry starts empty). */
  readonly loadError: string | undefined
  private readonly store: FeedbackStore
  private readonly now: () => number
  private readonly onPersistError?: (error: Error) => void
  private bySession = new Map<string, SessionChannelInfo>()

  constructor(store: FeedbackStore, opts: SessionChannelRegistryOptions = {}) {
    this.store = store
    this.now = opts.now ?? Date.now
    this.onPersistError = opts.onPersistError
    const raw = store.read()
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw) as StoredSessions
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sessions)) {
          throw new Error("stored sessions have no sessions array")
        }
        for (const s of parsed.sessions) {
          if (s && typeof s === "object" && typeof s.sessionID === "string" && typeof s.channelId === "string") {
            this.bySession.set(s.sessionID, s)
          }
        }
      } catch (error) {
        this.bySession.clear()
        this.loadError = `Stored session channels could not be read (${error instanceof Error ? error.message : String(error)}); starting with an empty registry.`
      }
    }
  }

  get(sessionID: string): SessionChannelInfo | undefined {
    const info = this.bySession.get(sessionID)
    return info ? { ...info } : undefined
  }

  findByChannelId(channelId: string): SessionChannelInfo | undefined {
    for (const info of this.bySession.values()) {
      if (info.channelId === channelId) return { ...info }
    }
    return undefined
  }

  list(): SessionChannelInfo[] {
    return [...this.bySession.values()]
      .map((i) => ({ ...i }))
      .sort((a, b) => a.createdAt - b.createdAt || a.sessionID.localeCompare(b.sessionID))
  }

  set(info: Omit<SessionChannelInfo, "createdAt"> & { createdAt?: number }): SessionChannelInfo {
    const record: SessionChannelInfo = { ...info, createdAt: info.createdAt ?? this.now() }
    this.bySession.set(record.sessionID, record)
    this.persist()
    return { ...record }
  }

  remove(sessionID: string): boolean {
    const existed = this.bySession.delete(sessionID)
    if (existed) this.persist()
    return existed
  }

  private persist(): void {
    try {
      const payload: StoredSessions = { version: 1, sessions: [...this.bySession.values()] }
      this.store.write(JSON.stringify(payload, null, 2))
    } catch (error) {
      this.onPersistError?.(error instanceof Error ? error : new Error(String(error)))
    }
  }
}
