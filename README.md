# claude-discord-multiplex

Discord channel plugin for [Claude Code](https://claude.com/claude-code) with **owner/proxy multiplexing**: one Discord bot token shared across many Claude sessions, each scoped to its own channel.

A fork of [`anthropics/claude-plugins-official` → `discord/0.0.4`](https://github.com/anthropics/claude-plugins-official) that swaps the single-Client design for a Unix-socket dispatcher. The first Claude session to start becomes the gateway *owner*; subsequent sessions attach as *proxies* — they reuse the owner's gateway connection and only see messages from channels in their own `access.json`.

## Why

The upstream plugin opens one Discord gateway connection per Claude session. Discord rules out N sessions sharing one bot token: the gateway only honors one active websocket per token, so two sessions racing on the same bot end up kicking each other off. To run isolated Claude sessions per channel today you need a separate bot application in the Discord Developer Portal for each one.

If you spin up channel-specific sessions often, that friction adds up. This fork lets a single bot fan out to N sessions on the same host.

## How it works

```
                     Discord gateway (1 bot token)
                              ↑↓
                  ┌───────────────────────┐
                  │   Owner bun process   │  first session to start
                  │   - discord.js Client │
                  │   - IPC server        │
                  │   - own access.json   │
                  └───────────────────────┘
                       ↑ Unix socket
                       │  ~/.claude/channels/discord/owner.sock
              ┌────────┴───────┐  ┌─────────────────┐
              │  Proxy bun #1  │  │  Proxy bun #N   │
              │  - no Client   │  │  - no Client    │
              │  - IPC client  │  │  - IPC client   │
              │  - own access  │  │  - own access   │
              │    .json       │  │    .json        │
              └────────────────┘  └─────────────────┘
                   ↕ MCP wire        ↕ MCP wire
              ┌─────────────────┐  ┌─────────────────┐
              │ Claude session  │  │ Claude session  │
              │ (cwd = bot-a/)  │  │ (cwd = bot-x/)  │
              └─────────────────┘  └─────────────────┘
```

**Mode detection** (`multiplex.ts`): each bun process tries to bind the global Unix socket at `~/.claude/channels/discord/owner.sock`. Success → owner mode; `EADDRINUSE` and a live peer at that socket → proxy mode; stale socket → unlink and retry once.

**Inbound** (Discord → Claude): the owner's `messageCreate` handler broadcasts every non-DM message to all connected proxies via JSON-line frames over the Unix socket, then also runs its own `gate()` against its own `access.json` to decide local delivery. Each proxy runs `gateData()` against *its* `access.json` independently and pushes the message into its Claude conversation via `mcp.notification` if it passes.

**Outbound** (Claude → Discord): proxy MCP tool handlers (`reply`, `react`, `edit_message`, `fetch_messages`, `download_attachment`) marshal the call into a `tool_call` IPC frame, await a `tool_result` frame from the owner, and return the result to Claude. The owner's IPC reader executes the call with `bypassAccess: true` — trust here is bounded to "same user, same host," which is the same blast radius as the bot token itself.

DMs and the pairing flow stay owner-only: proxies always drop `channel_type === DM` inbound and ignore `permission_request` notifications.

## Setup

**Prerequisites**: [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`) and a configured Discord bot. See the [upstream plugin's README](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/discord) for the bot-setup walkthrough (create application, enable Message Content Intent, invite to server, write token to `~/.claude/channels/discord/.env`).

**1. Add this marketplace and install the plugin.**

```sh
claude plugin marketplace add https://github.com/<your-user>/claude-discord-multiplex
claude plugin install discord-multiplex@discord-multiplex-mp
```

If you also have the upstream `discord@claude-plugins-official` plugin enabled, disable it — they fight over the same bot token:

```sh
claude plugin disable discord@claude-plugins-official
```

**2. Whitelist this plugin in managed settings.**

Claude Code restricts `claude/channel` notification routing to plugins on an org-approved allowlist (`NtH()` in the CLI binary). Without the entry below, the plugin's MCP notifications are accepted but never surfaced into the conversation as `<channel>` blocks. Add to `/etc/claude-code/managed-settings.json` (create the directory with sudo if needed):

```json
{
  "allowedChannelPlugins": [
    { "plugin": "discord-multiplex", "marketplace": "discord-multiplex-mp" }
  ]
}
```

If you cloned this repo and use a different marketplace name (e.g. you registered the directory with `claude plugin marketplace add /local/path` which derives the name from the marketplace.json), update the `marketplace` field accordingly.

**3. Launch.**

```sh
claude --channels plugin:discord-multiplex@discord-multiplex-mp
```

The first launch becomes the owner. Subsequent launches in other terminals (or tmux panes) with the same flag attach as proxies automatically.

## Each session has its own access.json

`DISCORD_STATE_DIR` controls which `access.json`, `.env`, and `inbox/` a process uses. The owner reads `~/.claude/channels/discord/` by default — its `.env` is where the bot token lives. Proxies should point at a per-session directory:

```sh
DISCORD_STATE_DIR=/path/to/per-session/.claude/channels/discord \
  claude --channels plugin:discord-multiplex@discord-multiplex-mp
```

The per-session `access.json` controls which channels that session's Claude actually receives messages from. The proxy's `.env` is *not* read for the bot token — the owner owns the gateway, proxies just route — so you only need `access.json` in each per-session state dir, not a separate bot.

To scope a session to a single channel and disable DMs entirely:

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

## Companion skill: `/discord-isolate`

The repo's [`discord-isolate/`](./discord-isolate) directory contains a Claude Code skill that automates the per-channel setup: it copies the source `.claude/channels/discord/` into a target directory, rewrites `access.json` for one channel with DMs locked out, writes a launcher wrapper that exports `DISCORD_STATE_DIR`, and starts a detached tmux session running the launcher. End-to-end one-line setup:

```
/discord-isolate ./bot-a 1234567890123456789 --no-mention
```

## Compared to upstream

Same: bot token format, `access.json` schema, MCP tool surface (`reply`/`react`/`edit_message`/`fetch_messages`/`download_attachment`), pairing flow, button-based permission relay, mention/reply detection logic.

Different:
- Mode detection added at boot; the `discord.js` Client only runs in owner mode.
- Inbound messages broadcast to proxies via Unix socket; each proxy runs its own gate.
- Outbound tool calls in proxy mode forward to owner over IPC instead of touching the Discord API directly.
- Plugin name changed from `discord` to `discord-multiplex` so it can coexist with the upstream entry in `installed_plugins.json` while you migrate.

## v1 limitations

- **Pairing flow is owner-only.** Proxies always drop DMs because the pairing handshake writes to `access.json` and routing the approval back through IPC isn't implemented yet. If you need DM pairing in a session, that session needs to be the owner.
- **Permission relay is owner-only.** `notifications/claude/channel/permission_request` from a proxy's Claude is logged and ignored — the DM-button UI that drives it lives on the owner's gateway, and request-ID routing back to the originating proxy isn't built yet.
- **Strict failure mode.** If the owner dies, the Unix socket closes and all proxies exit immediately. No auto-failover; restart the owner first, then the proxies. The thinking is "predictable recovery beats half-broken state."
- **No outbound rate coordination.** Each proxy issues tool calls independently; the owner serializes them onto a single Discord client. If you slam N proxies, you can hit Discord rate limits faster than the upstream plugin would.
- **Same-host only.** The IPC socket is a Unix domain socket at a fixed path. No support for remote proxies.

## Debugging

The plugin's stderr is consumed by Claude Code's MCP host and not directly tail-able. For the IPC path, enable file logging:

```sh
DISCORD_MUX_DEBUG=1 claude --channels plugin:discord-multiplex@discord-multiplex-mp
```

Logs land at `/tmp/discord-mux.log` (override with `DISCORD_MUX_DEBUG_FILE`). Each line is tagged with `[pid=X mode=owner|proxy]` so you can disentangle the owner and its proxies. Off by default.

What to look for:
- `boot: STATE_DIR=...` — which access dir this process reads.
- `gateway ready: ...` — owner connected to Discord.
- `IPC connection accepted` (owner) / `proxy IPC reader installed` (proxy) — handshake worked.
- `broadcast check: isDM=false proxyCount=N` — owner is broadcasting to N proxies.
- `proxy gateData: ... → deliver|drop` — why a proxy passed or dropped a message.
- `handleInbound: MCP notification sent ok` — message reached Claude's MCP wire.

## Access control reference

Access policy semantics are unchanged from upstream. See [`ACCESS.md`](./plugins/discord-multiplex/ACCESS.md) in the plugin directory for the full schema and `/discord-multiplex:access` skill commands.

## License

Apache 2.0 — see [LICENSE](./plugins/discord-multiplex/LICENSE). This is a derivative work of [`anthropics/claude-plugins-official`](https://github.com/anthropics/claude-plugins-official). See [NOTICE](./NOTICE) for attribution details.
