/**
 * access.json types, readers, and the proxy-side gate.
 *
 * Both `daemon.ts` and `server.ts` (proxy) import from here. The daemon reads
 * its own global access.json for DM pairing + DM allowlist; proxies read
 * their per-session access.json for inbound filtering.
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { join } from 'path'
import type { SerializedMessage } from './multiplex'

// discord.js ChannelType.DM = 1. We mirror the value here so the proxy
// doesn't have to import discord.js (which it doesn't ship).
export const CHANNEL_TYPE_DM = 1

export type PendingEntry = {
  senderId: string
  chatId: string
  createdAt: number
  expiresAt: number
  replies?: number
}

export type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

export type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  /** Keyed on channel ID (snowflake), not guild ID. One entry per guild channel. */
  groups: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  mentionPatterns?: string[]
  ackReaction?: string
  replyToMode?: 'off' | 'first' | 'all'
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
}

export function defaultAccess(): Access {
  return { dmPolicy: 'pairing', allowFrom: [], groups: {}, pending: {} }
}

export function readAccessFile(accessPath: string): Access {
  try {
    const raw = readFileSync(accessPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<Access>
    return {
      dmPolicy: parsed.dmPolicy ?? 'pairing',
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      pending: parsed.pending ?? {},
      mentionPatterns: parsed.mentionPatterns,
      ackReaction: parsed.ackReaction,
      replyToMode: parsed.replyToMode,
      textChunkLimit: parsed.textChunkLimit,
      chunkMode: parsed.chunkMode,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultAccess()
    try { renameSync(accessPath, `${accessPath}.corrupt-${Date.now()}`) } catch {}
    process.stderr.write(`discord: access.json is corrupt, moved aside. Starting fresh.\n`)
    return defaultAccess()
  }
}

export function saveAccessFile(accessPath: string, stateDir: string, a: Access): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const tmp = accessPath + '.tmp'
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, accessPath)
}

export function pruneExpired(a: Access): boolean {
  const now = Date.now()
  let changed = false
  for (const [code, p] of Object.entries(a.pending)) {
    if (p.expiresAt < now) {
      delete a.pending[code]
      changed = true
    }
  }
  return changed
}

/**
 * Proxy-side gate against a serialized inbound message. No discord.js
 * dependency.
 *
 * DMs reach the proxy after the daemon's gate already verified the sender
 * was paired (in the daemon's global allowFrom). The proxy then applies its
 * own per-session allowFrom — useful when you want only one of many proxies
 * to see DMs from a given user.
 *
 * Set the proxy's `access.json` `allowFrom: []` to block all DMs from
 * reaching this proxy's Claude.
 */
export function gateData(m: SerializedMessage, access: Access): 'deliver' | 'drop' {
  if (access.dmPolicy === 'disabled') return 'drop'

  if (m.channel_type === CHANNEL_TYPE_DM) {
    if (access.allowFrom.includes(m.author_id)) return 'deliver'
    return 'drop'
  }

  const channelId = m.is_thread ? (m.parent_id ?? m.chat_id) : m.chat_id
  const policy = access.groups[channelId]
  if (!policy) return 'drop'

  const groupAllowFrom = policy.allowFrom ?? []
  if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(m.author_id)) return 'drop'

  const requireMention = policy.requireMention ?? true
  if (requireMention) {
    if (m.mentioned_bot) return 'deliver'
    for (const pat of access.mentionPatterns ?? []) {
      try {
        if (new RegExp(pat, 'i').test(m.content)) return 'deliver'
      } catch {}
    }
    return 'drop'
  }
  return 'deliver'
}

/** STATE_DIR resolution helper. Uses DISCORD_STATE_DIR env var or default. */
export function resolveStateDir(defaultDir: string): {
  stateDir: string
  accessFile: string
  approvedDir: string
  envFile: string
  inboxDir: string
} {
  const stateDir = process.env.DISCORD_STATE_DIR ?? defaultDir
  return {
    stateDir,
    accessFile: join(stateDir, 'access.json'),
    approvedDir: join(stateDir, 'approved'),
    envFile: join(stateDir, '.env'),
    inboxDir: join(stateDir, 'inbox'),
  }
}
