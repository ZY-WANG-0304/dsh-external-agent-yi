/**
 * Standalone third-party ExternalAgentDriver v1 for `yi-agent` (`yi-agent app-server`).
 *
 * Demonstrates the zero-`@deepseek-ai/*` third-party driver contract:
 *   - Zero `@deepseek-ai/*` imports and zero hard npm dependencies!
 *   - Uses Node built-ins + `ctx.externalAgents.runtimeKit` passed at runtime.
 *   - Speaks `yi-agent app-server` JSON-RPC 2.0 over stdio JSONL:
 *       - `initialize`, `model/list` (plus fast warm-start read of `~/.yi-agent/models.json`)
 *       - `thread/start`, `thread/resume`, `thread/setModel`, `thread/setPermissionMode`,
 *         `thread/setReasoningEffort`
 *       - `turn/start` (text + image/file inputs), `turn/interject` (live steer), `turn/interrupt`
 *       - `item/toolCall/requestApproval` reverse requests bridged to DSH native approvals
 *       - `item/started`, `item/delta`, `item/completed`, `thread/reasoningDelta`,
 *         `thread/tokenUsage/updated`, `thread/notice`, `turn/retry`, `turn/completed`
 */

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// `yi-agent` 的七档推理强度（`REASONING_TIERS`，无 caps 的模型回落到这份顺序）。
const DEFAULT_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// 本次适配验收过的 yi-agent 版本；低于它只提示一次，不阻塞（协议面未变）。
const TESTED_YI_VERSION = '0.1.21';
const MIN_YI_VERSION = [0, 1, 20];
// yi-agent broadcasts `turn/completed` *before* it appends the turn to its store
// (`server/turn/persist.rs`: "广播发生在落盘之前"). The host tears the app-server
// down as soon as `done` settles, so resolving instantly could SIGTERM the process
// mid-append and drop the final assistant message from the persisted conversation
// (which later `thread/resume` and session import would then miss). A short settle
// window keeps the write durable; measured window is single-digit ms.
export const TURN_SETTLE_GRACE_MS = 120;
const YI_PLAN_DIRECTIVE =
  'Plan mode is active. Inspect the workspace and produce a clear, actionable implementation plan without modifying files or executing mutating commands. Wait for the user to disable Plan mode before making changes.';

const YI_READONLY_TOOLS = new Set([
  'read',
  'read_file',
  'read_document',
  'view',
  'view_image',
  'glob',
  'grep',
  'find',
  'ls',
  'list_dir',
  'process_list',
  'process_read',
  'search',
  'web_fetch',
  'web_search',
  'skill',
]);

function loadOfficialYiIconUrl() {
  const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const candidates = [join(pkgDir, 'icon-64.png'), join(pkgDir, 'icon.png')];
  for (const iconPath of candidates) {
    if (!existsSync(iconPath)) continue;
    try {
      const base64 = readFileSync(iconPath).toString('base64');
      return `data:image/png;base64,${base64}`;
    } catch {
      // fall through
    }
  }
  return undefined;
}

// Official Yi Agent product icon (sourced from yi-agent/desktop/src-tauri/icons/128x128.png)
// passed directly as a `data:image/png;base64,...` `ui.iconUrl`.
export const YI_AGENT_ICON_URL = loadOfficialYiIconUrl();
export const YI_AGENT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="none">' +
  '<rect x="1.25" y="1.25" width="13.5" height="13.5" rx="3.5" fill="#0F766E"/>' +
  '<path d="M4.6 4.5 8 8.35 11.4 4.5M8 8.35V12" stroke="#FFFFFF" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

function fallbackSearchPaths(env = process.env) {
  const candidates = [
    ...(env.PATH || '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  return [...new Set(candidates.filter((dir) => dir && isAbsolute(dir)))];
}

function fallbackFindBinaryExecutable(binaryName, explicitPath, env = process.env) {
  if (typeof explicitPath === 'string' && explicitPath.length > 0) {
    try {
      accessSync(explicitPath, constants.X_OK);
      if (statSync(explicitPath).isFile()) return explicitPath;
    } catch {
      return undefined;
    }
  }
  for (const dir of fallbackSearchPaths(env)) {
    const candidate = join(dir, binaryName);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

function fallbackStopProcess(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, 'SIGTERM');
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

function inferActivityKind(toolName) {
  const lower = String(toolName || '').toLowerCase();
  if (/^(bash|shell|execute|terminal|command|run_command)$/.test(lower)) return 'command';
  if (/^(read|read_file|read_document|view_image|edit|edit_file|write|write_file|apply_patch|patch|delete|move|glob|grep|ls|list_dir)$/.test(lower)) {
    return 'file';
  }
  if (/^(agent|subagent|delegate|spawn_agent|ask_lead)$/.test(lower)) return 'agent';
  if (/^(plan|todo|update_plan)$/.test(lower)) return 'plan';
  return 'tool';
}

function isTrustworthyChannelCap(cap) {
  return Boolean(cap && typeof cap === 'object' && cap.error == null && Array.isArray(cap.supported));
}

function resolveEffectiveChannel(entry) {
  const provider = typeof entry?.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
  if (provider === 'anthropic') return 'anthropic';
  const apiStyle = typeof entry?.api_style === 'string' ? entry.api_style.trim().toLowerCase() : '';
  if (apiStyle === 'chat') return 'chat';
  if (apiStyle === 'responses') return 'responses';
  const caps = entry?.reasoning_capabilities;
  if (caps && typeof caps === 'object' && isTrustworthyChannelCap(caps.chat) && !isTrustworthyChannelCap(caps.responses)) {
    return 'chat';
  }
  return 'responses';
}

export function extractEffortList(entry) {
  const caps = entry?.reasoning_capabilities;
  if (!caps || typeof caps !== 'object') return undefined;
  const cap = caps[resolveEffectiveChannel(entry)];
  if (!cap || typeof cap !== 'object' || cap.error != null || !Array.isArray(cap.supported)) {
    return undefined;
  }
  const candidates = [];
  for (const level of cap.supported) {
    if (typeof level === 'string' && level && !candidates.includes(level)) {
      candidates.push(level);
    }
  }
  return candidates;
}

function normalizeCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = typeof entry.name === 'string' && entry.name.trim()
    ? entry.name.trim()
    : typeof entry.model === 'string' && entry.model.trim()
      ? entry.model.trim()
      : '';
  if (!id) return null;
  const contextWindow =
    typeof entry.context_length === 'number' && Number.isFinite(entry.context_length) && entry.context_length > 0
      ? Math.floor(entry.context_length)
      : undefined;
  const reasoningEfforts = extractEffortList(entry);
  return {
    id,
    name: id,
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    inputModalities: ['text', 'image'],
    ...(contextWindow ? { contextWindow } : {}),
  };
}

/**
 * Resolve the yi-agent instance root the same way the CLI does:
 * `YI_AGENT_HOME` (normalized to end in `.yi-agent`) wins over `$HOME/.yi-agent`.
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveYiHome(env = process.env) {
  const raw = typeof env.YI_AGENT_HOME === 'string' ? env.YI_AGENT_HOME.trim() : '';
  if (!raw) return join(homedir(), '.yi-agent');
  // `resolve` normalizes a trailing separator, so `/x/.yi-agent/` stays itself
  // instead of becoming `/x/.yi-agent/.yi-agent`.
  const normalized = resolve(raw);
  return normalized.endsWith('.yi-agent') ? normalized : join(normalized, '.yi-agent');
}

/**
 * Synchronously read `<instance home>/models.json` so models appear immediately on startup
 * before `yi-agent app-server`'s live `model/list` probe finishes.
 * @param {string} [modelsPath]
 */
export function readYiModelsCatalog(modelsPath) {
  try {
    const filePath = modelsPath || join(resolveYiHome(), 'models.json');
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed?.models)) return [];
    const defaultModel = typeof parsed.default_model === 'string' ? parsed.default_model.trim() : '';
    const mapped = parsed.models.map(normalizeCatalogEntry).filter(Boolean);
    if (defaultModel) {
      mapped.sort((a, b) => (a.id === defaultModel ? -1 : b.id === defaultModel ? 1 : 0));
    }
    return mapped;
  } catch {
    return [];
  }
}

/**
 * Probe `yi-agent app-server` over stdio for the live model catalog via `model/list`.
 * @param {() => string | undefined} resolveBinary
 * @param {(models: any[]) => void} onUpdate
 * @param {(() => void) | undefined} onDone
 * @param {((version: string) => void) | undefined} [onServerVersion]
 */
function probeYiModels(resolveBinary, onUpdate, onDone, runtimeKit, modelsPath, onServerVersion) {
  const getSearchPaths = runtimeKit?.searchPaths || fallbackSearchPaths;
  const killProcess = runtimeKit?.stopProcess || fallbackStopProcess;
  const binary = resolveBinary();
  if (!binary) {
    onDone?.();
    return () => {};
  }
  const child = spawn(binary, ['app-server'], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: { ...process.env, PATH: getSearchPaths().join(delimiter) },
  });
  const lines = createInterface({ input: child.stdout });
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onDone?.();
  };
  const stop = () => {
    clearTimeout(timer);
    lines.close();
    killProcess(child);
  };
  const timer = setTimeout(stop, 10000);
  timer.unref?.();

  const writeLine = (value) => {
    if (child.stdin.writable) {
      try {
        child.stdin.write(JSON.stringify(value) + '\n');
      } catch {}
    }
  };
  child.on('error', () => {
    stop();
    finish();
  });
  child.stdin.on('error', stop);
  child.stderr.resume();
  child.once('close', () => {
    clearTimeout(timer);
    lines.close();
    finish();
  });

  lines.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id === 1 && msg.result) {
      const version = msg.result?.serverInfo?.version;
      if (typeof version === 'string' && version.trim()) onServerVersion?.(version.trim());
      writeLine({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} });
      return;
    }
    if (msg.id === 2) {
      const rawModels = Array.isArray(msg.result?.models) ? msg.result.models : [];
      const defaultModel =
        typeof msg.result?.default_model === 'string' ? msg.result.default_model.trim() : '';
      const fallbackContextWindows = new Map(
        readYiModelsCatalog(modelsPath)
          .filter((item) => typeof item.contextWindow === 'number' && item.contextWindow > 0)
          .map((item) => [item.id, item.contextWindow]),
      );
      const entries = rawModels
        .map(normalizeCatalogEntry)
        .filter(Boolean)
        .map((entry) => {
          if (entry.contextWindow) return entry;
          const fallbackWindow = fallbackContextWindows.get(entry.id);
          return fallbackWindow ? { ...entry, contextWindow: fallbackWindow } : entry;
        });
      if (entries.length > 0) {
        if (defaultModel) {
          entries.sort((a, b) => (a.id === defaultModel ? -1 : b.id === defaultModel ? 1 : 0));
        }
        onUpdate(entries);
      }
      stop();
    }
  });

  writeLine({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'dsh-external-agent-yi', version: '0.1.0' } },
  });

  return stop;
}

/**
 * Build `turn/start` or `turn/interject` input blocks from text and DSH attachment entries.
 * @param {string} text
 * @param {Array<string | { path: string; mediaType?: string; name?: string }>} [attachments]
 */
export function buildYiInputBlocks(text, attachments = []) {
  const blocks = [];
  const imageBlocks = [];
  const fallbackNotes = [];

  for (const item of attachments || []) {
    const filePath = typeof item === 'string' ? item : item?.path;
    if (!filePath || typeof filePath !== 'string') continue;
    const mediaType = typeof item === 'object' ? item?.mediaType : undefined;
    const name = typeof item === 'object' ? item?.name : undefined;
    const isSupportedImage =
      (typeof mediaType === 'string' && /^image\/(?:png|jpe?g|webp|gif)$/i.test(mediaType)) ||
      /\.(?:png|jpe?g|webp|gif)$/i.test(name || filePath);
    if (isSupportedImage) {
      imageBlocks.push({ type: 'image', path: filePath });
    } else {
      fallbackNotes.push(`[Attachment: ${name || filePath} at ${filePath}]`);
    }
  }

  const combinedText =
    fallbackNotes.length > 0
      ? `${fallbackNotes.join('\n')}${text ? `\n\n${text}` : ''}`
      : text;

  if (combinedText) {
    blocks.push({ type: 'text', text: combinedText });
  }
  blocks.push(...imageBlocks);
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' });
  }
  return blocks;
}

/**
 * Format a concise human-readable summary for a `yi-agent` tool invocation.
 * @param {string} toolName
 * @param {any} toolInput
 */
function summarizeToolCall(toolName, toolInput) {
  if (toolInput && typeof toolInput === 'object') {
    for (const key of ['command', 'cmd', 'path', 'file_path', 'pattern', 'query', 'url', 'objective']) {
      if (typeof toolInput[key] === 'string' && toolInput[key].trim()) {
        return toolInput[key].trim().slice(0, 300);
      }
    }
  }
  return toolName;
}

/**
 * Build CLI arguments for spawning `yi-agent app-server` for a single DSH turn.
 * @param {{ cwd?: string; permission?: string; planMode?: boolean; systemPromptAppend?: string }} input
 */
export function buildYiSpawnArgs(input) {
  const isPlanMode = Boolean(input.planMode);
  const isFull = !isPlanMode && input.permission === 'full';
  const sandbox = isPlanMode || input.permission === 'readOnly'
    ? 'read-only'
    : isFull
      ? 'danger-full-access'
      : 'workspace-write';

  const args = ['--sandbox', sandbox];
  if (input.cwd) {
    args.push('--workdir', input.cwd);
  }
  if (isFull) {
    args.push('--yolo');
  }
  const systemAppendParts = [];
  if (typeof input.systemPromptAppend === 'string' && input.systemPromptAppend.trim()) {
    systemAppendParts.push(input.systemPromptAppend.trim());
  }
  if (isPlanMode) {
    systemAppendParts.push(YI_PLAN_DIRECTIVE);
  }
  if (systemAppendParts.length > 0) {
    args.push('--system-prompt', systemAppendParts.join('\n\n'));
  }
  args.push('app-server');
  return args;
}

function parseYiVersion(value) {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || '').trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isOlderYiVersion(value, minimum) {
  const parsed = parseYiVersion(value);
  if (!parsed) return false;
  for (let index = 0; index < minimum.length; index += 1) {
    if (parsed[index] !== minimum[index]) return parsed[index] < minimum[index];
  }
  return false;
}

function turnErrorMessage(params) {
  const raw = params?.error;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object') {
    if (typeof raw.message === 'string' && raw.message.trim()) return raw.message.trim();
    try {
      return JSON.stringify(raw);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Turn a spawn/RPC failure into something a user can act on, without swallowing
 * aborts (the host must still see AbortError for a stopped turn).
 *
 * Deliberately narrow: yi-agent prefixes *all* of its stderr with `[app-server]`,
 * so a bare "app-server" match would relabel every CLI crash as "not installed".
 * @param {unknown} error
 * @param {{ cwd?: string }} [context]
 */
export function describeYiLaunchError(error, context = {}) {
  if (error && typeof error === 'object' && (error.name === 'AbortError' || error.__yiHinted)) return error;
  const failure = error instanceof Error ? error : new Error(String(error ?? ''));
  const message = failure.message;
  const settingsHint = 'set the binary path in Settings -> External Agents';
  const alreadyExplained = message.includes(settingsHint) || message.includes('working directory');
  let hint = '';
  if (!alreadyExplained && (failure.code === 'ENOENT' || /^spawn .*ENOENT/.test(message))) {
    const cwd = typeof context.cwd === 'string' ? context.cwd : '';
    hint = cwd && !existsSync(cwd)
      ? `the working directory ${cwd} no longer exists; reopen the workspace before running Yi Agent`
      : `yi-agent is not installed or not on PATH; ${settingsHint}`;
  } else if (
    !alreadyExplained &&
    /unexpected argument|unrecognized subcommand|unknown command|unexpected subcommand/i.test(message)
  ) {
    hint = `yi-agent app-server is unavailable; upgrade yi-agent (tested with ${TESTED_YI_VERSION}) or ${settingsHint}`;
  }
  if (!hint) return failure;
  failure.message = `${message} (${hint})`;
  try {
    failure.__yiHinted = true;
  } catch {}
  return failure;
}

/**
 * Create the standalone third-party `ExternalAgentDriver` v1 for `yi-agent`.
 *
 * @param {{ binaryPath?: string; modelsPath?: string; runtimeKit?: any }} [options]
 */
export function createYiAgentDriver(options = {}) {
  const runtimeKit = options.runtimeKit;
  const findBinary = runtimeKit?.findBinaryExecutable || fallbackFindBinaryExecutable;
  // Mutable so `setBinaryPath` can repoint the driver from Settings -> External Agents
  // without re-registering the plugin (v0.2.0 driver contract).
  let configuredBinaryPath = typeof options.binaryPath === 'string' ? options.binaryPath.trim() : '';
  const resolveBinary = () => findBinary('yi-agent', configuredBinaryPath || undefined);
  // Reported by `initialize`; used for Settings text and a one-shot upgrade notice.
  let serverVersion = '';
  let versionNoticeSent = false;

  return {
    contractVersion: 1,
    id: 'yi-agent',
    provider: {
      id: 'local-yi-agent',
      displayName: 'Yi Agent',
    },
    ui: {
      shortLabel: 'Yi Agent',
      ...(YI_AGENT_ICON_URL ? { iconUrl: YI_AGENT_ICON_URL } : { iconSvg: YI_AGENT_ICON_SVG }),
    },
    capabilities: {
      resume: true,
      steer: true,
      // yi-agent reads `.yi-agent/mcp.json` statically and has no per-turn CLI MCP injection flag yet.
      mcpServers: false,
      reasoningEffort: true,
      // yi-agent `--system-prompt` cleanly appends a User-provided instructions section to its default prompt.
      systemPromptAppend: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text', 'image'],
    },
    defaultReasoningEfforts: DEFAULT_EFFORTS,
    defaultContextWindow: 200000,
    initialModels: readYiModelsCatalog(options.modelsPath),
    getBinaryPath: resolveBinary,
    isAvailable: () => Boolean(resolveBinary()),
    setBinaryPath(nextPath) {
      configuredBinaryPath = typeof nextPath === 'string' ? nextPath.trim() : '';
    },
    describeModel({ available }) {
      if (!available) return 'Local CLI (yi-agent — not installed or not on PATH)';
      return serverVersion ? `Local CLI (yi-agent ${serverVersion})` : 'Local CLI (yi-agent)';
    },
    discoverModels: ({ onUpdate, onDone }) =>
      probeYiModels(resolveBinary, onUpdate, onDone, runtimeKit, options.modelsPath, (version) => {
        serverVersion = version;
      }),
    startTurn(input, sink) {
      const binary = resolveBinary();
      if (!binary) {
        const done = Promise.reject(new Error('yi-agent CLI is not installed or not on PATH (set the binary path in Settings -> External Agents).'));
        done.catch(() => {});
        return { done };
      }
      const spawnJsonLine = runtimeKit?.spawnJsonLineProcess;
      if (typeof spawnJsonLine !== 'function') {
        const done = Promise.reject(
          new Error('dsh-external-agent-yi requires runtimeKit.spawnJsonLineProcess from ctx.externalAgents.runtimeKit.'),
        );
        done.catch(() => {});
        return { done };
      }

      const isPlanMode = Boolean(input.planMode);
      const isFull = !isPlanMode && input.permission === 'full';
      const args = buildYiSpawnArgs(input);

      let threadId = input.externalSessionId || '';
      let turnActive = false;
      let committed = false;
      let activeTurnId = '';
      const toolItemById = new Map();
      const activeAgentMessageIds = new Set();

      const handle = spawnJsonLine({
        binary,
        args,
        cwd: input.cwd,
        env: input.env,
        signal: input.signal,
        async onMessage(msg, helpers) {
          // Reverse RPC: tool approval request from yi-agent app-server
          if (msg.method === 'item/toolCall/requestApproval' && msg.id !== undefined) {
            const params = msg.params || {};
            const toolName = String(params.tool_name || 'tool');
            const toolInput = params.tool_input;

            let decision = 'deny';
            if (isPlanMode) {
              decision = YI_READONLY_TOOLS.has(toolName.toLowerCase()) ? 'allow_once' : 'deny';
            } else if (isFull) {
              decision = 'allow_once';
            } else {
              const detail = summarizeToolCall(toolName, toolInput);
              const reply = await sink.request({
                kind: 'approval',
                toolName,
                reason: `Yi Agent requests permission to run ${toolName}`,
                detail: detail !== toolName ? detail : undefined,
                rawInput: toolInput,
              });
              decision = reply?.allow ? 'allow_once' : 'deny';
            }

            helpers.writeLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { decision },
            });
            return;
          }

          if (msg.method === 'turn/started') {
            if (!turnActive) return;
            const startedTurnId = msg.params?.turn_id ?? msg.params?.turnId;
            if (typeof startedTurnId === 'string' && startedTurnId) {
              activeTurnId = startedTurnId;
            }
            return;
          }

          // Streaming reasoning deltas
          if (msg.method === 'thread/reasoningDelta') {
            if (!turnActive) return;
            const text = msg.params?.text;
            if (typeof text === 'string' && text) {
              sink.emit({ type: 'reasoning_delta', text });
            }
            return;
          }

          // Item lifecycle (agentMessage / toolCall / thinking)
          if (msg.method === 'item/started') {
            if (!turnActive) return;
            const item = msg.params?.item;
            if (!item || typeof item !== 'object') return;
            if (item.type === 'agentMessage' && item.id) {
              activeAgentMessageIds.add(String(item.id));
              if (typeof item.text === 'string' && item.text) {
                sink.emit({ type: 'text_delta', text: item.text });
              }
              return;
            }
            if (item.type === 'toolCall') {
              const callId = String(item.call_id || item.id || 'tool');
              const itemId = String(item.id || callId);
              const toolName = String(item.name || 'tool');
              const toolInput = item.input && typeof item.input === 'object' ? item.input : {};
              toolItemById.set(itemId, { callId, toolName, toolInput, output: '' });
              sink.emit({
                type: 'activity',
                activity: {
                  id: callId,
                  kind: inferActivityKind(toolName),
                  toolName,
                  arguments: toolInput,
                  text: summarizeToolCall(toolName, toolInput),
                  activityStatus: 'running',
                },
              });
            }
            return;
          }

          if (msg.method === 'item/delta') {
            if (!turnActive) return;
            const itemId = String(msg.params?.item_id || '');
            const delta = msg.params?.delta;
            if (typeof delta !== 'string' || !delta) return;
            if (toolItemById.has(itemId)) {
              const entry = toolItemById.get(itemId);
              entry.output = (entry.output + delta).slice(-8000);
              sink.emit({
                type: 'activity',
                activity: {
                  id: entry.callId,
                  kind: inferActivityKind(entry.toolName),
                  toolName: entry.toolName,
                  activityStatus: 'running',
                  detail: entry.output,
                },
              });
              return;
            }
            if (activeAgentMessageIds.size === 0 || activeAgentMessageIds.has(itemId)) {
              sink.emit({ type: 'text_delta', text: delta });
            }
            return;
          }

          if (msg.method === 'item/completed') {
            if (!turnActive) return;
            const item = msg.params?.item;
            if (!item || typeof item !== 'object') return;
            if (item.type === 'agentMessage' && item.id) {
              activeAgentMessageIds.delete(String(item.id));
              return;
            }
            if (item.type === 'toolCall') {
              const callId = String(item.call_id || item.id || 'tool');
              const itemId = String(item.id || callId);
              const tracked = toolItemById.get(itemId);
              toolItemById.delete(itemId);
              const toolName = String(item.name || tracked?.toolName || 'tool');
              const statusRaw = String(item.status || 'completed').toLowerCase();
              const isError = statusRaw === 'failed' || statusRaw === 'error' || statusRaw === 'denied';
              const detail =
                typeof item.result === 'string' && item.result
                  ? item.result.slice(0, 8000)
                  : tracked?.output || undefined;
              sink.emit({
                type: 'activity',
                activity: {
                  id: callId,
                  kind: inferActivityKind(toolName),
                  toolName,
                  arguments:
                    item.input && typeof item.input === 'object'
                      ? item.input
                      : tracked?.toolInput,
                  activityStatus: isError ? 'failed' : 'completed',
                  detail,
                  isError,
                },
              });
            }
            return;
          }

          if (msg.method === 'thread/tokenUsage/updated') {
            if (!turnActive) return;
            const p = msg.params || {};
            const inputTokens = Number(p.input_tokens || 0);
            const outputTokens = Number(p.output_tokens || 0);
            const cacheRead = Number(p.cache_read_input_tokens || 0);
            const cacheWrite = Number(p.cache_creation_input_tokens || 0);
            if (inputTokens > 0 || outputTokens > 0) {
              sink.emit({
                type: 'usage',
                usage: {
                  inputTokens,
                  outputTokens,
                  cachedInputTokens: cacheRead || undefined,
                  cacheCreationInputTokens: cacheWrite || undefined,
                  totalTokens: inputTokens + outputTokens,
                },
              });
            }
            return;
          }

          if (msg.method === 'thread/notice') {
            if (!turnActive) return;
            const text = msg.params?.text;
            if (typeof text === 'string' && text.trim()) {
              sink.emit({ type: 'notice', text: text.trim() });
            }
            return;
          }

          if (msg.method === 'turn/retry') {
            if (!turnActive) return;
            const p = msg.params || {};
            sink.emit({
              type: 'notice',
              text: `Yi Agent retrying (${p.attempt ?? '?'}/${p.max ?? '?'}): ${p.cause || 'transient error'}`,
            });
            return;
          }

          if (msg.method === 'turn/completed') {
            if (!turnActive) return;
            const completedTurnId = msg.params?.turn_id ?? msg.params?.turnId;
            if (activeTurnId && typeof completedTurnId === 'string' && completedTurnId && completedTurnId !== activeTurnId) {
              return;
            }
            turnActive = false;
            activeTurnId = '';
            const status = String(msg.params?.status || '').toLowerCase();
            const detail = turnErrorMessage(msg.params);
            if (status === 'failed' || status === 'error') {
              helpers.fail(new Error(detail || 'Yi Agent turn failed'));
              return;
            }
            if (status === 'interrupted' || status === 'cancelled') {
              helpers.fail(new DOMException(detail || 'Yi Agent turn interrupted', 'AbortError'));
              return;
            }
            // yi-agent broadcasts the completion before it appends the turn, and the host
            // kills the process the moment `done` settles. Latch the outcome, then give
            // the store a moment; a teardown in that window must not turn a completed
            // turn into a failure.
            committed = true;
            const timer = setTimeout(() => helpers.complete(), TURN_SETTLE_GRACE_MS);
            timer.unref?.();
          }
        },
      });

      const boot = async () => {
        const initResult = await handle.rpc('initialize', {
          clientInfo: { name: 'dsh-external-agent-yi', version: '0.1.0' },
        });
        const reportedVersion = initResult?.serverInfo?.version;
        if (typeof reportedVersion === 'string' && reportedVersion.trim()) {
          serverVersion = reportedVersion.trim();
          if (!versionNoticeSent && isOlderYiVersion(serverVersion, MIN_YI_VERSION)) {
            versionNoticeSent = true;
            sink.emit({
              type: 'notice',
              text: `Yi Agent ${serverVersion} is older than the tested ${TESTED_YI_VERSION}; upgrade yi-agent if a feature is missing.`,
            });
          }
        }

        let resumed = false;
        if (input.externalSessionId) {
          try {
            const resumedThread = await handle.rpc('thread/resume', {
              threadId: input.externalSessionId,
            });
            threadId = resumedThread?.thread_id || input.externalSessionId;
            resumed = true;
          } catch {
            resumed = false;
          }
        }

        if (!resumed) {
          const started = await handle.rpc('thread/start', {
            cwd: input.cwd,
            ...(input.model ? { modelRef: input.model } : {}),
          });
          threadId = started?.thread_id || started?.threadId || '';
          if (!threadId) {
            throw new Error('yi-agent app-server thread/start did not return thread_id');
          }
        } else if (input.model) {
          try {
            await handle.rpc('thread/setModel', { threadId, name: input.model });
          } catch {
            // If modelRef doesn't match a named catalog entry, keep existing thread model.
          }
        }

        await handle.rpc('thread/setPermissionMode', {
          threadId,
          mode: isFull ? 'yolo' : 'normal',
        });

        if (input.reasoningEffort) {
          try {
            await handle.rpc('thread/setReasoningEffort', {
              threadId,
              effort: input.reasoningEffort,
            });
          } catch {
            // Some models do not support every effort tier; degrade gracefully.
          }
        }

        sink.emit({ type: 'session_bound', sessionId: threadId });
        turnActive = true;
        const startedTurn = await handle.rpc('turn/start', {
          threadId,
          input: buildYiInputBlocks(input.prompt, input.attachments),
        });
        const returnedTurnId = startedTurn?.turn_id ?? startedTurn?.turnId;
        if (typeof returnedTurnId === 'string' && returnedTurnId && !activeTurnId) {
          activeTurnId = returnedTurnId;
        }
      };

      boot().catch((error) => handle.fail(error));

      const done = handle.done.then(
        () => undefined,
        (error) => {
          // A completion already reached us; the CLI/store may still be flushing when the
          // host tears it down, and that must not be reported as a failed turn.
          if (committed) return undefined;
          throw describeYiLaunchError(error, { cwd: input.cwd });
        },
      );

      return {
        done,
        async steer(text, attachments) {
          if (!turnActive || !threadId) return false;
          if ((Array.isArray(attachments) && attachments.length > 0) || !String(text || '').trim()) {
            return false;
          }
          try {
            await handle.rpc('turn/interject', {
              threadId,
              input: [{ type: 'text', text: String(text) }],
            });
            return true;
          } catch {
            return false;
          }
        },
      };
    },
  };
}
