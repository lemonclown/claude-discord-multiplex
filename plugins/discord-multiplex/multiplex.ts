/**
 * Daemon/proxy IPC primitives for the Discord plugin.
 *
 * v2 architecture: a long-running `daemon` process owns the discord.js
 * gateway and listens on a Unix socket. Every Claude Code session running
 * the plugin connects as a *proxy*: no gateway, no bot token, just IPC.
 * Inbound messages fan out from the daemon; outbound tool calls + permission
 * requests tunnel from proxies back through the daemon.
 *
 * Each proxy keeps its own `DISCORD_STATE_DIR` with its own `access.json`,
 * so policy stays per-session even though the bot identity is shared.
 *
 * Proxy reconnect: on socket disconnect proxies do exponential backoff
 * (1→2→4→8→…→30s) and resubscribe when the daemon comes back. Permission
 * requests in flight at disconnect time are not replayed — they're lost
 * and the calling Claude session will time out.
 */

import net from 'net'
import { homedir } from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

export const STATE_DIR_GLOBAL = join(homedir(), '.claude', 'channels', 'discord')
export const OWNER_SOCK_PATH = join(STATE_DIR_GLOBAL, 'owner.sock')
export const DAEMON_PID_FILE = join(STATE_DIR_GLOBAL, 'daemon.pid')

/** Plain-JSON snapshot of a discord.js Message. Proxies don't have a Client. */
export type SerializedMessage = {
  chat_id: string
  message_id: string
  author_id: string
  author_username: string
  channel_type: number
  is_thread: boolean
  parent_id: string | null
  content: string
  attachments: Array<{ name: string; content_type: string | null; size: number }>
  created_at: string
  /** True if the message mentions the bot or replies to a bot message. Daemon-computed. */
  mentioned_bot: boolean
}

/** Proxy → daemon handshake right after socket connect. */
export type IPCHello = {
  type: 'hello'
  state_dir: string
  version: string
}

/** Daemon → proxy handshake ack. Includes bot identity for sanity checks. */
export type IPCHelloAck = {
  type: 'hello_ack'
  daemon_pid: number
  bot_user_id: string | null
  bot_username: string | null
}

/** Daemon → proxy: a Discord message arrived. Proxy decides whether to deliver. */
export type IPCInbound = {
  type: 'inbound'
  msg: SerializedMessage
}

/** Proxy → daemon: invoke a Discord tool. Result returned as IPCToolResult. */
export type IPCToolCall = {
  type: 'tool_call'
  id: string
  name: string
  args: Record<string, unknown>
}

/** Daemon → proxy: result of a previously-issued tool_call. */
export type IPCToolResult = {
  type: 'tool_result'
  id: string
  ok: boolean
  /** Raw MCP CallTool response when ok=true; error string when ok=false. */
  result?: unknown
  error?: string
}

/**
 * Proxy → daemon: Claude on this proxy wants user approval. Daemon DMs the
 * allowFrom users with buttons; whichever path produces a reply (button click
 * or text "yes XXXXX") is routed back to this same socket via IPCPermissionReply.
 */
export type IPCPermissionRequest = {
  type: 'permission_request'
  request_id: string
  tool_name: string
  description: string
  input_preview: string
}

/** Daemon → proxy: user answered a permission request. */
export type IPCPermissionReply = {
  type: 'permission_reply'
  request_id: string
  behavior: 'allow' | 'deny'
}

export type IPCMessage =
  | IPCHello
  | IPCHelloAck
  | IPCInbound
  | IPCToolCall
  | IPCToolResult
  | IPCPermissionRequest
  | IPCPermissionReply

/** Ensure the global state dir exists (for the socket file etc). */
export function ensureGlobalStateDir(): void {
  mkdirSync(STATE_DIR_GLOBAL, { recursive: true, mode: 0o700 })
}

/** Line-delimited JSON framing. Newlines forbidden inside payloads. */
export function sendMsg(sock: net.Socket, msg: IPCMessage): void {
  if (sock.destroyed || !sock.writable) return
  sock.write(JSON.stringify(msg) + '\n')
}

/** Subscribe `onMsg` to incoming framed messages on `sock`. Buffers partial lines. */
export function readMsgs(sock: net.Socket, onMsg: (m: IPCMessage) => void): void {
  let buf = ''
  sock.on('data', chunk => {
    buf += chunk.toString('utf8')
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      try {
        onMsg(JSON.parse(line) as IPCMessage)
      } catch (e) {
        process.stderr.write(`discord multiplex: bad IPC message: ${e}\n`)
      }
    }
  })
}
