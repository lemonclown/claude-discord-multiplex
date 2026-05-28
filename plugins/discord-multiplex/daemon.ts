#!/usr/bin/env bun
/**
 * Discord multiplex daemon — headless owner of the bot's gateway connection.
 *
 * Runs persistently (systemd / launchctl / nohup / tmux). Speaks to Claude
 * Code sessions over a Unix socket. Each Claude session connects as a proxy
 * via the plugin's `server.ts` (the MCP-server entry).
 *
 * Lifecycle:
 *   1. Load DISCORD_BOT_TOKEN from $DISCORD_STATE_DIR/.env (or env).
 *   2. Connect to Discord. Bind Unix socket at ~/.claude/channels/discord/owner.sock.
 *   3. For each inbound Discord message:
 *      - Run DM gate (pairing / allowlist / disabled) against the daemon's
 *        global access.json. Pairing flow writes here.
 *      - Serialize and broadcast to all connected proxies. Each proxy
 *        independently filters via gateData against its own access.json.
 *   4. For each proxy:
 *      - tool_call frames → execute via discord.js → tool_result back.
 *      - permission_request frames → DM allowFrom users with buttons,
 *        track request_id → proxy socket for routing the reply.
 *
 * No MCP server here. No Claude session is directly attached to the daemon —
 * everything goes through proxies.
 */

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
import {
  readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync,
  realpathSync, chmodSync, unlinkSync, appendFileSync,
} from 'fs'
import { join, sep } from 'path'
import net from 'net'

import {
  OWNER_SOCK_PATH, DAEMON_PID_FILE, STATE_DIR_GLOBAL,
  ensureGlobalStateDir, sendMsg, readMsgs,
  type IPCMessage, type IPCInbound, type IPCToolResult, type IPCHelloAck,
  type SerializedMessage,
} from './multiplex'
import {
  type Access, readAccessFile, saveAccessFile, pruneExpired, resolveStateDir,
} from './access'

const DEBUG = process.env.DISCORD_MUX_DEBUG === '1' || process.env.DISCORD_MUX_DEBUG === 'true'
const LOG_FILE = process.env.DISCORD_MUX_DEBUG_FILE ?? '/tmp/discord-mux.log'
function dlog(line: string): void {
  if (!DEBUG) return
  try {
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [pid=${process.pid} role=daemon] ${line}\n`)
  } catch {}
}

ensureGlobalStateDir()

const { stateDir: STATE_DIR, accessFile: ACCESS_FILE, approvedDir: APPROVED_DIR, envFile: ENV_FILE, inboxDir: INBOX_DIR }
  = resolveStateDir(STATE_DIR_GLOBAL)

// .env load — token credential is daemon-only. Proxies don't read this file.
try {
  chmodSync(ENV_FILE, 0o600)
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
} catch {}

const TOKEN = process.env.DISCORD_BOT_TOKEN
if (!TOKEN) {
  process.stderr.write(
    `discord daemon: DISCORD_BOT_TOKEN required\n` +
    `  set in ${ENV_FILE}\n` +
    `  format: DISCORD_BOT_TOKEN=MTIz...\n`,
  )
  process.exit(1)
}

const STATIC = process.env.DISCORD_ACCESS_MODE === 'static'

process.on('unhandledRejection', err => {
  process.stderr.write(`discord daemon: unhandled rejection: ${err}\n`)
  dlog(`unhandledRejection: ${err}`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`discord daemon: uncaught exception: ${err}\n`)
  dlog(`uncaughtException: ${err}`)
})

const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

const MAX_CHUNK_LIMIT = 2000
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

dlog(`boot: STATE_DIR=${STATE_DIR}`)

const client = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
})

const BOOT_ACCESS: Access | null = STATIC ? readAccessFile(ACCESS_FILE) : null
if (STATIC && BOOT_ACCESS && BOOT_ACCESS.dmPolicy === 'pairing') {
  process.stderr.write(
    'discord daemon: static mode — dmPolicy "pairing" downgraded to "allowlist"\n',
  )
  BOOT_ACCESS.dmPolicy = 'allowlist'
}

function loadAccess(): Access {
  return BOOT_ACCESS ?? readAccessFile(ACCESS_FILE)
}

function saveAccess(a: Access): void {
  if (STATIC) return
  saveAccessFile(ACCESS_FILE, STATE_DIR, a)
}

// Track which messages came from us so reply-to-bot counts as a mention.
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

type GateResult =
  | { action: 'deliver'; access: Access }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

/**
 * Daemon's gate on inbound messages.
 *
 * For DMs: runs pairing/allowlist/disabled flow (the daemon owns the global
 * access.json; this is the only place where DM-pairing state is written).
 * For guild messages: just signals "broadcast"; per-channel allowlist + mention
 * filtering is done independently inside each proxy's gateData.
 */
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

    // pairing mode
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

  // Guild messages: daemon always broadcasts; proxy decides via its own
  // access.groups whether to surface in its claude session.
  return { action: 'deliver', access }
}

async function isMentioned(msg: Message): Promise<boolean> {
  if (client.user && msg.mentions.has(client.user)) return true
  const refId = msg.reference?.messageId
  if (refId) {
    if (recentSentIds.has(refId)) return true
    try {
      const ref = await msg.fetchReference()
      if (ref.author.id === client.user?.id) return true
    } catch {}
  }
  return false
}

function safeAttName(att: Attachment): string {
  return (att.name ?? att.id).replace(/[\[\]\r\n;]/g, '_')
}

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

async function serializeMessage(msg: Message): Promise<SerializedMessage> {
  const mentionedBot = await isMentioned(msg)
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

async function fetchTextChannel(id: string) {
  const ch = await client.channels.fetch(id)
  if (!ch || !ch.isTextBased()) {
    throw new Error(`channel ${id} not found or not text-based`)
  }
  return ch
}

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

type ToolResponse = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

async function executeTool(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  switch (name) {
    case 'reply': {
      const chat_id = args.chat_id as string
      const text = args.text as string
      const reply_to = args.reply_to as string | undefined
      const files = (args.files as string[] | undefined) ?? []

      const ch = await fetchTextChannel(chat_id)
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
      const ch = await fetchTextChannel(args.channel as string)
      const limit = Math.min((args.limit as number) ?? 20, 100)
      const msgs = await (ch as any).messages.fetch({ limit })
      const me = client.user?.id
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
      const ch = await fetchTextChannel(args.chat_id as string)
      const msg = await (ch as any).messages.fetch(args.message_id as string)
      await msg.react(args.emoji as string)
      return { content: [{ type: 'text', text: 'reacted' }] }
    }
    case 'edit_message': {
      const ch = await fetchTextChannel(args.chat_id as string)
      const msg = await (ch as any).messages.fetch(args.message_id as string)
      const edited = await msg.edit(args.text as string)
      return { content: [{ type: 'text', text: `edited (id: ${edited.id})` }] }
    }
    case 'download_attachment': {
      const ch = await fetchTextChannel(args.chat_id as string)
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

// ───────────────────────────────────────────────────────────────────────────
// Proxy connection management
// ───────────────────────────────────────────────────────────────────────────

type ProxyState = {
  sock: net.Socket
  stateDir?: string
  version?: string
}
const proxies = new Set<ProxyState>()

/** Map request_id (from permission_request) → which proxy issued it. */
const permissionRouteByRequestId = new Map<string, ProxyState>()

/** Cached "see more" payload for the daemon's interactionCreate handler. */
const pendingPermissionDetails = new Map<string, { tool_name: string; description: string; input_preview: string }>()

async function sendPermissionDMsToAllowlist(
  request_id: string,
  tool_name: string,
  description: string,
  input_preview: string,
): Promise<void> {
  pendingPermissionDetails.set(request_id, { tool_name, description, input_preview })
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
        const user = await client.users.fetch(userId)
        await user.send({ content: text, components: [row] })
      } catch (e) {
        process.stderr.write(`permission send to ${userId} failed: ${e}\n`)
      }
    })()
  }
}

function routePermissionReply(request_id: string, behavior: 'allow' | 'deny'): void {
  const proxy = permissionRouteByRequestId.get(request_id)
  if (!proxy) {
    dlog(`permission reply for unknown/expired request_id=${request_id} behavior=${behavior}`)
    return
  }
  sendMsg(proxy.sock, { type: 'permission_reply', request_id, behavior })
  permissionRouteByRequestId.delete(request_id)
  pendingPermissionDetails.delete(request_id)
}

// ───────────────────────────────────────────────────────────────────────────
// /discord:access pair approval polling (writes confirmation DM)
// ───────────────────────────────────────────────────────────────────────────

function checkApprovals(): void {
  let files: string[]
  try { files = readdirSync(APPROVED_DIR) } catch { return }
  if (files.length === 0) return

  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let dmChannelId: string
    try { dmChannelId = readFileSync(file, 'utf8').trim() } catch {
      rmSync(file, { force: true }); continue
    }
    if (!dmChannelId) { rmSync(file, { force: true }); continue }
    void (async () => {
      try {
        const ch = await client.channels.fetch(dmChannelId)
        if (ch && 'send' in ch) await ch.send("Paired! Say hi to Claude.")
        rmSync(file, { force: true })
      } catch (err) {
        process.stderr.write(`discord daemon: approval confirm failed: ${err}\n`)
        rmSync(file, { force: true })
      }
    })()
  }
}

if (!STATIC) setInterval(checkApprovals, 5000).unref()

// ───────────────────────────────────────────────────────────────────────────
// Discord gateway handlers
// ───────────────────────────────────────────────────────────────────────────

async function handleInbound(msg: Message): Promise<void> {
  const result = await gate(msg)

  if (result.action === 'drop') {
    dlog(`gate drop: msg=${msg.id} channel=${msg.channelId} type=${msg.channel.type}`)
    return
  }

  if (result.action === 'pair') {
    const lead = result.isResend ? 'Still pending' : 'Pairing required'
    try {
      await msg.reply(`${lead} — run in Claude Code:\n\n/discord-multiplex:access pair ${result.code}`)
    } catch (err) {
      process.stderr.write(`discord daemon: failed to send pairing code: ${err}\n`)
    }
    return
  }

  // Track DM channel → user mapping for outbound DM lookups.
  if (msg.channel.type === ChannelType.DM) {
    dmChannelUsers.set(msg.channelId, msg.author.id)
  }

  // Text-based permission reply intercept.
  const permMatch = PERMISSION_REPLY_RE.exec(msg.content)
  if (permMatch) {
    const request_id = permMatch[2]!.toLowerCase()
    const behavior = permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny'
    routePermissionReply(request_id, behavior)
    const emoji = behavior === 'allow' ? '✅' : '❌'
    void msg.react(emoji).catch(() => {})
    return
  }

  // Typing indicator + ack reaction (UX cues from the original plugin).
  if ('sendTyping' in msg.channel) {
    void msg.channel.sendTyping().catch(() => {})
  }
  const access = result.access
  if (access.ackReaction) {
    void msg.react(access.ackReaction).catch(() => {})
  }

  // Broadcast to all proxies. Each proxy gates with its own access.json.
  if (proxies.size === 0) {
    dlog(`broadcast: no proxies connected, msg=${msg.id} dropped from delivery`)
    return
  }
  try {
    const serialized = await serializeMessage(msg)
    const payload: IPCInbound = { type: 'inbound', msg: serialized }
    for (const p of proxies) sendMsg(p.sock, payload)
    dlog(`broadcast msg=${msg.id} channel=${msg.channelId} → ${proxies.size} proxy/proxies`)
  } catch (e) {
    process.stderr.write(`discord daemon: serialize/broadcast failed: ${e}\n`)
    dlog(`serialize/broadcast failed: ${e}`)
  }
}

client.on('messageCreate', msg => {
  dlog(`messageCreate: channel=${msg.channelId} type=${msg.channel.type} author=${msg.author.id}(${msg.author.username}) bot=${msg.author.bot}`)
  if (msg.author.bot) return
  void handleInbound(msg).catch(e => {
    process.stderr.write(`discord daemon: handleInbound failed: ${e}\n`)
  })
})

client.on('interactionCreate', async (interaction: Interaction) => {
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
    const details = pendingPermissionDetails.get(request_id)
    if (!details) {
      await interaction.reply({ content: 'Details no longer available.', ephemeral: true }).catch(() => {})
      return
    }
    const { tool_name, description, input_preview } = details
    let prettyInput: string
    try { prettyInput = JSON.stringify(JSON.parse(input_preview), null, 2) } catch { prettyInput = input_preview }
    const expanded =
      `🔐 Permission: ${tool_name}\n\n` +
      `tool_name: ${tool_name}\n` +
      `description: ${description}\n` +
      `input_preview:\n${prettyInput}`
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`perm:allow:${request_id}`).setLabel('Allow').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`perm:deny:${request_id}`).setLabel('Deny').setEmoji('❌').setStyle(ButtonStyle.Danger),
    )
    await interaction.update({ content: expanded, components: [row] }).catch(() => {})
    return
  }

  routePermissionReply(request_id, behavior as 'allow' | 'deny')
  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'
  await interaction
    .update({ content: `${interaction.message.content}\n\n${label}`, components: [] })
    .catch(() => {})
})

client.on('error', err => {
  process.stderr.write(`discord daemon: client error: ${err}\n`)
  dlog(`client error: ${err}`)
})
client.on('shardDisconnect', (e: any, id: number) => dlog(`shardDisconnect id=${id} code=${e?.code}`))
client.on('shardReconnecting', (id: number) => dlog(`shardReconnecting id=${id}`))
client.on('shardResume', (id: number, replayed: number) => dlog(`shardResume id=${id} replayed=${replayed}`))

client.once('ready', c => {
  process.stderr.write(`discord daemon: gateway connected as ${c.user.tag}\n`)
  dlog(`gateway ready: ${c.user.tag} (id=${c.user.id})`)
})

// ───────────────────────────────────────────────────────────────────────────
// IPC server
// ───────────────────────────────────────────────────────────────────────────

const ipcServer = net.createServer(sock => {
  const proxy: ProxyState = { sock }
  proxies.add(proxy)
  dlog(`proxy connected; total=${proxies.size}`)
  process.stderr.write(`discord daemon: proxy connected (${proxies.size} active)\n`)

  sock.on('close', () => {
    proxies.delete(proxy)
    // Drop any pending permission requests routed to this proxy — replies
    // arriving after the proxy disconnects have nowhere to go.
    for (const [rid, p] of permissionRouteByRequestId) {
      if (p === proxy) {
        permissionRouteByRequestId.delete(rid)
        pendingPermissionDetails.delete(rid)
      }
    }
    dlog(`proxy disconnected; total=${proxies.size}`)
    process.stderr.write(`discord daemon: proxy disconnected (${proxies.size} active)\n`)
  })
  sock.on('error', err => {
    dlog(`proxy socket error: ${err}`)
  })

  // Immediately send hello_ack so the proxy knows who's on the other end.
  const ack: IPCHelloAck = {
    type: 'hello_ack',
    daemon_pid: process.pid,
    bot_user_id: client.user?.id ?? null,
    bot_username: client.user?.tag ?? null,
  }
  sendMsg(sock, ack)

  readMsgs(sock, async (msg: IPCMessage) => {
    if (msg.type === 'hello') {
      proxy.stateDir = msg.state_dir
      proxy.version = msg.version
      dlog(`proxy hello: state_dir=${msg.state_dir} version=${msg.version}`)
      return
    }
    if (msg.type === 'tool_call') {
      try {
        const result = await executeTool(msg.name, msg.args)
        const reply: IPCToolResult = { type: 'tool_result', id: msg.id, ok: true, result }
        sendMsg(sock, reply)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const reply: IPCToolResult = { type: 'tool_result', id: msg.id, ok: false, error: errMsg }
        sendMsg(sock, reply)
      }
      return
    }
    if (msg.type === 'permission_request') {
      // Track which proxy issued it so the eventual reply routes back here.
      permissionRouteByRequestId.set(msg.request_id, proxy)
      void sendPermissionDMsToAllowlist(
        msg.request_id, msg.tool_name, msg.description, msg.input_preview,
      )
      return
    }
  })
})

ipcServer.on('error', err => {
  process.stderr.write(`discord daemon: IPC server error: ${err}\n`)
  dlog(`IPC server error: ${err}`)
})

// Bind socket. If a stale file is in the way (previous crash), remove it.
try { unlinkSync(OWNER_SOCK_PATH) } catch {}
ipcServer.listen(OWNER_SOCK_PATH, () => {
  dlog(`IPC server listening at ${OWNER_SOCK_PATH}`)
  process.stderr.write(`discord daemon: listening at ${OWNER_SOCK_PATH}\n`)
})

// PID file for supervisors that prefer a pid handle over socket-poke for health.
try {
  writeFileSync(DAEMON_PID_FILE, `${process.pid}\n`, { mode: 0o644 })
} catch (e) {
  process.stderr.write(`discord daemon: could not write pid file: ${e}\n`)
}

// ───────────────────────────────────────────────────────────────────────────
// Lifecycle
// ───────────────────────────────────────────────────────────────────────────

let shuttingDown = false
function shutdown(reason: string): void {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write(`discord daemon: shutting down (${reason})\n`)
  dlog(`shutdown: ${reason}`)
  try { ipcServer.close() } catch {}
  try { unlinkSync(OWNER_SOCK_PATH) } catch {}
  try { unlinkSync(DAEMON_PID_FILE) } catch {}
  for (const p of proxies) {
    try { p.sock.destroy() } catch {}
  }
  setTimeout(() => process.exit(0), 2000)
  void Promise.resolve(client.destroy()).finally(() => process.exit(0))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGHUP', () => shutdown('SIGHUP'))

client.login(TOKEN).then(() => {
  dlog('login() resolved')
}).catch(err => {
  process.stderr.write(`discord daemon: login failed: ${err}\n`)
  dlog(`login failed: ${err}`)
  process.exit(1)
})
