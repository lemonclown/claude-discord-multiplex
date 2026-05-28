#!/usr/bin/env bun
/**
 * Discord channel for Claude Code — multiplex fork.
 *
 * Owner/proxy split: the first process to claim the local Unix socket holds
 * the discord.js gateway connection. Subsequent processes attach as proxies,
 * tunnel their inbound gate + outbound tool calls through the owner, and
 * never open their own gateway. One bot token, N isolated Claude sessions.
 *
 * Each session (including the owner) keeps its own DISCORD_STATE_DIR with
 * its own access.json, so policy stays per-session even though the bot
 * identity is shared.
 *
 * Strict failure mode: if the owner dies, proxies exit. No auto-failover.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  type Message,
  type Attachment,
  type Interaction,
} from 'discord.js'
import { randomBytes } from 'crypto'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync, renameSync, realpathSync, chmodSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { join, sep } from 'path'
import type { Socket, Server as NetServer } from 'net'

import {
  detectMode,
  sendMsg,
  readMsgs,
  OWNER_SOCK_PATH,
  type IPCInbound,
  type IPCToolResult,
  type SerializedMessage,
} from './multiplex'

const STATE_DIR = process.env.DISCORD_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'discord')
const ACCESS_FILE = join(STATE_DIR, 'access.json')
const APPROVED_DIR = join(STATE_DIR, 'approved')
const ENV_FILE = join(STATE_DIR, '.env')
const INBOX_DIR = join(STATE_DIR, 'inbox')

// Mode detection runs before anything else so we know whether to load the bot
// token, open the gateway, etc. The socket path is global (~/.claude/channels/
// discord/owner.sock) — shared across all sessions regardless of STATE_DIR.
const modeResult = await detectMode()
const MODE: 'owner' | 'proxy' = modeResult.mode
const OWNER = MODE === 'owner'
const PROXY = MODE === 'proxy'
process.stderr.write(`discord channel: mode=${MODE} (socket=${OWNER_SOCK_PATH})\n`)

let TOKEN: string | undefined

if (OWNER) {
  // Load STATE_DIR/.env into process.env. Real env wins. Owner-only because
  // proxies never need the token — they relay through this process.
  try {
    chmodSync(ENV_FILE, 0o600)
    for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
    }
  } catch {}
  TOKEN = process.env.DISCORD_BOT_TOKEN
  if (!TOKEN) {
    process.stderr.write(
      `discord channel: DISCORD_BOT_TOKEN required\n` +
      `  set in ${ENV_FILE}\n` +
      `  format: DISCORD_BOT_TOKEN=MTIz...\n`,
    )
    process.exit(1)
  }
}

const STATIC = process.env.DISCORD_ACCESS_MODE === 'static'

// Diagnostic file log. Bun's stderr ends up in a socket the parent claude
// process doesn't surface, so when debugging the proxy/IPC path it helps to
// have a tail-able file. Off by default. Enable with DISCORD_MUX_DEBUG=1,
// override the path with DISCORD_MUX_DEBUG_FILE=/path/to/log.
import { appendFileSync as _appendFileSync } from 'fs'
const DEBUG = process.env.DISCORD_MUX_DEBUG === '1' || process.env.DISCORD_MUX_DEBUG === 'true'
const LOG_FILE = process.env.DISCORD_MUX_DEBUG_FILE ?? '/tmp/discord-mux.log'
function dlog(line: string): void {
  if (!DEBUG) return
  try {
    _appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [pid=${process.pid} mode=${MODE}] ${line}\n`)
  } catch {}
}
dlog(`boot: STATE_DIR=${STATE_DIR}`)

process.on('unhandledRejection', err => {
  process.stderr.write(`discord channel: unhandled rejection: ${err}\n`)
  dlog(`unhandledRejection: ${err}`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`discord channel: uncaught exception: ${err}\n`)
  dlog(`uncaughtException: ${err}`)
})

const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

let client: Client | undefined
if (OWNER) {
  client = new Client({
    intents: [
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel],
  })
}

type PendingEntry = {
  senderId: string
  chatId: string
  createdAt: number
  expiresAt: number
  replies?: number
}

type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  groups: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  mentionPatterns?: string[]
  ackReaction?: string
  replyToMode?: 'off' | 'first' | 'all'
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
}

function defaultAccess(): Access {
  return { dmPolicy: 'pairing', allowFrom: [], groups: {}, pending: {} }
}

const MAX_CHUNK_LIMIT = 2000
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

function assertSendable(f: string): void {
  let real: string, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(STATE_DIR)
  } catch { return }
  const inbox = join(stateReal, 'inbox')
  if (real.startsWith(stateReal + sep) && !real.startsWith(inbox + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

function readAccessFile(): Access {
  try {
    const raw = readFileSync(ACCESS_FILE, 'utf8')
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
    try { renameSync(ACCESS_FILE, `${ACCESS_FILE}.corrupt-${Date.now()}`) } catch {}
    process.stderr.write(`discord: access.json is corrupt, moved aside. Starting fresh.\n`)
    return defaultAccess()
  }
}

const BOOT_ACCESS: Access | null = STATIC ? readAccessFile() : null
if (STATIC && BOOT_ACCESS && OWNER) {
  if (BOOT_ACCESS.dmPolicy === 'pairing') {
    process.stderr.write(
      'discord channel: static mode — dmPolicy "pairing" downgraded to "allowlist"\n',
    )
    BOOT_ACCESS.dmPolicy = 'allowlist'
  }
}

function loadAccess(): Access {
  return BOOT_ACCESS ?? readAccessFile()
}

function saveAccess(a: Access): void {
  if (STATIC) return
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = ACCESS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, ACCESS_FILE)
}

function pruneExpired(a: Access): boolean {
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

type GateResult =
  | { action: 'deliver'; access: Access }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

const recentSentIds = new Set<string>()
const RECENT_SENT_CAP = 200
function noteSent(id: string): void {
  recentSentIds.add(id)
  if (recentSentIds.size > RECENT_SENT_CAP) {
    const first = recentSentIds.values().next().value
    if (first !== undefined) recentSentIds.delete(first)
  }
}

const dmChannelUsers = new Map<string, string>()

// Owner-side gate: takes a live Message; pairing flow stays here. Proxies use
// gateData() against the serialized snapshot relayed over IPC.
async function gate(msg: Message): Promise<GateResult> {
  const access = loadAccess()
  const pruned = pruneExpired(access)
  if (pruned) saveAccess(access)

  if (access.dmPolicy === 'disabled') return { action: 'drop' }

  const senderId = msg.author.id
  const isDM = msg.channel.type === ChannelType.DM

  if (isDM) {
    if (access.allowFrom.includes(senderId)) return { action: 'deliver', access }
    if (access.dmPolicy === 'allowlist') return { action: 'drop' }

    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === senderId) {
        if ((p.replies ?? 1) >= 2) return { action: 'drop' }
        p.replies = (p.replies ?? 1) + 1
        saveAccess(access)
        return { action: 'pair', code, isResend: true }
      }
    }
    if (Object.keys(access.pending).length >= 3) return { action: 'drop' }

    const code = randomBytes(3).toString('hex')
    const now = Date.now()
    access.pending[code] = {
      senderId,
      chatId: msg.channelId,
      createdAt: now,
      expiresAt: now + 60 * 60 * 1000,
      replies: 1,
    }
    saveAccess(access)
    return { action: 'pair', code, isResend: false }
  }

  const channelId = msg.channel.isThread()
    ? msg.channel.parentId ?? msg.channelId
    : msg.channelId
  const policy = access.groups[channelId]
  if (!policy) return { action: 'drop' }
  const groupAllowFrom = policy.allowFrom ?? []
  const requireMention = policy.requireMention ?? true
  if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) {
    return { action: 'drop' }
  }
  if (requireMention && !(await isMentioned(msg, access.mentionPatterns))) {
    return { action: 'drop' }
  }
  return { action: 'deliver', access }
}

async function isMentioned(msg: Message, extraPatterns?: string[]): Promise<boolean> {
  if (client?.user && msg.mentions.has(client.user)) return true

  const refId = msg.reference?.messageId
  if (refId) {
    if (recentSentIds.has(refId)) return true
    try {
      const ref = await msg.fetchReference()
      if (ref.author.id === client?.user?.id) return true
    } catch {}
  }

  const text = msg.content
  for (const pat of extraPatterns ?? []) {
    try {
      if (new RegExp(pat, 'i').test(text)) return true
    } catch {}
  }
  return false
}

// Proxy-side gate: serialized inbound only, no discord.js dependency. DMs are
// owner-only (pairing requires single-source-of-truth on access.json), so the
// proxy always drops them.
function gateData(m: SerializedMessage, access: Access): 'deliver' | 'drop' {
  if (access.dmPolicy === 'disabled') return 'drop'
  if (m.channel_type === ChannelType.DM) return 'drop'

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

function checkApprovals(): void {
  let files: string[]
  try {
    files = readdirSync(APPROVED_DIR)
  } catch {
    return
  }
  if (files.length === 0) return

  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let dmChannelId: string
    try {
      dmChannelId = readFileSync(file, 'utf8').trim()
    } catch {
      rmSync(file, { force: true })
      continue
    }
    if (!dmChannelId) {
      rmSync(file, { force: true })
      continue
    }
    void (async () => {
      try {
        const ch = await client!.channels.fetch(dmChannelId)
        if (ch && 'send' in ch) {
          await ch.send("Paired! Say hi to Claude.")
        }
        rmSync(file, { force: true })
      } catch (err) {
        process.stderr.write(`discord channel: failed to send approval confirm: ${err}\n`)
        rmSync(file, { force: true })
      }
    })()
  }
}

if (OWNER && !STATIC) setInterval(checkApprovals, 5000).unref()

function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

async function fetchTextChannel(id: string) {
  const ch = await client!.channels.fetch(id)
  if (!ch || !ch.isTextBased()) {
    throw new Error(`channel ${id} not found or not text-based`)
  }
  return ch
}

async function fetchAllowedChannel(id: string, opts: { bypassAccess?: boolean } = {}) {
  const ch = await fetchTextChannel(id)
  if (opts.bypassAccess) return ch
  const access = loadAccess()
  if (ch.type === ChannelType.DM) {
    const userId = ch.recipientId ?? dmChannelUsers.get(id)
    if (userId && access.allowFrom.includes(userId)) return ch
  } else {
    const key = ch.isThread() ? ch.parentId ?? ch.id : ch.id
    if (key in access.groups) return ch
  }
  throw new Error(`channel ${id} is not allowlisted — add via /discord:access`)
}

async function downloadAttachmentFile(att: Attachment): Promise<string> {
  if (att.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`)
  }
  const res = await fetch(att.url)
  const buf = Buffer.from(await res.arrayBuffer())
  const name = att.name ?? `${att.id}`
  const rawExt = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : 'bin'
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const path = join(INBOX_DIR, `${Date.now()}-${att.id}.${ext}`)
  mkdirSync(INBOX_DIR, { recursive: true })
  writeFileSync(path, buf)
  return path
}

function safeAttName(att: Attachment): string {
  return (att.name ?? att.id).replace(/[\[\]\r\n;]/g, '_')
}

// Serialize a live Message for IPC relay. mentioned_bot encapsulates the
// owner-only "@-mention or reply-to-bot" check; proxies use that flag plus
// their own mentionPatterns to decide gating without needing a Client.
async function serializeMessage(msg: Message): Promise<SerializedMessage> {
  let mentionedBot = false
  if (client?.user) {
    if (msg.mentions.has(client.user)) {
      mentionedBot = true
    } else {
      const refId = msg.reference?.messageId
      if (refId) {
        if (recentSentIds.has(refId)) {
          mentionedBot = true
        } else {
          try {
            const ref = await msg.fetchReference()
            if (ref.author.id === client.user.id) mentionedBot = true
          } catch {}
        }
      }
    }
  }
  const isThread = msg.channel.isThread()
  const parentId = isThread ? (msg.channel.parentId ?? null) : null
  const atts: SerializedMessage['attachments'] = []
  for (const att of msg.attachments.values()) {
    atts.push({ name: safeAttName(att), content_type: att.contentType ?? null, size: att.size })
  }
  return {
    chat_id: msg.channelId,
    message_id: msg.id,
    author_id: msg.author.id,
    author_username: msg.author.username,
    channel_type: msg.channel.type,
    is_thread: isThread,
    parent_id: parentId,
    content: msg.content,
    attachments: atts,
    created_at: msg.createdAt.toISOString(),
    mentioned_bot: mentionedBot,
  }
}

const mcp = new Server(
  { name: 'discord', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      experimental: {
        'claude/channel': {},
        'claude/channel/permission': {},
      },
    },
    instructions: [
      'The sender reads Discord, not this session. Anything you want them to see must go through the reply tool — your transcript output never reaches their chat.',
      '',
      'Messages from Discord arrive as <channel source="discord" chat_id="..." message_id="..." user="..." ts="...">. If the tag has attachment_count, the attachments attribute lists name/type/size — call download_attachment(chat_id, message_id) to fetch them. Reply with the reply tool — pass chat_id back. Use reply_to (set to a message_id) only when replying to an earlier message; the latest message doesn\'t need a quote-reply, omit reply_to for normal responses.',
      '',
      'reply accepts file paths (files: ["/abs/path.png"]) for attachments. Use react to add emoji reactions, and edit_message for interim progress updates. Edits don\'t trigger push notifications — when a long task completes, send a new reply so the user\'s device pings.',
      '',
      "fetch_messages pulls real Discord history. Discord's search API isn't available to bots — if the user asks you to find an old message, fetch more history or ask them roughly when it was.",
    ].join('\n'),
  },
)

const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()

mcp.setNotificationHandler(
  z.object({
    method: z.literal('notifications/claude/channel/permission_request'),
    params: z.object({
      request_id: z.string(),
      tool_name: z.string(),
      description: z.string(),
      input_preview: z.string(),
    }),
  }),
  async ({ params }) => {
    if (PROXY) {
      // v1 limitation: proxies don't relay permission requests because routing
      // replies back by request_id would need an owner-side registry we punted.
      process.stderr.write(
        `discord channel: permission_request ignored in proxy mode (request_id=${params.request_id})\n`,
      )
      return
    }
    const { request_id, tool_name, description, input_preview } = params
    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    const access = loadAccess()
    const text = `🔐 Permission: ${tool_name}`
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:more:${request_id}`)
        .setLabel('See more')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`perm:allow:${request_id}`)
        .setLabel('Allow')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`perm:deny:${request_id}`)
        .setLabel('Deny')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
    )
    for (const userId of access.allowFrom) {
      void (async () => {
        try {
          const user = await client!.users.fetch(userId)
          await user.send({ content: text, components: [row] })
        } catch (e) {
          process.stderr.write(`permission_request send to ${userId} failed: ${e}\n`)
        }
      })()
    }
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description:
        'Reply on Discord. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or other files.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          text: { type: 'string' },
          reply_to: { type: 'string', description: 'Message ID to thread under.' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute file paths to attach (images, logs, etc). Max 10 files, 25MB each.',
          },
        },
        required: ['chat_id', 'text'],
      },
    },
    {
      name: 'react',
      description: 'Add an emoji reaction to a Discord message. Unicode emoji work directly; custom emoji need the <:name:id> form.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          message_id: { type: 'string' },
          emoji: { type: 'string' },
        },
        required: ['chat_id', 'message_id', 'emoji'],
      },
    },
    {
      name: 'edit_message',
      description: 'Edit a message the bot previously sent. Useful for interim progress updates.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          message_id: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['chat_id', 'message_id', 'text'],
      },
    },
    {
      name: 'download_attachment',
      description: 'Download attachments from a specific Discord message to the local inbox.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          message_id: { type: 'string' },
        },
        required: ['chat_id', 'message_id'],
      },
    },
    {
      name: 'fetch_messages',
      description:
        "Fetch recent messages from a Discord channel. Returns oldest-first with message IDs.",
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string' },
          limit: { type: 'number', description: 'Max messages (default 20, Discord caps at 100).' },
        },
        required: ['channel'],
      },
    },
  ],
}))

type ToolResponse = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

/**
 * Execute a tool call against the Discord client. Used both by the owner's own
 * MCP request handler and by the IPC tool_call handler that serves proxies.
 * bypassAccess skips the per-channel allowlist gate — applied to proxy-
 * originated calls on the v1 trust model (same-user, same machine).
 */
async function executeToolLocally(
  name: string,
  args: Record<string, unknown>,
  opts: { bypassAccess?: boolean } = {},
): Promise<ToolResponse> {
  switch (name) {
    case 'reply': {
      const chat_id = args.chat_id as string
      const text = args.text as string
      const reply_to = args.reply_to as string | undefined
      const files = (args.files as string[] | undefined) ?? []

      const ch = await fetchAllowedChannel(chat_id, opts)
      if (!('send' in ch)) throw new Error('channel is not sendable')

      for (const f of files) {
        assertSendable(f)
        const st = statSync(f)
        if (st.size > MAX_ATTACHMENT_BYTES) {
          throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
        }
      }
      if (files.length > 10) throw new Error('Discord allows max 10 attachments per message')

      const access = loadAccess()
      const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
      const mode = access.chunkMode ?? 'length'
      const replyMode = access.replyToMode ?? 'first'
      const chunks = chunk(text, limit, mode)
      const sentIds: string[] = []

      try {
        for (let i = 0; i < chunks.length; i++) {
          const shouldReplyTo =
            reply_to != null && replyMode !== 'off' && (replyMode === 'all' || i === 0)
          const sent = await (ch as any).send({
            content: chunks[i],
            ...(i === 0 && files.length > 0 ? { files } : {}),
            ...(shouldReplyTo
              ? { reply: { messageReference: reply_to, failIfNotExists: false } }
              : {}),
          })
          noteSent(sent.id)
          sentIds.push(sent.id)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${msg}`)
      }

      const result =
        sentIds.length === 1
          ? `sent (id: ${sentIds[0]})`
          : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`
      return { content: [{ type: 'text', text: result }] }
    }
    case 'fetch_messages': {
      const ch = await fetchAllowedChannel(args.channel as string, opts)
      const limit = Math.min((args.limit as number) ?? 20, 100)
      const msgs = await (ch as any).messages.fetch({ limit })
      const me = client!.user?.id
      const arr = [...msgs.values()].reverse() as Message[]
      const out =
        arr.length === 0
          ? '(no messages)'
          : arr
              .map((m: Message) => {
                const who = m.author.id === me ? 'me' : m.author.username
                const atts = m.attachments.size > 0 ? ` +${m.attachments.size}att` : ''
                const text = m.content.replace(/[\r\n]+/g, ' ⏎ ')
                return `[${m.createdAt.toISOString()}] ${who}: ${text}  (id: ${m.id}${atts})`
              })
              .join('\n')
      return { content: [{ type: 'text', text: out }] }
    }
    case 'react': {
      const ch = await fetchAllowedChannel(args.chat_id as string, opts)
      const msg = await (ch as any).messages.fetch(args.message_id as string)
      await msg.react(args.emoji as string)
      return { content: [{ type: 'text', text: 'reacted' }] }
    }
    case 'edit_message': {
      const ch = await fetchAllowedChannel(args.chat_id as string, opts)
      const msg = await (ch as any).messages.fetch(args.message_id as string)
      const edited = await msg.edit(args.text as string)
      return { content: [{ type: 'text', text: `edited (id: ${edited.id})` }] }
    }
    case 'download_attachment': {
      const ch = await fetchAllowedChannel(args.chat_id as string, opts)
      const msg = await (ch as any).messages.fetch(args.message_id as string)
      if (msg.attachments.size === 0) {
        return { content: [{ type: 'text', text: 'message has no attachments' }] }
      }
      const lines: string[] = []
      for (const att of msg.attachments.values()) {
        const path = await downloadAttachmentFile(att as Attachment)
        const kb = ((att as Attachment).size / 1024).toFixed(0)
        lines.push(`  ${path}  (${safeAttName(att as Attachment)}, ${(att as Attachment).contentType ?? 'unknown'}, ${kb}KB)`)
      }
      return {
        content: [{ type: 'text', text: `downloaded ${lines.length} attachment(s):\n${lines.join('\n')}` }],
      }
    }
    default:
      return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
  }
}

// Proxy → owner tool RPC. Random id keys the pending map; matching tool_result
// frame off the IPC channel resolves it.
type PendingCall = { resolve: (r: IPCToolResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
const pendingCalls = new Map<string, PendingCall>()

function forwardToolToOwner(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  if (modeResult.mode !== 'proxy') throw new Error('forwardToolToOwner called outside proxy mode')
  const sock = modeResult.client
  if (sock.destroyed || !sock.writable) throw new Error('owner socket disconnected')
  const id = randomBytes(8).toString('hex')
  return new Promise<ToolResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingCalls.delete(id)) reject(new Error(`owner call timed out: ${name}`))
    }, 60_000)
    pendingCalls.set(id, {
      resolve: (r: IPCToolResult) => {
        clearTimeout(timer)
        if (r.ok) resolve(r.result as ToolResponse)
        else reject(new Error(r.error ?? 'unknown error'))
      },
      reject: (e: Error) => {
        clearTimeout(timer)
        reject(e)
      },
      timer,
    })
    sendMsg(sock, { type: 'tool_call', id, name, args })
  })
}

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    const result = PROXY
      ? await forwardToolToOwner(req.params.name, args)
      : await executeToolLocally(req.params.name, args)
    return result
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }],
      isError: true,
    }
  }
})

await mcp.connect(new StdioServerTransport())

// Owner-only Discord wiring
const proxyConnections = new Set<Socket>()

async function handleInbound(msg: Message): Promise<void> {
  const result = await gate(msg)
  dlog(`handleInbound: gate result=${result.action} for msg=${msg.id}`)
  if (result.action === 'drop') return

  if (result.action === 'pair') {
    const lead = result.isResend ? 'Still pending' : 'Pairing required'
    try {
      await msg.reply(
        `${lead} — run in Claude Code:\n\n/discord:access pair ${result.code}`,
      )
    } catch (err) {
      process.stderr.write(`discord channel: failed to send pairing code: ${err}\n`)
    }
    return
  }

  const chat_id = msg.channelId

  if (msg.channel.type === ChannelType.DM) {
    dmChannelUsers.set(chat_id, msg.author.id)
  }

  const permMatch = PERMISSION_REPLY_RE.exec(msg.content)
  if (permMatch) {
    void mcp.notification({
      method: 'notifications/claude/channel/permission',
      params: {
        request_id: permMatch[2]!.toLowerCase(),
        behavior: permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny',
      },
    })
    const emoji = permMatch[1]!.toLowerCase().startsWith('y') ? '✅' : '❌'
    void msg.react(emoji).catch(() => {})
    return
  }

  if ('sendTyping' in msg.channel) {
    void msg.channel.sendTyping().catch(() => {})
  }

  const access = result.access
  if (access.ackReaction) {
    void msg.react(access.ackReaction).catch(() => {})
  }

  const atts: string[] = []
  for (const att of msg.attachments.values()) {
    const kb = (att.size / 1024).toFixed(0)
    atts.push(`${safeAttName(att)} (${att.contentType ?? 'unknown'}, ${kb}KB)`)
  }
  const content = msg.content || (atts.length > 0 ? '(attachment)' : '')

  dlog(`handleInbound: delivering to MCP — chat_id=${chat_id} content="${content.slice(0, 60)}"`)
  mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content,
      meta: {
        chat_id,
        message_id: msg.id,
        user: msg.author.username,
        user_id: msg.author.id,
        ts: msg.createdAt.toISOString(),
        ...(atts.length > 0 ? { attachment_count: String(atts.length), attachments: atts.join('; ') } : {}),
      },
    },
  }).then(() => {
    dlog(`handleInbound: MCP notification sent ok for msg=${msg.id}`)
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver inbound to Claude: ${err}\n`)
    dlog(`handleInbound: MCP notification FAILED: ${err}`)
  })
}

if (OWNER && modeResult.mode === 'owner') {
  const ipcServer: NetServer = modeResult.server

  ipcServer.on('connection', sock => {
    process.stderr.write(`discord channel: proxy connected (${proxyConnections.size + 1} active)\n`)
    dlog(`IPC connection accepted; proxyConnections now=${proxyConnections.size + 1}`)
    proxyConnections.add(sock)
    sock.on('close', () => {
      proxyConnections.delete(sock)
      process.stderr.write(`discord channel: proxy disconnected (${proxyConnections.size} active)\n`)
      dlog(`IPC connection closed; proxyConnections now=${proxyConnections.size}`)
    })
    sock.on('error', err => {
      process.stderr.write(`discord channel: proxy socket error: ${err}\n`)
    })
    readMsgs(sock, async msg => {
      if (msg.type === 'tool_call') {
        try {
          const result = await executeToolLocally(msg.name, msg.args, { bypassAccess: true })
          sendMsg(sock, { type: 'tool_result', id: msg.id, ok: true, result })
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          sendMsg(sock, { type: 'tool_result', id: msg.id, ok: false, error: errMsg })
        }
      }
    })
  })

  ipcServer.on('error', err => {
    process.stderr.write(`discord channel: IPC server error: ${err}\n`)
  })

  client!.on('messageCreate', msg => {
    dlog(`messageCreate: channel=${msg.channelId} type=${msg.channel.type} author=${msg.author.id}(${msg.author.username}) bot=${msg.author.bot} content="${msg.content.slice(0, 60)}"`)
    if (msg.author.bot) return
    void (async () => {
      // Broadcast guild messages to all connected proxies first. Each proxy
      // gates with its own access.json. DMs stay owner-only (pairing flow
      // writes to access.json — single source of truth on owner).
      dlog(`broadcast check: isDM=${msg.channel.type === ChannelType.DM} proxyCount=${proxyConnections.size}`)
      if (msg.channel.type !== ChannelType.DM && proxyConnections.size > 0) {
        try {
          const serialized = await serializeMessage(msg)
          const payload: IPCInbound = { type: 'inbound', msg: serialized }
          for (const sock of proxyConnections) sendMsg(sock, payload)
          dlog(`broadcasted msg=${msg.id} to ${proxyConnections.size} proxy/proxies mentioned_bot=${serialized.mentioned_bot}`)
        } catch (e) {
          process.stderr.write(`discord channel: serialize/broadcast failed: ${e}\n`)
          dlog(`broadcast failed: ${e}`)
        }
      }
      try {
        await handleInbound(msg)
      } catch (e) {
        process.stderr.write(`discord: handleInbound failed: ${e}\n`)
      }
    })()
  })

  client!.on('interactionCreate', async (interaction: Interaction) => {
    if (!interaction.isButton()) return
    const m = /^perm:(allow|deny|more):([a-km-z]{5})$/.exec(interaction.customId)
    if (!m) return
    const access = loadAccess()
    if (!access.allowFrom.includes(interaction.user.id)) {
      await interaction.reply({ content: 'Not authorized.', ephemeral: true }).catch(() => {})
      return
    }
    const [, behavior, request_id] = m

    if (behavior === 'more') {
      const details = pendingPermissions.get(request_id)
      if (!details) {
        await interaction.reply({ content: 'Details no longer available.', ephemeral: true }).catch(() => {})
        return
      }
      const { tool_name, description, input_preview } = details
      let prettyInput: string
      try {
        prettyInput = JSON.stringify(JSON.parse(input_preview), null, 2)
      } catch {
        prettyInput = input_preview
      }
      const expanded =
        `🔐 Permission: ${tool_name}\n\n` +
        `tool_name: ${tool_name}\n` +
        `description: ${description}\n` +
        `input_preview:\n${prettyInput}`
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`perm:allow:${request_id}`)
          .setLabel('Allow')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`perm:deny:${request_id}`)
          .setLabel('Deny')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Danger),
      )
      await interaction.update({ content: expanded, components: [row] }).catch(() => {})
      return
    }

    void mcp.notification({
      method: 'notifications/claude/channel/permission',
      params: { request_id, behavior },
    })
    pendingPermissions.delete(request_id)
    const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'
    await interaction
      .update({ content: `${interaction.message.content}\n\n${label}`, components: [] })
      .catch(() => {})
  })

  client!.on('error', err => {
    process.stderr.write(`discord channel: client error: ${err}\n`)
  })

  client!.once('ready', c => {
    process.stderr.write(`discord channel: gateway connected as ${c.user.tag}\n`)
    dlog(`gateway ready: ${c.user.tag} (id=${c.user.id})`)
  })

  client!.on('shardDisconnect', (e: any, id: number) => {
    dlog(`shardDisconnect: id=${id} code=${e?.code} reason=${e?.reason}`)
  })
  client!.on('shardReconnecting', (id: number) => {
    dlog(`shardReconnecting: id=${id}`)
  })
  client!.on('shardResume', (id: number, replayed: number) => {
    dlog(`shardResume: id=${id} replayed=${replayed}`)
  })

  client!.login(TOKEN!).then(() => {
    dlog('login() resolved')
  }).catch(err => {
    process.stderr.write(`discord channel: login failed: ${err}\n`)
    dlog(`login failed: ${err}`)
    process.exit(1)
  })
}

if (PROXY && modeResult.mode === 'proxy') {
  const sock: Socket = modeResult.client

  sock.on('close', () => {
    process.stderr.write('discord channel: owner socket closed — proxy exiting (strict mode)\n')
    process.exit(1)
  })
  sock.on('error', err => {
    process.stderr.write(`discord channel: owner socket error: ${err}\n`)
    process.exit(1)
  })

  readMsgs(sock, msg => {
    dlog(`proxy received IPC msg: type=${msg.type}`)
    if (msg.type === 'inbound') {
      const access = loadAccess()
      const decision = gateData(msg.msg, access)
      dlog(`proxy gateData: chat_id=${msg.msg.chat_id} type=${msg.msg.channel_type} mentioned_bot=${msg.msg.mentioned_bot} groups=${Object.keys(access.groups).join(',')} → ${decision}`)
      if (decision === 'drop') return

      const m = msg.msg
      const atts: string[] = []
      for (const a of m.attachments) {
        const kb = (a.size / 1024).toFixed(0)
        atts.push(`${a.name} (${a.content_type ?? 'unknown'}, ${kb}KB)`)
      }
      const content = m.content || (atts.length > 0 ? '(attachment)' : '')

      mcp.notification({
        method: 'notifications/claude/channel',
        params: {
          content,
          meta: {
            chat_id: m.chat_id,
            message_id: m.message_id,
            user: m.author_username,
            user_id: m.author_id,
            ts: m.created_at,
            ...(atts.length > 0
              ? { attachment_count: String(atts.length), attachments: atts.join('; ') }
              : {}),
          },
        },
      }).catch(err => {
        process.stderr.write(`discord channel: failed to deliver inbound to Claude: ${err}\n`)
      })
      return
    }
    if (msg.type === 'tool_result') {
      const p = pendingCalls.get(msg.id)
      if (p) {
        pendingCalls.delete(msg.id)
        p.resolve(msg)
      }
      return
    }
  })

  process.stderr.write('discord channel: proxy attached to owner\n')
  dlog(`proxy IPC reader installed`)
}

let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write(`discord channel: shutting down (mode=${MODE})\n`)
  setTimeout(() => process.exit(0), 2000)
  if (OWNER) {
    if (modeResult.mode === 'owner') {
      try { modeResult.server.close() } catch {}
    }
    try { unlinkSync(OWNER_SOCK_PATH) } catch {}
    if (client) {
      void Promise.resolve(client.destroy()).finally(() => process.exit(0))
    } else {
      process.exit(0)
    }
  } else {
    if (modeResult.mode === 'proxy') {
      try { modeResult.client.destroy() } catch {}
    }
    process.exit(0)
  }
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
