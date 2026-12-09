# dsh-external-agent-yi

Standalone third-party DeepSeek Harness (`DSH >= 0.2.2-rc.3`) external coding agent driver plugin for **`yi-agent`** (`yi-agent app-server`).

Built strictly against the public `dsh-external-agents` third-party contract:
- **Zero `@deepseek-ai/*` and zero external npm imports** — only Node.js built-ins + `ctx.externalAgents.runtimeKit` provided by the core registry at runtime
- **Single dependency hook**: `export const inject = ['externalAgents']`
- **Official engine & plugin icon**: declared via `driver.ui.iconUrl` (base64 PNG data URI) + `package.json` `"icon": "./icon.png"` and automatically discovered by the shared engine switcher UI (`GET /api/dsh-external-agents/drivers`)
- **Full turn features**: warm-start model catalog (`~/.yi-agent/models.json`) + live `model/list` probing, reasoning effort tiers, streaming text & reasoning, tool activity timeline, native DSH approval bridging (`item/toolCall/requestApproval`), image attachments, `readOnly` / `default` / `full` permissions, Plan mode read-only guard, and live mid-turn steering (`turn/interject`)
- **Capability negotiation**: declares `mcpServers: false` (since `yi-agent` loads static `.yi-agent/mcp.json`) and `systemPromptAppend: true` (via `--system-prompt`), letting `dsh-external-host-bridge` automatically skip spinning up an unused MCP socket while still injecting `<dsh-host-environment>`

## Import existing Yi sessions into Harness

With the external-agents bundle's **Import External Sessions** subplugin enabled, open **More → Import external sessions** in the sidebar’s main navigation and select **Yi Agent**, the source workspaces, and the sessions to import. The adapter reads messages, reasoning, and tool calls through the local Yi app-server from regular sessions in registered workspaces. Imported sessions automatically select Yi Agent and bind to the original thread for direct resume in Harness.
