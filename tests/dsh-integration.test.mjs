import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPromptRegistry from '@deepseek-ai/dsh-system-prompt';
import ToolRegistry from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import ApprovalService from '@deepseek-ai/dsh-user-approval';
import ExternalHostBridgeService from 'dsh-external-host-bridge';
import HybridAgentLoop, { readCliBinding } from 'dsh-hybrid-agent-loop';
import * as YiAgentPlugin from '../src/index.mjs';

class MockNativeLlmAdapter extends LlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: 'Mock Native' };
  }
  async listModels(provider) {
    return [{ provider, id: 'mock-native-1', name: 'Mock Native 1' }];
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 64000 } };
  }
  async *stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'Native reply.' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Native reply.' } };
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

function userTextMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

function createFakeYiBinary(dir) {
  const scriptPath = join(dir, 'fake-yi-agent.mjs');
  const logPath = join(dir, 'rpc-log.jsonl');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
appendFileSync(logPath, JSON.stringify({ event: 'spawn', args }) + '\\n');

const rl = createInterface({ input: process.stdin });
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n');

let activeThread = '';
let waitingApproval = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ event: 'rx', msg }) + '\\n');

  if (!msg.method && msg.id === 'perm-1' && waitingApproval) {
    const resolve = waitingApproval;
    waitingApproval = null;
    resolve(msg.result);
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'fake-yi', version: '0.1.20' } } });
    return;
  }
  if (msg.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        default_model: 'yi/deepseek-reasoner',
        models: [
          {
            name: 'yi/deepseek-reasoner',
            model: 'deepseek-reasoner',
            context_length: 512000,
            reasoning_capabilities: { responses: { supported: ['low', 'medium', 'high'] } },
          },
          {
            name: 'yi/sonnet',
            model: 'sonnet',
            context_length: 200000,
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'thread/start') {
    activeThread = 'yi-thread-dsh-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { thread_id: activeThread, cwd: msg.params?.cwd, model: msg.params?.modelRef || 'yi/deepseek-reasoner', permission_mode: 'normal' } });
    return;
  }
  if (msg.method === 'thread/resume') {
    activeThread = msg.params?.threadId || 'yi-thread-dsh-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { thread_id: activeThread, permission_mode: 'normal' } });
    return;
  }
  if (msg.method === 'thread/setModel' || msg.method === 'thread/setPermissionMode' || msg.method === 'thread/setReasoningEffort') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn_id: 'turn-1' } });
    (async () => {
      send({ jsonrpc: '2.0', method: 'thread/reasoningDelta', params: { thread_id: activeThread, text: 'Planning via Yi Agent...', kind: 'Summary' } });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          thread_id: activeThread,
          item: { type: 'toolCall', id: 'tc-1', call_id: 'call-1', name: 'bash', input: { command: 'ls -la' }, status: 'running' },
        },
      });
      const decision = await new Promise((resolve) => {
        waitingApproval = resolve;
        send({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'item/toolCall/requestApproval',
          params: { thread_id: activeThread, turn_id: 'turn-1', request_id: 1, tool_name: 'bash', tool_input: { command: 'ls -la' }, prefix_suggestion: 'ls', kind: 'Normal' },
        });
      });
      const allowed = decision?.decision === 'allow_once';
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          thread_id: activeThread,
          item: {
            type: 'toolCall',
            id: 'tc-1',
            call_id: 'call-1',
            name: 'bash',
            input: { command: 'ls -la' },
            status: allowed ? 'completed' : 'failed',
            result: allowed ? 'README.md' : 'denied',
          },
        },
      });
      send({ jsonrpc: '2.0', method: 'item/started', params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'msg-1', text: '' } } });
      send({ jsonrpc: '2.0', method: 'item/delta', params: { thread_id: activeThread, item_id: 'msg-1', delta: allowed ? 'Yi Agent completed the task.' : 'Action denied.' } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'msg-1', text: allowed ? 'Yi Agent completed the task.' : 'Action denied.' } } });
      send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { thread_id: activeThread, model: 'yi/deepseek-reasoner', input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 10 } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { thread_id: activeThread, turn_id: 'turn-1', status: 'completed' } });
    })();
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return { scriptPath, logPath };
}

async function bootDshRuntime(workspaceDir, sessionsDir) {
  const ctx = new Context();
  const connectionRoutes = new Map();
  ctx.provide('connection');
  ctx.set('connection', {
    fetch: {
      register(route) {
        connectionRoutes.set(route.path, route.fetch);
        return () => connectionRoutes.delete(route.path);
      },
    },
  });

  const fibers = [
    ctx.plugin(SessionStore),
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(JsonlPersistence, { root: sessionsDir }),
    ctx.plugin(LlmRuntime),
    ctx.plugin(SystemPromptRegistry, { personaPrefix: 'Test Harness' }),
    ctx.plugin(ToolRegistry),
    ctx.plugin(NativeToolExecutor),
    ctx.plugin(AgentRegistry),
    ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }),
    ctx.plugin(ApprovalService, { policy: 'ask' }),
    ctx.plugin(ExternalHostBridgeService, { enabled: true }),
    ctx.plugin(HybridAgentLoop, { agents: [] }),
  ];
  for (const fiber of fibers) {
    await fiber.await();
  }
  ctx.llm.registerAdapter(['mock-native'], new MockNativeLlmAdapter());
  return { ctx, connectionRoutes };
}

test('third-party dsh-external-agent-yi integrates cleanly with DSH 0.2.2-rc.3 runtime, V4 JSONL persistence, and hot unload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-yi-it-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const { scriptPath, logPath } = createFakeYiBinary(root);
  const previousConfigPath = process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
  process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = join(root, 'external-agents.json');
  const { ctx, connectionRoutes } = await bootDshRuntime(workspaceDir, sessionsDir);

  const driverEvents = [];
  ctx.on('external-agent/driver-changed', (ev) => driverEvents.push(ev));

  // Register a host tool (e.g. plugin_manager) to prove host-bridge skips MCP socket when mcpServers: false
  // while still injecting <dsh-host-environment> through --system-prompt.
  ctx.tools.register({
    name: 'plugin_manager',
    description: 'Manage DSH plugins',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, out) => [{ type: 'text', text: out.text }],
    },
    execute: async () => ({ text: 'plugins' }),
  });

  try {
    const yiFiber = ctx.plugin(YiAgentPlugin, {
      binaryPath: scriptPath,
      modelsPath: join(root, 'missing-models.json'),
      discoverOnStart: true,
      exposeUnavailable: false,
    });
    await yiFiber.await();

    // Wait briefly for async discoverModels (`yi-agent app-server` model/list) to populate
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const models = await ctx.llm.listModels('local-yi-agent');
      if (models.some((m) => m.id === 'yi/deepseek-reasoner')) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    // 1. Verify driver registry & HTTP discovery endpoint
    const registered = ctx.externalAgents.listDrivers();
    const yiEntry = registered.find((d) => d.id === 'yi-agent');
    assert.ok(yiEntry, 'yi-agent driver should be registered');
    assert.equal(yiEntry.providerId, 'local-yi-agent');
    assert.equal(yiEntry.capabilities.mcpServers, false);
    assert.equal(yiEntry.capabilities.systemPromptAppend, true);
    assert.equal(yiEntry.capabilities.steer, true);
    assert.equal(yiEntry.binaryPath, scriptPath);
    assert.ok(yiEntry.iconUrl?.startsWith('data:image/png;base64,'));
    assert.equal(typeof ctx.externalAgents.runtimeKit?.spawnJsonLineProcess, 'function');

    const driversHandler = connectionRoutes.get('/api/dsh-external-agents/drivers');
    assert.ok(driversHandler, '/api/dsh-external-agents/drivers route should exist');
    const httpPayload = await driversHandler({ method: 'GET' });
    const body = httpPayload instanceof Response ? await httpPayload.json() : httpPayload;
    const httpYi = body.drivers.find((d) => d.id === 'yi-agent');
    assert.ok(httpYi, 'HTTP /drivers payload should include yi-agent');
    assert.equal(httpYi.shortLabel, 'Yi Agent');
    assert.equal(httpYi.binaryPath, scriptPath);
    assert.equal(httpYi.capabilities.mcpServers, false);
    assert.ok(httpYi.iconUrl?.startsWith('data:image/png;base64,'));

    // 1b. v0.2.0 Settings page path editing: the registry only exposes it for
    // drivers that implement `setBinaryPath`; a missing hook used to reject the
    // save with "does not support binaryPath override".
    assert.equal(httpYi.supportsBinaryPathOverride, true);
    const alternateBinary = join(root, 'fake-yi-alt.mjs');
    writeFileSync(alternateBinary, readFileSync(scriptPath));
    chmodSync(alternateBinary, 0o755);
    ctx.externalAgents.updateDriverConfig('yi-agent', { binaryPath: alternateBinary });
    const overridden = ctx.externalAgents.listDrivers().find((d) => d.id === 'yi-agent');
    assert.equal(overridden.configuredBinaryPath, alternateBinary);
    assert.equal(overridden.binaryPath, alternateBinary);
    ctx.externalAgents.updateDriverConfig('yi-agent', { binaryPath: '' });
    const reset = ctx.externalAgents.listDrivers().find((d) => d.id === 'yi-agent');
    assert.equal(reset.binaryPath, scriptPath, 'clearing the override falls back to the configured path');

    // 2. Verify native ctx.llm catalog & reasoning efforts
    const providers = ctx.llm.listProviders();
    assert.ok(providers.some((p) => p.id === 'local-yi-agent'));
    const models = await ctx.llm.listModels('local-yi-agent');
    assert.deepEqual(
      models.map((m) => m.id),
      ['yi/deepseek-reasoner', 'yi/sonnet'],
    );
    const resolved = await ctx.llm.resolveModelInfo('local-yi-agent', 'yi/deepseek-reasoner');
    assert.equal(resolved.context?.contextWindow, 512000);
    assert.deepEqual(
      resolved.reasoning?.efforts?.map((e) => e.id),
      ['low', 'medium', 'high'],
    );
    const resolvedSonnet = await ctx.llm.resolveModelInfo('local-yi-agent', 'yi/sonnet');
    assert.deepEqual(
      resolvedSonnet.reasoning?.efforts?.map((e) => e.id),
      ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      'Model without probed reasoning_capabilities should fall back to defaultReasoningEfforts',
    );

    // 3. Run a full DSH Agent turn with approval bridging & streaming frames
    const streamFrames = [];
    const approvals = [];
    ctx.on('approval/request', (request) => {
      approvals.push(request);
      request.resolve({ decision: 'allow' });
    });

    const sessionId = SessionId('yi-agent-e2e-1');
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workspaceDir },
      agentOptions: {
        provider: 'local-yi-agent',
        model: 'yi/deepseek-reasoner',
        reasoningEffort: 'medium',
      },
    });
    const { agent } = handle;
    ctx.on('agent/assistant-stream', (payload) => {
      if (payload.agent === agent) streamFrames.push(payload.frame.type);
    });

    agent.followup(userTextMessage('Inspect the workspace files.'));
    await agent.whenIdle();

    // Verify approval bridged with detail merged into reason
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].toolName, 'bash');
    assert.match(approvals[0].reason, /ls -la/);

    // Verify streaming frames fired
    assert.ok(streamFrames.includes('start'));
    assert.ok(streamFrames.includes('chunk'));
    assert.ok(streamFrames.includes('end'));

    // Verify spawn args received --system-prompt with <dsh-host-environment> (no MCP socket)
    const logLines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const turnSpawn = logLines.filter((l) => l.event === 'spawn').at(-1);
    const sysPromptIdx = turnSpawn.args.indexOf('--system-prompt');
    assert.ok(sysPromptIdx >= 0, 'yi-agent should receive <dsh-host-environment> via --system-prompt');
    assert.match(turnSpawn.args[sysPromptIdx + 1], /<dsh-host-environment>/);
    assert.doesNotMatch(turnSpawn.args[sysPromptIdx + 1], /dsh_host MCP server/i);

    // Verify durable cli-binding recorded
    const binding = readCliBinding(agent.session);
    assert.equal(binding?.engine, 'yi-agent');
    assert.equal(binding?.provider, 'local-yi-agent');
    assert.equal(binding?.externalSessionId, 'yi-thread-dsh-1');

    // 4. Reload persisted JSONL session via strict fail-closed V4 validator
    await handle.dispose();
    const resumedHandle = await ctx.agents.resume({ resumeSessionId: sessionId });
    const resumedBinding = readCliBinding(resumedHandle.agent.session);
    assert.equal(resumedBinding?.externalSessionId, 'yi-thread-dsh-1');
    await resumedHandle.dispose();

    // 5. Hot-unload the third-party plugin & verify clean deregistration
    await yiFiber.dispose();
    assert.equal(ctx.externalAgents.getDriver('yi-agent'), undefined);
    assert.equal(ctx.llm.listProviders().some((p) => p.id === 'local-yi-agent'), false);
    assert.ok(driverEvents.some((e) => e.action === 'registered' && e.driverId === 'yi-agent'));
    assert.ok(driverEvents.some((e) => e.action === 'unregistered' && e.driverId === 'yi-agent'));
  } finally {
    await ctx.fiber.dispose();
    if (previousConfigPath === undefined) delete process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
    else process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = previousConfigPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test('live local yi-agent binary discovery populates real model catalog cleanly', async (t) => {
  const yiBin = '/opt/homebrew/bin/yi-agent';
  if (!existsSync(yiBin)) {
    t.skip('local yi-agent binary not installed');
    return;
  }

  const driver = YiAgentPlugin.createYiAgentDriver({ binaryPath: yiBin });
  assert.equal(driver.isAvailable(), true);

  const updates = [];
  const stop = driver.discoverModels({
    onUpdate(models) {
      updates.push(models);
    },
  });
  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && updates.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(updates.length >= 1, 'live yi-agent app-server model/list should emit a model update');
    const liveModels = updates.at(-1);
    assert.ok(liveModels.length >= 1, 'live yi-agent should report at least 1 model');
    assert.ok(liveModels.every((m) => typeof m.id === 'string' && m.id.length > 0));
  } finally {
    stop();
  }
});
