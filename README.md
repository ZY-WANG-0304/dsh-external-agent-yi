# dsh-external-agent-yi

Standalone third-party DeepSeek Harness (`DSH >= 0.2.2-rc.3`) external coding agent driver plugin for **`yi-agent`** (`yi-agent app-server`).

Built strictly against the public `dsh-external-agents` third-party contract:
- **Zero `@deepseek-ai/*` and zero external npm imports** — only Node.js built-ins + `ctx.externalAgents.runtimeKit` provided by the core registry at runtime
- **Single dependency hook**: `export const inject = ['externalAgents']`
- **Official engine & plugin icon**: declared via `driver.ui.iconUrl` (base64 PNG data URI) + `package.json` `"icon": "./icon.png"` and automatically discovered by the shared engine switcher UI (`GET /api/dsh-external-agents/drivers`)
- **Full turn features**: warm-start model catalog (`$YI_AGENT_HOME/models.json` or `~/.yi-agent/models.json`) + live `model/list` probing, reasoning effort tiers, streaming text & reasoning, tool activity timeline, native DSH approval bridging (`item/toolCall/requestApproval`), image attachments, `readOnly` / `default` / `full` permissions, Plan mode read-only guard, and live mid-turn steering (`turn/interject`)
- **Capability negotiation**: declares `mcpServers: false` (since `yi-agent` loads static `.yi-agent/mcp.json`) and `systemPromptAppend: true` (via `--system-prompt`), letting `dsh-external-host-bridge` automatically skip spinning up an unused MCP socket while still injecting `<dsh-host-environment>`
- **Live binary path**: implements `setBinaryPath`, so **Settings → External Agents** can repoint the driver at another `yi-agent` build without restarting Harness; `describeModel` reports the version the CLI actually reports (`initialize → serverInfo.version`)

## Requirements

- DeepSeek Harness `>= 0.2.2-rc.3` with `dsh-external-agents >= 0.2.0` (the settings page, reply badges, per-session bridge controls and session import arrive with 0.2.0).
- `yi-agent >= 0.1.20` on `PATH` (verified against **0.1.21**). If the CLI is missing or too old for `app-server`, the driver says so and points at the Settings path field instead of surfacing a raw RPC error.

## Import existing Yi sessions into Harness

With the external-agents bundle's **Import External Sessions** subplugin enabled, open **More → Import external sessions** in the sidebar’s main navigation and select **Yi Agent**, the source workspaces, and the sessions to import. The adapter reads messages, reasoning, and tool calls through the local Yi app-server from regular sessions in registered workspaces (lead threads and driver-owned cards are skipped). Imported sessions automatically select Yi Agent and bind to the original thread for direct resume in Harness.

The adapter implements both importer contracts: the streaming `scan({ signal, emit })` path used by `dsh-external-agents >= 0.2.0` for large sources, and the `listProjects` / `listSessions` / `readSession` fallback. `listSessions` returns one stable page (no index-based cursor), the `workspace/list` answer is cached for the dialog lifetime, and long conversations are read through `thread/readItems` pages (`limit` + `beforeItemId`) instead of one giant frame.

## Development

```bash
npm test   # node --test: driver contract, model discovery, approvals, importer paging
```

`tests/dsh-integration.test.mjs` additionally boots a real Harness profile and is meant to run inside one; the unit suites need no Harness installation.
