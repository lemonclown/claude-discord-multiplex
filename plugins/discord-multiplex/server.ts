#!/usr/bin/env bun
/**
 * Discord multiplex — proxy MCP server.
 *
 * Spawned by Claude Code as a plugin MCP server. This process never opens
 * a Discord gateway; it talks IPC to the long-running daemon (see
 * `daemon.ts`) over a Unix socket.
 *
 * Responsibilities:
 *   - Read DISCORD_STATE_DIR/access.json to gate inbound messages.
 *   - Connect to the daemon's socket with exponential-backoff reconnect.
 *   - Forward MCP tool calls (reply/react/edit/fetch/download) to the
 *     daemon as IPCToolCall frames; resolve when IPCToolResult arrives.
 *   - Forward `notifications/claude/channel/permission_request` from this
 *     proxy's Claude to the daemon, which DMs the allowFrom users and
 *     routes the eventual reply back here.
 *   - On reconnect, in-flight tool calls and permission requests are
 *     rejected/dropped — the daemon doesn't replay them.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { randomBytes } from 'crypto'
import { appendFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import net from 'net'

import {
  OWNER_SOCK_PATH, STATE_DIR_GLOBAL,
  ensureGlobalStateDir, sendMsg, readMsgs,
  type IPCMessage, type IPCHello, type IPCToolResult,
} from './multiplex'
import {
  type Access, readAccessFile, gateData, resolveStateDir,
} from './access'

const VERSION = '0.0.5-multiplex.2'

const DEBUG = process.env.DISCORD_MUX_DEBUG === '1' || process.env.DISCORD_MUX_DEBUG === 'true'
const LOG_FILE = process.env.DISCORD_MUX_DEBUG_FILE ?? '/tmp/discord-mux.log'
function dlog(line: string): void {
  if (!DEBUG) return
  try {
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [pid=${process.pid} role=proxy] ${line}\n`)
  } catch {}
}

ensureGlobalStateDir()

const { stateDir: STATE_DIR, accessFile: ACCESS_FILE }
  = resolveStateDir(join(homedir(), '.claude', 'channels', 'discord'))

dlog(`boot: STATE_DIR=${STATE_DIR}`)

process.on('unhandledRejection', err => {
  process.stderr.write(`discord proxy: unhandled rejection: ${err}\n`)
  dlog(`unhandledRejection: ${err}`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`discord proxy: uncaught exception: ${err}\n`)
  dlog(`uncaughtException: ${err}`)
})

function loadAccess(): Access { return readAccessFile(ACCESS_FILE) }

// ───────────────────────────────────────────────────────────────────────────
// MCP server
// ───────────────────────────────────────────────────────────────────────────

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
      '',
      'Acknowledgment: when a channel message asks you to do something non-trivial (anything beyond a one-shot question), send a brief reply first stating what you understood and are about to do — e.g., "받았어요, X 분석 시작합니다" — then start the work. Without an explicit ack the sender has no way to distinguish "in progress" from "disconnected"; the typing indicator only lasts ~10s and is easy to miss. The ack should be ONE short line; save details and findings for follow-up replies. If the request really is trivial (a quick fact lookup) just answer directly — no ack needed.',
    ].join('\n'),
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Reply on Discord. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or other files.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          text: { type: 'string' },
          reply_to: { type: 'string', description: 'Message ID to thread under.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Absolute file paths to attach (images, logs, etc). Max 10 files, 25MB each.' },
        },
        required: ['chat_id', 'text'],
      },
    },
    { name: 'react', description: 'Add an emoji reaction to a Discord message.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, message_id: { type: 'string' }, emoji: { type: 'string' } }, required: ['chat_id', 'message_id', 'emoji'] } },
    { name: 'edit_message', description: 'Edit a message the bot previously sent.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, message_id: { type: 'string' }, text: { type: 'string' } }, required: ['chat_id', 'message_id', 'text'] } },
    { name: 'download_attachment', description: 'Download attachments from a specific Discord message to the local inbox.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, message_id: { type: 'string' } }, required: ['chat_id', 'message_id'] } },
    { name: 'fetch_messages', description: 'Fetch recent messages from a Discord channel.', inputSchema: { type: 'object', properties: { channel: { type: 'string' }, limit: { type: 'number' } }, required: ['channel'] } },
  ],
}))

// ───────────────────────────────────────────────────────────────────────────
// IPC client (auto-reconnect)
// ───────────────────────────────────────────────────────────────────────────

type PendingCall = {
  resolve: (r: IPCToolResult) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}
const pendingCalls = new Map<string, PendingCall>()

let currentSocket: net.Socket | null = null
let connected = false
let reconnectAttempts = 0
let shuttingDown = false

function backoffMs(attempt: number): number {
  // 1s, 2s, 4s, 8s, 16s, then capped at 30s
  return Math.min(1000 * 2 ** attempt, 30_000)
}

function failAllPending(reason: string): void {
  for (const [, p] of pendingCalls) {
    clearTimeout(p.timer)
    p.reject(new Error(reason))
  }
  pendingCalls.clear()
}

function scheduleReconnect(): void {
  if (shuttingDown) return
  const delay = backoffMs(reconnectAttempts)
  reconnectAttempts++
  dlog(`reconnect scheduled in ${delay}ms (attempt #${reconnectAttempts})`)
  setTimeout(connectToDaemon, delay).unref?.()
}

function connectToDaemon(): void {
  if (shuttingDown) return
  dlog(`connecting to ${OWNER_SOCK_PATH}`)
  const sock = net.createConnection(OWNER_SOCK_PATH)
  currentSocket = sock

  sock.once('connect', () => {
    connected = true
    reconnectAttempts = 0
    dlog(`connected to daemon`)
    process.stderr.write(`discord proxy: connected to daemon\n`)
    const hello: IPCHello = { type: 'hello', state_dir: STATE_DIR, version: VERSION }
    sendMsg(sock, hello)
  })

  sock.on('error', err => {
    dlog(`socket error: ${(err as NodeJS.ErrnoException).code ?? err.message}`)
  })

  sock.on('close', () => {
    if (!connected) {
      // Connect attempt failed; schedule retry.
      dlog(`connect failed; will retry`)
    } else {
      dlog(`daemon disconnected; will reconnect`)
      process.stderr.write(`discord proxy: daemon disconnected; reconnecting...\n`)
    }
    connected = false
    currentSocket = null
    failAllPending('daemon disconnected')
    scheduleReconnect()
  })

  readMsgs(sock, msg => handleDaemonMessage(msg))
}

function handleDaemonMessage(msg: IPCMessage): void {
  switch (msg.type) {
    case 'hello_ack':
      dlog(`hello_ack from daemon pid=${msg.daemon_pid} bot=${msg.bot_username ?? '<not ready>'}`)
      return
    case 'inbound': {
      const access = loadAccess()
      const decision = gateData(msg.msg, access)
      dlog(`inbound gate: chat_id=${msg.msg.chat_id} type=${msg.msg.channel_type} mentioned_bot=${msg.msg.mentioned_bot} → ${decision}`)
      if (decision === 'drop') return
      deliverToMcp(msg.msg)
      return
    }
    case 'tool_result': {
      const p = pendingCalls.get(msg.id)
      if (p) {
        clearTimeout(p.timer)
        pendingCalls.delete(msg.id)
        p.resolve(msg)
      }
      return
    }
    case 'permission_reply': {
      dlog(`permission_reply id=${msg.request_id} behavior=${msg.behavior}`)
      void mcp.notification({
        method: 'notifications/claude/channel/permission',
        params: { request_id: msg.request_id, behavior: msg.behavior },
      }).catch(err => {
        process.stderr.write(`discord proxy: failed to forward permission reply: ${err}\n`)
      })
      return
    }
    default:
      dlog(`unhandled IPC message type: ${(msg as any).type}`)
  }
}

function deliverToMcp(m: import('./multiplex').SerializedMessage): void {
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
    process.stderr.write(`discord proxy: failed to deliver inbound to Claude: ${err}\n`)
  })
}

type ToolResponse = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

function forwardToolToDaemon(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  if (!connected || !currentSocket) {
    return Promise.reject(new Error('daemon not connected'))
  }
  const sock = currentSocket
  const id = randomBytes(8).toString('hex')
  return new Promise<ToolResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingCalls.delete(id)) reject(new Error(`daemon call timed out: ${name}`))
    }, 60_000)
    pendingCalls.set(id, {
      resolve: (r: IPCToolResult) => {
        if (r.ok) resolve(r.result as ToolResponse)
        else reject(new Error(r.error ?? 'unknown error'))
      },
      reject,
      timer,
    })
    sendMsg(sock, { type: 'tool_call', id, name, args })
  })
}

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    return await forwardToolToDaemon(req.params.name, args)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }], isError: true }
  }
})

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
    if (!connected || !currentSocket) {
      dlog(`permission_request dropped: daemon not connected (request_id=${params.request_id})`)
      return
    }
    sendMsg(currentSocket, {
      type: 'permission_request',
      request_id: params.request_id,
      tool_name: params.tool_name,
      description: params.description,
      input_preview: params.input_preview,
    })
  },
)

await mcp.connect(new StdioServerTransport())

// Kick off the daemon connection now that MCP is wired up.
connectToDaemon()

function shutdown(reason: string): void {
  if (shuttingDown) return
  shuttingDown = true
  dlog(`shutdown: ${reason}`)
  if (currentSocket) {
    try { currentSocket.destroy() } catch {}
  }
  failAllPending('proxy shutting down')
  setTimeout(() => process.exit(0), 1000)
}
process.stdin.on('end', () => shutdown('stdin end'))
process.stdin.on('close', () => shutdown('stdin close'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
