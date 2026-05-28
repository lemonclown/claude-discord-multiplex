# claude-discord-multiplex

Discord channel plugin for [Claude Code](https://claude.com/claude-code) with a **daemon/proxy architecture**: a long-running daemon holds the Discord bot's gateway, and N Claude sessions attach as lightweight proxies — each scoped to its own `access.json` — without needing additional bot tokens.

A fork of [`anthropics/claude-plugins-official` → `discord/0.0.4`](https://github.com/anthropics/claude-plugins-official) reorganized so the bot gateway lives outside any particular Claude session. Daemon is supervised independently (systemd, etc.); proxies auto-reconnect across daemon restarts.

## Why

The upstream plugin opens one Discord gateway connection per Claude session. Discord enforces one active websocket per bot token, so two sessions racing on the same bot kick each other off. Running channel-isolated sessions in parallel today requires registering a separate bot application per session.

This fork lets a single bot fan out to N sessions on the same host. v2's daemon/proxy split adds:
- **No "main agent" coupling**. The daemon outlives any individual Claude session. Closing or crashing a Claude window doesn't take down the bot.
- **Proxy reconnect**. If the daemon restarts, every proxy resumes automatically; you don't have to relaunch Claude sessions.

## Architecture

```
                Discord gateway (1 bot token)
                         ↑↓
            ┌────────────────────────────┐
            │  daemon (bun daemon.ts)    │  systemd-managed
            │  - discord.js Client       │  (or nohup/tmux)
            │  - IPC server (Unix sock)  │
            │  - DM pairing + DM gate    │
            │  - Permission routing      │
            └────────────────────────────┘
                       ↑ Unix socket
                       │  ~/.claude/channels/discord/owner.sock
              ┌────────┴───────┐  ┌────────────────┐
              │  Proxy bun     │  │  Proxy bun     │   the plugin's
              │  (server.ts)   │  │  (server.ts)   │   MCP entry — one
              │  - own access  │  │  - own access  │   per Claude session
              │  - reconnect   │  │  - reconnect   │
              └────────────────┘  └────────────────┘
                   ↕ MCP wire        ↕ MCP wire
              ┌─────────────────┐  ┌─────────────────┐
              │ Claude session  │  │ Claude session  │
              │ (cwd = bot-a/)  │  │ (cwd = bot-x/)  │
              └─────────────────┘  └─────────────────┘
```

**Inbound** (Discord → Claude). The daemon's `messageCreate` handler:
- runs the DM gate against its own `access.json` for DMs (pairing / allowlist / disabled);
- serializes guild messages (with a pre-computed `mentioned_bot` flag) and broadcasts JSON-line frames to every connected proxy.

Each proxy runs `gateData()` against *its* `access.json` to decide whether to push the message into its Claude conversation via `mcp.notification`.

**Outbound** (Claude → Discord). Proxy MCP tool handlers (`reply`, `react`, `edit_message`, `fetch_messages`, `download_attachment`) marshal calls into `tool_call` IPC frames; the daemon executes them with its discord.js Client and returns `tool_result` frames.

**Permission relay**. A proxy's `notifications/claude/channel/permission_request` is forwarded to the daemon, which DMs the `allowFrom` users with buttons. The daemon keeps a `request_id → proxy_socket` map so the button-click (or text-based `yes XXXXX` reply) is routed back to the originating proxy as a `permission_reply`.

**Reconnect**. Proxy disconnects schedule exponential-backoff reconnect (1→2→4→8→…→30s). In-flight tool calls and permission requests are rejected at disconnect time and not retried — Claude's tool layer surfaces the error.

## Install

**Prerequisites**: [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`) and a configured Discord bot. The bot setup (Developer Portal → Bot → Message Content Intent → invite URL → token in `~/.claude/channels/discord/.env`) is the same as upstream — see the [upstream README](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/discord) for the walkthrough.

**1. Add this marketplace and install the plugin.**

```sh
claude plugin marketplace add https://github.com/lemonclown/claude-discord-multiplex
claude plugin install discord-multiplex@discord-multiplex-mp
```

If you also have the upstream `discord@claude-plugins-official` plugin enabled, disable it — they fight over the same bot token:

```sh
claude plugin disable discord@claude-plugins-official
```

**2. Whitelist this plugin in managed settings.**

Claude Code restricts the `claude/channel` notification capability to plugins on an org-approved allowlist. Without the entry below, the plugin's MCP notifications are accepted but never surfaced into the conversation as `<channel>` blocks. Add to `/etc/claude-code/managed-settings.json` (create the directory with sudo if needed):

```json
{
  "allowedChannelPlugins": [
    { "plugin": "discord-multiplex", "marketplace": "discord-multiplex-mp" }
  ]
}
```

**3. Install the daemon launcher and start it.**

Copy the launcher onto your `$PATH`:

```sh
mkdir -p ~/.local/bin
cp ~/.claude/plugins/cache/discord-multiplex-mp/discord-multiplex/*/bin/claude-discord-multiplex-daemon ~/.local/bin/
chmod +x ~/.local/bin/claude-discord-multiplex-daemon
```

(Or clone this repo and symlink `bin/claude-discord-multiplex-daemon`.)

Then pick a supervisor:

*systemd (recommended, auto-restart, auto-start at login):*
```sh
mkdir -p ~/.config/systemd/user
cp ~/.claude/plugins/cache/discord-multiplex-mp/discord-multiplex/*/systemd/claude-discord-multiplex.service \
   ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now claude-discord-multiplex
systemctl --user status claude-discord-multiplex   # verify running
```

*Manual / tmux:*
```sh
nohup ~/.local/bin/claude-discord-multiplex-daemon > ~/discord-multiplex.log 2>&1 &
```

The daemon binds `~/.claude/channels/discord/owner.sock` and writes its PID to `~/.claude/channels/discord/daemon.pid`.

**4. Launch Claude sessions.**

```sh
claude --channels plugin:discord-multiplex@discord-multiplex-mp
```

Each session's plugin starts up as a proxy and immediately connects to the daemon socket. If the daemon isn't up, the proxy retries with exponential backoff — start the daemon at any point and the proxy attaches.

## Per-session access scoping

`DISCORD_STATE_DIR` controls which `access.json` a proxy uses. The daemon reads `~/.claude/channels/discord/` by default — that's where the bot token (`.env`) and global pairing/DM policy live. Proxies should point at a per-session directory:

```sh
DISCORD_STATE_DIR=/path/to/per-session/.claude/channels/discord \
  claude --channels plugin:discord-multiplex@discord-multiplex-mp
```

The per-session `access.json` controls which channels that session's Claude actually receives messages from. A proxy never reads `.env` — the daemon owns the bot token.

To scope a session to a single channel and drop all DMs:

```json
{
  "dmPolicy": "allowlist",
  "allowFrom": [],
  "groups": {
    "<channel-id>": {
      "requireMention": false,
      "allowFrom": []
    }
  },
  "pending": {}
}
```

> **Don't use `dmPolicy: "disabled"`** here. The upstream gate logic drops *all* messages (guild and DM) when the policy is `disabled` — that nukes the channel scope you just configured. `"allowlist"` with an empty `allowFrom` drops every DM (no one is on the list) but lets guild messages flow through to the per-channel `groups` check, which is the behavior you want.

## Companion skill: `/discord-multiplex:isolate`

The plugin bundles a skill that automates the per-channel setup: it copies the source `.claude/channels/discord/` into a target directory, rewrites `access.json` for one channel with DMs locked out, writes a launcher wrapper that exports `DISCORD_STATE_DIR`, and starts a detached tmux session running the launcher. End-to-end one-line setup:

```
/discord-multiplex:isolate ./bot-a 1234567890123456789 --no-mention
```

## Compared to upstream

Same: bot token format, `access.json` schema, MCP tool surface (`reply`/`react`/`edit_message`/`fetch_messages`/`download_attachment`), pairing flow, button-based permission relay, mention/reply detection logic.

Different:
- The gateway-owning Discord client lives in a standalone daemon (`daemon.ts`) instead of inside the first Claude session.
- Each Claude session's plugin instance is always a proxy — no mode switching. The proxy talks IPC to the daemon over a Unix socket.
- Outbound tool calls and permission requests forward to the daemon over IPC; inbound messages broadcast back the same way.
- Plugin name changed from `discord` to `discord-multiplex` so it can coexist with the upstream entry in `installed_plugins.json` while you migrate.

## v2 limitations

- **Same-host only.** The IPC socket is a Unix domain socket at a fixed path. No support for remote proxies.
- **No outbound rate coordination.** Each proxy issues tool calls independently; the daemon serializes them onto a single Discord client. Hammering N proxies hits Discord rate limits faster than the upstream plugin would.
- **In-flight requests lost on disconnect.** If the daemon restarts while a proxy has tool calls or permission requests outstanding, those reject with `daemon disconnected` — Claude's tool layer surfaces it; no automatic retry. New requests after reconnect work fine.
- **Single-bot fanout, no policy fanout.** Outbound formatting (`replyToMode`, `chunkMode`, `textChunkLimit`) is read from the daemon's global `access.json`. Proxy-specific overrides would need an IPC schema bump.

## Debugging

The plugin's stderr is consumed by Claude Code's MCP host and not directly tail-able. For the IPC path, enable file logging on either side:

```sh
# Daemon
DISCORD_MUX_DEBUG=1 ~/.local/bin/claude-discord-multiplex-daemon
#   (or set Environment=DISCORD_MUX_DEBUG=1 in the systemd unit)

# Proxy
DISCORD_MUX_DEBUG=1 claude --channels plugin:discord-multiplex@discord-multiplex-mp
```

Logs land at `/tmp/discord-mux.log` (override with `DISCORD_MUX_DEBUG_FILE`). Each line is tagged with `[pid=X role=daemon|proxy]` so you can disentangle who said what. Off by default.

What to look for:
- `boot: STATE_DIR=...` — which access dir this process reads.
- `gateway ready: ...` (daemon) — Discord login succeeded.
- `IPC server listening at ...` (daemon) / `connected to daemon` (proxy) — handshake worked.
- `broadcast msg=... → N proxy/proxies` (daemon) — fan-out happened.
- `inbound gate: ... → deliver|drop` (proxy) — proxy decision per message.
- `reconnect scheduled in Xms (attempt #N)` (proxy) — daemon was unreachable; will retry.

## Access control reference

Access policy semantics are unchanged from upstream. See [`ACCESS.md`](./plugins/discord-multiplex/ACCESS.md) for the full schema and skill commands. Note that in this fork the policy file is split:
- **Daemon** reads `~/.claude/channels/discord/access.json` for DM allowlist and pairing state.
- **Each proxy** reads its own `DISCORD_STATE_DIR/access.json` for inbound filtering.

## Migration from v1 (single-session owner)

If you used `v0.0.4-multiplex.1`, where the first Claude session became the owner: stop all running Claude sessions, start the daemon, then relaunch Claude. The proxy code is now the only mode; there's no automatic "first one wins" promotion.

## License

Apache 2.0 — see [LICENSE](./plugins/discord-multiplex/LICENSE). This is a derivative work of [`anthropics/claude-plugins-official`](https://github.com/anthropics/claude-plugins-official). See [NOTICE](./NOTICE) for attribution details.
