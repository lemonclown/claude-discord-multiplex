# discord-multiplex (plugin)

Plugin entry point for the `claude-discord-multiplex` marketplace. See the [repository README](../../README.md) for setup, architecture, and limitations.

Access policy schema (unchanged from upstream): [ACCESS.md](./ACCESS.md).

Skill commands available from this plugin:
- `/discord-multiplex:configure` — write bot token, review policy.
- `/discord-multiplex:access` — manage allowlists, pair users, set policy.

For the bot-creation walkthrough (Discord Developer Portal, intents, permissions, invite URL), follow the [upstream plugin's README](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/discord) — the bot setup itself is identical; only the channel-multiplexing internals differ in this fork.
