/**
 * Owner/proxy multiplex for the Discord plugin.
 *
 * One Claude Code process becomes the *owner* — it holds the discord.js
 * gateway connection and exposes a Unix socket. Subsequent Claude sessions
 * launched with the same plugin become *proxies*: no gateway connection,
 * they tunnel inbound messages and outbound tool calls through the owner.
 *
 * Each session (owner included) keeps its own `DISCORD_STATE_DIR` with its
 * own `access.json`, so the access policy stays per-session even though the
 * bot identity is shared.
 *
 * Strict failure mode: if the owner dies, proxies exit too. No auto-failover
 * in v1 — keeps recovery semantics predictable while the design settles.
 */

import net from 'net'
import { homedir } from 'os'
import { join } from 'path'
import { existsSync, unlinkSync, mkdirSync } from 'fs'

export const OWNER_SOCK_PATH = join(homedir(), '.claude', 'channels', 'discord', 'owner.sock')

export type Mode = 'owner' | 'proxy'

// Plain-JSON snapshot of a discord.js Message — enough for the proxy to gate
// and to surface to its Claude session without needing a Client of its own.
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
  /** True if the message mentions the bot or replies to a bot message. Owner-computed. */
  mentioned_bot: boolean
}

export type IPCInbound = {
  type: 'inbound'
  msg: SerializedMessage
}

export type IPCToolCall = {
  type: 'tool_call'
  id: string
  name: string
  args: Record<string, unknown>
}

export type IPCToolResult = {
  type: 'tool_result'
  id: string
  ok: boolean
  /** Raw MCP CallTool response when ok=true; error string when ok=false. */
  result?: unknown
  error?: string
}

export type IPCMessage = IPCInbound | IPCToolCall | IPCToolResult

export type DetectResult =
  | { mode: 'owner'; server: net.Server }
  | { mode: 'proxy'; client: net.Socket }

/**
 * Try to claim the owner socket. If bind fails with EADDRINUSE, check whether
 * the existing socket is alive: if yes → proxy; if stale → unlink and retry.
 *
 * Returns the bound server (owner) or connected client socket (proxy).
 */
export async function detectMode(): Promise<DetectResult> {
  // Ensure parent dir exists (the global state dir).
  mkdirSync(join(homedir(), '.claude', 'channels', 'discord'), { recursive: true, mode: 0o700 })

  return new Promise<DetectResult>((resolve, reject) => {
    const tryBind = (allowUnlink: boolean): void => {
      const server = net.createServer()
      const onError = (err: NodeJS.ErrnoException): void => {
        if (err.code === 'EADDRINUSE') {
          // Socket exists. Probe it.
          const probe = net.createConnection(OWNER_SOCK_PATH)
          probe.once('connect', () => {
            resolve({ mode: 'proxy', client: probe })
          })
          probe.once('error', () => {
            // Dead socket. Clean up and retry once.
            if (!allowUnlink) {
              reject(new Error(`stale owner socket at ${OWNER_SOCK_PATH} — could not reclaim`))
              return
            }
            try {
              if (existsSync(OWNER_SOCK_PATH)) unlinkSync(OWNER_SOCK_PATH)
            } catch (e) {
              reject(e as Error)
              return
            }
            tryBind(false)
          })
        } else {
          reject(err)
        }
      }
      server.once('error', onError)
      server.listen(OWNER_SOCK_PATH, () => {
        server.removeListener('error', onError)
        resolve({ mode: 'owner', server })
      })
    }
    tryBind(true)
  })
}

/** Line-delimited JSON framing. Simple, debuggable. Newlines forbidden inside payloads. */
export function sendMsg(sock: net.Socket, msg: IPCMessage): void {
  if (sock.destroyed || !sock.writable) return
  sock.write(JSON.stringify(msg) + '\n')
}

/** Subscribe `onMsg` to incoming messages on `sock`. Buffers partial lines. */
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
