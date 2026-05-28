---
name: isolate
description: Set up an isolated copy of the Discord channel config in a target directory, scoped to a single channel ID with DMs disabled, then launch a tmux Claude session wired to that isolated config. Use when the user wants a dedicated Claude session that only listens to one specific Discord channel and never accepts DMs.
user-invocable: true
allowed-tools:
  - Read
  - Write
  - Bash(ls *)
  - Bash(mkdir *)
  - Bash(cp *)
  - Bash(rm *)
  - Bash(test *)
  - Bash(chmod *)
  - Bash(tmux *)
  - Bash(basename *)
---

# /discord-isolate — Isolated Discord Config + Launcher + tmux

End-to-end setup for a Claude session scoped to a single Discord channel:

1. Copies `.claude/channels/discord/` into `<target-dir>/.claude/channels/discord/`,
   rewrites `access.json` so only the requested channel ID remains in `groups` and
   `dmPolicy` is `disabled`, and empties the copied `approved/` directory so stale
   pairing drops from the source don't fire in the isolated session.
2. Writes a launcher at `<target-dir>/bin/claude-discord` that exports
   `DISCORD_STATE_DIR` to point at the isolated config and runs `claude` with the
   Discord plugin channel + skip-permissions flags. Without `DISCORD_STATE_DIR`,
   the Discord plugin always reads `~/.claude/channels/discord/` regardless of cwd
   (see `discord/0.0.4/server.ts:37`), so this env var is mandatory.
3. Starts a detached tmux session that runs the launcher in `<target-dir>`.

## Arguments

`$ARGUMENTS` parsed space-separated as:
`<target-dir> <channel-id> [--no-mention] [--source <path>] [--session <name>] [--force]`

- `<target-dir>`: Absolute or relative path. Created if it doesn't exist.
- `<channel-id>`: Discord channel snowflake (numeric, typically 17-20 digits).
- `--no-mention` (optional): Set `requireMention: false` on the channel. Without
  this flag, reuse the value from the source `groups["<channel-id>"]` if present,
  else default to `true`.
- `--source <path>` (optional): Path to the source `.claude/channels/discord/`
  directory. If omitted, auto-detect (see "Source resolution").
- `--session <name>` (optional): tmux session name. Default:
  `<basename(target-dir)>-discord`.
- `--force` (optional): If the target tmux session already exists, kill and
  recreate it. Without this flag, the skill errors out instead of clobbering.

If args are missing or `<channel-id>` is not all digits, print usage and stop.
Don't guess.

## Source resolution

If `--source` is not provided, look for an existing `.claude/channels/discord/`
directory in this order, using the first one that exists:

1. `<cwd>/.claude/channels/discord/` — project-local config
2. `~/.claude/channels/discord/` — global per-user config

If neither exists, stop and tell the user to first set up the Discord channel
(`/discord:configure`) or pass `--source` explicitly.

## Steps

1. **Validate**: `<target-dir>` non-empty; `<channel-id>` matches `^[0-9]+$`.
2. **Resolve source** per the rules above. Confirm it contains an `access.json`.
3. **Prepare target**: `mkdir -p <target-dir>/.claude/channels/discord/approved`
   and `mkdir -p <target-dir>/bin`.
4. **Copy source**: `cp -r <source>/. <target-dir>/.claude/channels/discord/`.
   - Brings `.env`, `access.json`, and `approved/` contents.
   - Refuse to proceed if `<source>` resolves to the same path as
     `<target-dir>/.claude/channels/discord` (would clobber itself).
5. **Empty copied approved/**: `rm -f <target-dir>/.claude/channels/discord/approved/*`.
   The plugin polls `approved/` every 5s and consumes any file there as a DM
   pairing confirmation (`server.ts:367` → `checkApprovals`). Stale entries
   from the source would otherwise send unintended DM messages.
6. **Read** the copied `<target-dir>/.claude/channels/discord/access.json`.
7. **Mutate in memory**:
   - Set `dmPolicy` to `"allowlist"` and `allowFrom` to `[]`. Isolated sessions
     are scoped to one channel and must never process DMs — DMs are user-scoped,
     not channel-scoped, so an isolated bot inheriting the source allowlist
     would still accept DMs from those users. **Do not use `"disabled"`**:
     `gate()` returns `drop` for ALL messages (DM and guild) when
     `dmPolicy === 'disabled'` — that kills the channel functionality the
     whole point of this skill is to enable. `"allowlist"` with empty
     `allowFrom` drops DMs but lets guild messages through to the group check.
   - Preserve `pending`, `mentionPatterns`, and any other top-level fields as-is.
   - Determine `requireMention`:
     - If `--no-mention` flag is present → `false`.
     - Else if source `groups["<channel-id>"]` exists → reuse its
       `requireMention`.
     - Else → `true`.
   - Replace `groups` with exactly one entry:
     `{ "<channel-id>": { "requireMention": <value>, "allowFrom": [] } }`.
8. **Write** the modified `access.json` back (2-space indent, pretty-printed).
9. **Write launcher** at `<target-dir>/bin/claude-discord` with this content,
   then `chmod 755` it:

   ```bash
   #!/usr/bin/env bash
   SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
   export DISCORD_STATE_DIR="$SCRIPT_DIR/../.claude/channels/discord"
   exec claude \
     --channels plugin:discord-multiplex@discord-multiplex-mp \
     --dangerously-skip-permissions "$@"
   ```

   For the `--channels` flag to actually register notifications, claude-code
   2.1.153's `NtH()` gate checks the plugin against an `allowedChannelPlugins`
   allowlist. Our fork has been whitelisted permanently via
   `/etc/claude-code/managed-settings.json`:

   ```json
   {
     "allowedChannelPlugins": [
       { "plugin": "discord-multiplex", "marketplace": "discord-multiplex-mp" }
     ]
   }
   ```

   Without that managed-settings entry, the only alternative is per-session
   `--dangerously-load-development-channels` (which requires an interactive
   confirmation dialog at startup — blocks detached tmux launches like this
   one).

   This launcher creates a *proxy* session (v2 architecture). The daemon
   that owns the Discord gateway must be running separately — typically a
   systemd user unit (`systemctl --user status claude-discord-multiplex`).
   The proxy retries the daemon socket with exponential backoff, so it's
   fine to start this session before the daemon is up — it'll just sit
   idle until the daemon comes online.

   Overwrite if it already exists — the env var path is derived from the script's
   own location, so a re-run with the same `<target-dir>` produces the same file.
   Uses the multiplex fork plugin: the first session to start becomes the bot
   gateway owner; subsequent sessions become proxies that share the same bot
   token over a local Unix socket. Each session still applies its own
   `access.json` for gating.
10. **Resolve session name**: use `--session <name>` if given, else
    `$(basename <target-dir>)-discord`.
11. **Check tmux state**: `tmux has-session -t <session-name>`.
    - If exists and `--force` not set → stop with an error pointing at
      `--force` or `--session`.
    - If exists and `--force` set → `tmux kill-session -t <session-name>`.
12. **Launch tmux**:
    `tmux new-session -d -s <session-name> -c <target-dir> <target-dir>/bin/claude-discord`.
13. **Report**: resolved source, target dir, channel id, requireMention,
    `dmPolicy: disabled` (note that DMs are off for this isolated session),
    launcher path, tmux session name, and the attach command
    (`tmux attach -t <session-name>`).

## Notes

- Source-side files are never modified. Copy-only.
- The launcher uses `--dangerously-skip-permissions`. Tell the user when reporting
  so they're aware the session bypasses permission prompts.
- If `<target-dir>/.claude/channels/discord/access.json` already exists from a
  prior run, the copy in step 4 overwrites it. Intended — re-run with different
  args to re-scope an existing target dir.
- The skill does not install `direnv` or modify the user's shell config. The
  launcher script is the only env-injection mechanism; if the user runs
  `claude` from `<target-dir>` directly without going through the launcher, the
  Discord plugin will still read the global config.
- `DISCORD_STATE_DIR` is read by the Discord plugin's `server.ts:37`. Both
  `access.json` and `.env` (bot token) are resolved relative to it.

## Examples

```
/discord-isolate ./bot-a 980061216384892991
→ Auto-detects source. Creates ./bot-a/.claude/channels/discord/ + ./bot-a/bin/claude-discord.
  Launches tmux session 'bot-a-discord' running the launcher in ./bot-a.

/discord-isolate /home/user/projects/scoped 1509455965710450699 --no-mention --session scoped
→ requireMention: false. tmux session named 'scoped'.

/discord-isolate ./test 1509461829401841704 --force
→ If tmux session 'test-discord' already exists, kill and recreate it.

/discord-isolate /tmp/bot 1509455965710450699 --source ~/.claude/channels/discord
→ Explicit source path, ignores cwd-local config even if one exists.
```
