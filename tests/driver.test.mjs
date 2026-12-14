import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  YI_AGENT_ICON_SVG,
  YI_AGENT_ICON_URL,
  buildYiInputBlocks,
  buildYiSpawnArgs,
  createYiAgentDriver,
  TURN_SETTLE_GRACE_MS,
  describeYiLaunchError,
  extractEffortList,
  readYiModelsCatalog,
  resolveYiHome,
} from '../src/driver.mjs';
import * as runtimeKit from 'dsh-external-agent-providers/runtime-kit';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');

function createFakeYiAppServer(dir) {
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
let waitingApprovalResolve = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ event: 'rx', msg }) + '\\n');

  if (!msg.method && msg.id === 'perm-1' && waitingApprovalResolve) {
    const r = waitingApprovalResolve;
    waitingApprovalResolve = null;
    r(msg.result);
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
          { name: 'yi/sonnet', model: 'sonnet' },
          {
            name: 'yi/deepseek-reasoner',
            model: 'deepseek-reasoner',
            context_length: 512000,
            reasoning_capabilities: { responses: { supported: ['low', 'medium', 'high'] } },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'thread/start') {
    activeThread = 'yi-thread-101';
    send({ jsonrpc: '2.0', id: msg.id, result: { thread_id: activeThread, cwd: msg.params?.cwd, model: msg.params?.modelRef || 'yi/deepseek-reasoner', permission_mode: 'normal' } });
    return;
  }
  if (msg.method === 'thread/resume') {
    activeThread = msg.params?.threadId || 'yi-thread-101';
    // Simulate yi-agent history replay during thread/resume (including a stale crashed turn)
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'old-msg', text: 'STALE_REPLAY' } },
    });
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: { thread_id: activeThread, input_tokens: 9999, output_tokens: 9999 },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { thread_id: activeThread, turn_id: 'crashed', status: 'failed', error: 'prior crash' },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { thread_id: activeThread, permission_mode: 'normal' } });
    return;
  }
  if (msg.method === 'thread/setModel' || msg.method === 'thread/setPermissionMode' || msg.method === 'thread/setReasoningEffort') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'turn/interject') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn_id: 'turn-1', interjection_id: 'int-1' } });
    send({ jsonrpc: '2.0', method: 'item/delta', params: { thread_id: activeThread, item_id: 'msg-1', delta: ' [steered]' } });
    return;
  }
  if (msg.method === 'turn/start') {
    const turnId = activeThread === 'yi-thread-resume' ? 'turn-2' : 'turn-1';
    send({ jsonrpc: '2.0', method: 'turn/started', params: { thread_id: activeThread, turn_id: turnId } });
    send({ jsonrpc: '2.0', id: msg.id, result: { turn_id: turnId } });
    const promptText = (msg.params?.input || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');
    const scenario = promptText.includes('PLAN_TEST')
      ? 'plan'
      : promptText.includes('EXIT_AFTER')
        ? 'exit-after'
        : promptText.includes('EXIT_MID')
          ? 'exit-mid'
          : promptText.includes('STEER_TEST')
            ? 'steer'
            : promptText.includes('RESUME_TEST')
              ? 'resume'
              : 'normal';

    if (scenario === 'exit-mid') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn_id: turnId } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { thread_id: activeThread, turn_id: turnId } });
      setTimeout(() => process.exit(3), 30);
      return;
    }

    (async () => {
      if (scenario === 'resume') {
        send({ jsonrpc: '2.0', method: 'thread/notice', params: { thread_id: activeThread, text: 'Resumed notice' } });
        // Emit a stray stale turn/completed with wrong turn_id — must be ignored
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { thread_id: activeThread, turn_id: 'old-turn', status: 'failed', error: 'stale' } });
        send({ jsonrpc: '2.0', method: 'item/started', params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'msg-2', text: '' } } });
        send({ jsonrpc: '2.0', method: 'item/delta', params: { thread_id: activeThread, item_id: 'msg-2', delta: 'Resumed reply' } });
        send({ jsonrpc: '2.0', method: 'item/completed', params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'msg-2', text: 'Resumed reply' } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { thread_id: activeThread, turn_id: turnId, status: 'completed' } });
        if (scenario === 'exit-after') setTimeout(() => process.exit(3), 20);
        return;
      }
      send({ jsonrpc: '2.0', method: 'thread/reasoningDelta', params: { thread_id: activeThread, text: 'Checking repo...', kind: 'Summary' } });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          thread_id: activeThread,
          item: { type: 'toolCall', id: 'tc-1', call_id: 'call-1', name: 'bash', input: { command: 'echo hello' }, status: 'running' },
        },
      });
      const approvalDecision = await new Promise((resolve) => {
        waitingApprovalResolve = resolve;
        send({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'item/toolCall/requestApproval',
          params: { thread_id: activeThread, turn_id: 'turn-1', request_id: 1, tool_name: 'bash', tool_input: { command: 'echo hello' }, prefix_suggestion: 'echo', kind: 'Normal' },
        });
      });
      const allowed = approvalDecision?.decision === 'allow_once';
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
            input: { command: 'echo hello' },
            status: allowed ? 'completed' : 'failed',
            result: allowed ? 'hello' : 'denied',
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'msg-1', text: '' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/delta',
        params: { thread_id: activeThread, item_id: 'msg-1', delta: allowed ? 'Approved output' : 'Denied in ' + scenario },
      });
      if (scenario === 'steer') {
        await new Promise((r) => setTimeout(r, 120));
      }
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { thread_id: activeThread, item: { type: 'agentMessage', id: 'msg-1', text: allowed ? 'Approved output' : 'Denied' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { thread_id: activeThread, model: 'yi/deepseek-reasoner', input_tokens: 42, output_tokens: 18, cache_creation_input_tokens: 0, cache_read_input_tokens: 5 },
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { thread_id: activeThread, turn_id: turnId, status: 'completed' },
      });
    })();
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return { scriptPath, logPath };
}

test('dsh-external-agent-yi has zero @deepseek-ai/* and zero external package imports across all source files', () => {
  for (const rel of ['src/index.mjs', 'src/driver.mjs']) {
    const src = readFileSync(join(pkgRoot, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(?:import|from|require)\b[^\n]*@deepseek-ai\//,
      `Third-party driver file ${rel} must not import @deepseek-ai/*`,
    );
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"](?!node:|\.)/,
      `Third-party driver file ${rel} must not hard-import external npm packages`,
    );
  }
  assert.ok(YI_AGENT_ICON_SVG.startsWith('<svg') && YI_AGENT_ICON_SVG.endsWith('</svg>'));
  assert.ok(YI_AGENT_ICON_URL?.startsWith('data:image/png;base64,'));
});

test('buildYiSpawnArgs and buildYiInputBlocks map permissions, planMode, systemPromptAppend, and images cleanly', () => {
  assert.deepEqual(
    buildYiSpawnArgs({ cwd: '/tmp/w', permission: 'readOnly', planMode: false, systemPromptAppend: '<dsh-host-environment>x</dsh-host-environment>' }),
    ['--sandbox', 'read-only', '--workdir', '/tmp/w', '--system-prompt', '<dsh-host-environment>x</dsh-host-environment>', 'app-server'],
  );
  assert.deepEqual(
    buildYiSpawnArgs({ cwd: '/tmp/w', permission: 'default', planMode: false }),
    ['--sandbox', 'workspace-write', '--workdir', '/tmp/w', 'app-server'],
  );
  assert.deepEqual(
    buildYiSpawnArgs({ cwd: '/tmp/w', permission: 'full', planMode: false }),
    ['--sandbox', 'danger-full-access', '--workdir', '/tmp/w', '--yolo', 'app-server'],
  );
  const planArgs = buildYiSpawnArgs({ cwd: '/tmp/w', permission: 'full', planMode: true, systemPromptAppend: 'HOST' });
  assert.equal(planArgs[1], 'read-only');
  assert.ok(!planArgs.includes('--yolo'));
  const spIdx = planArgs.indexOf('--system-prompt');
  assert.ok(spIdx >= 0 && planArgs[spIdx + 1].includes('HOST') && planArgs[spIdx + 1].includes('Plan mode is active'));

  const blocks = buildYiInputBlocks('Look at this', [
    { path: '/tmp/obj123', mediaType: 'image/png', name: 'shot.png' },
    { path: '/tmp/spec.pdf', mediaType: 'application/pdf', name: 'spec.pdf' },
  ]);
  assert.equal(blocks[0].type, 'text');
  assert.ok(blocks[0].text.includes('[Attachment: spec.pdf at /tmp/spec.pdf]'));
  assert.ok(blocks[0].text.includes('Look at this'));
  assert.deepEqual(blocks[1], { type: 'image', path: '/tmp/obj123' });
});

test('driver discovers models, streams events, bridges approvals, enforces planMode, and steers via turn/interject', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-driver-test-'));
  try {
    const { scriptPath, logPath } = createFakeYiAppServer(tmp);
    const modelsFile = join(tmp, 'models.json');
    writeFileSync(
      modelsFile,
      JSON.stringify({
        default_model: 'local/alpha',
        models: [
          { name: 'local/beta', model: 'beta', context_length: 128000 },
          { name: 'yi/sonnet', model: 'sonnet', context_length: 256000 },
          { name: 'local/alpha', model: 'alpha', context_length: 300000, reasoning_capabilities: { chat: { supported: ['low', 'high'] } } },
        ],
      }),
    );

    const warm = readYiModelsCatalog(modelsFile);
    assert.equal(warm[0].id, 'local/alpha');
    assert.deepEqual(warm[0].reasoningEfforts, ['low', 'high']);
    assert.equal(warm[0].contextWindow, 300000);
    const betaWarm = warm.find((m) => m.id === 'local/beta');
    assert.equal(betaWarm.reasoningEfforts, undefined, 'Unprobed model must omit reasoningEfforts so registry applies defaults');

    const driver = createYiAgentDriver({ binaryPath: scriptPath, modelsPath: modelsFile, runtimeKit });
    assert.equal(driver.contractVersion, 1);
    assert.equal(driver.getBinaryPath(), scriptPath);
    assert.equal(driver.capabilities.mcpServers, false);
    assert.equal(driver.capabilities.systemPromptAppend, true);
    assert.ok(driver.ui.iconUrl?.startsWith('data:image/png;base64,'));

    // Live discovery probe
    let doneCount = 0;
    const discovered = await new Promise((resolve) => {
      let result;
      driver.discoverModels({
        onUpdate: (models) => {
          result = models;
        },
        onDone: () => {
          doneCount += 1;
          resolve(result);
        },
      });
    });
    assert.equal(doneCount, 1);
    assert.equal(discovered[0].id, 'yi/deepseek-reasoner');
    assert.deepEqual(discovered[0].reasoningEfforts, ['low', 'medium', 'high']);
    const discoveredSonnet = discovered.find((m) => m.id === 'yi/sonnet');
    assert.equal(discoveredSonnet.contextWindow, 256000, 'model/list without context_length should merge contextWindow from models.json');
    assert.equal(discoveredSonnet.reasoningEfforts, undefined);

    // Normal turn with approval bridging + live steer
    const events = [];
    const approvalRequests = [];
    let resolveBound;
    const boundPromise = new Promise((r) => { resolveBound = r; });
    const turn = driver.startTurn(
      {
        cwd: tmp,
        model: 'yi/deepseek-reasoner',
        reasoningEffort: 'high',
        permission: 'default',
        planMode: false,
        systemPromptAppend: '<dsh-host-environment>test</dsh-host-environment>',
        prompt: 'STEER_TEST please run',
        attachments: [{ path: '/tmp/a.png', mediaType: 'image/png', name: 'a.png' }],
      },
      {
        emit(ev) {
          events.push(ev);
          if (ev.type === 'session_bound') resolveBound();
        },
        async request(req) {
          approvalRequests.push(req);
          return { kind: 'approval', allow: true };
        },
      },
    );

    // Wait until session_bound (meaning turn/start is active), then send live steer
    await boundPromise;
    const attachmentSteer = await turn.steer('with image', [{ path: '/tmp/b.png', mediaType: 'image/png' }]);
    assert.equal(attachmentSteer, false, 'turn/interject with attachments must return false to fall back to inbox');
    const emptySteer = await turn.steer('   ');
    assert.equal(emptySteer, false, 'Empty steer must return false');
    const steered = await turn.steer('Also check logs');
    await turn.done;

    assert.equal(steered, true);
    assert.equal(approvalRequests.length, 1);
    assert.equal(approvalRequests[0].toolName, 'bash');
    assert.equal(approvalRequests[0].detail, 'echo hello');
    assert.ok(events.some((e) => e.type === 'session_bound' && e.sessionId === 'yi-thread-101'));
    assert.ok(events.some((e) => e.type === 'reasoning_delta' && e.text.includes('Checking repo')));
    assert.ok(events.some((e) => e.type === 'activity' && e.activity.activityStatus === 'completed' && e.activity.detail === 'hello'));
    const combinedText = events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    assert.ok(combinedText.includes('Approved output'));
    assert.ok(combinedText.includes('[steered]'));
    assert.ok(events.some((e) => e.type === 'usage' && e.usage.inputTokens === 42 && e.usage.outputTokens === 18));

    // Plan mode automatically denies mutating `bash` without prompting user approval
    const planApprovals = [];
    const planEvents = [];
    const planTurn = driver.startTurn(
      {
        cwd: tmp,
        model: 'yi/deepseek-reasoner',
        permission: 'full',
        planMode: true,
        prompt: 'PLAN_TEST make a plan',
      },
      {
        emit(ev) { planEvents.push(ev); },
        async request(req) { planApprovals.push(req); return { kind: 'approval', allow: true }; },
      },
    );
    await planTurn.done;
    assert.equal(planApprovals.length, 0, 'Plan mode must auto-deny bash without prompting user');
    assert.ok(planEvents.some((e) => e.type === 'activity' && e.activity.isError === true));

    // Verify log captured exact spawn args and RPC sequence
    const logLines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(logLines.some((l) => l.event === 'rx' && l.msg?.method === 'turn/interject'));

    // Resumed turn must ignore thread/resume replay notifications (including stale crashed turn/completed)
    // and emit notice using `{ type: 'notice', text }`
    const resumeEvents = [];
    const resumeTurn = driver.startTurn(
      {
        cwd: tmp,
        model: 'yi/deepseek-reasoner',
        permission: 'default',
        planMode: false,
        externalSessionId: 'yi-thread-resume',
        prompt: 'RESUME_TEST continue',
      },
      {
        emit(ev) { resumeEvents.push(ev); },
        async request() { return { kind: 'approval', allow: true }; },
      },
    );
    await resumeTurn.done;
    assert.ok(!resumeEvents.some((e) => e.type === 'text_delta' && e.text.includes('STALE_REPLAY')));
    assert.ok(!resumeEvents.some((e) => e.type === 'usage' && e.usage.inputTokens === 9999));
    assert.ok(resumeEvents.some((e) => e.type === 'text_delta' && e.text === 'Resumed reply'));
    assert.ok(resumeEvents.some((e) => e.type === 'notice' && e.text === 'Resumed notice'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractEffortList matches yi-agent effective_channel and error/unknown vs explicit-empty semantics', () => {
  assert.equal(extractEffortList({ provider: 'openai' }), undefined);
  assert.equal(
    extractEffortList({
      provider: 'openai',
      reasoning_capabilities: { responses: { supported: [], error: 'HTTP 401' } },
    }),
    undefined,
  );
  assert.deepEqual(
    extractEffortList({
      provider: 'openai',
      reasoning_capabilities: { responses: { supported: [], error: null } },
    }),
    [],
  );
  assert.deepEqual(
    extractEffortList({
      provider: 'openai',
      reasoning_capabilities: {
        chat: { supported: ['low'], error: null },
        responses: { supported: ['high'], error: null },
      },
    }),
    ['high'],
  );
  assert.deepEqual(
    extractEffortList({
      provider: 'openai',
      api_style: 'chat',
      reasoning_capabilities: {
        chat: { supported: ['low'], error: null },
        responses: { supported: ['high'], error: null },
      },
    }),
    ['low'],
  );
  assert.deepEqual(
    extractEffortList({
      provider: 'openai',
      reasoning_capabilities: {
        chat: { supported: ['low'], error: null },
        responses: { supported: [], error: 'timeout' },
      },
    }),
    ['low'],
  );
  assert.equal(
    extractEffortList({
      provider: 'anthropic',
      reasoning_capabilities: {
        responses: { supported: ['high'], error: null },
      },
    }),
    undefined,
  );
  assert.deepEqual(
    extractEffortList({
      provider: 'anthropic',
      reasoning_capabilities: {
        anthropic: { supported: ['medium', 'max'], error: null },
      },
    }),
    ['medium', 'max'],
  );
});

test('discoverModels invokes onDone when the binary is missing', () => {
  const missingDriver = createYiAgentDriver({ binaryPath: '/nonexistent/yi-agent-bin', runtimeKit });
  let missingDone = 0;
  missingDriver.discoverModels({
    onUpdate: () => {
      assert.fail('onUpdate should not fire when binary is missing');
    },
    onDone: () => {
      missingDone += 1;
    },
  });
  assert.equal(missingDone, 1);
});

test('an empty model/list completes discovery without advertising the Magpie overlay', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-driver-empty-'));
  try {
    const modelsPath = join(tmp, 'models.json');
    writeFileSync(modelsPath, JSON.stringify({ default_model: 'magpie/alpha' }));
    writeFileSync(join(tmp, 'magpie.models.json'), JSON.stringify({
      models: [{ name: 'magpie/alpha' }],
    }));
    const emptyScript = join(tmp, 'empty-yi-agent.mjs');
    writeFileSync(
      emptyScript,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'model/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { models: [] } }) + '\\n');
  }
});
`,
      { mode: 0o755 },
    );
    const emptyDriver = createYiAgentDriver({ binaryPath: emptyScript, modelsPath, runtimeKit });
    assert.deepEqual(emptyDriver.initialModels, []);
    let updateCount = 0;
    let emptyDone = 0;
    await new Promise((resolve) => {
      emptyDriver.discoverModels({
        onUpdate: () => {
          updateCount += 1;
        },
        onDone: () => {
          emptyDone += 1;
          resolve();
        },
      });
    });
    assert.equal(updateCount, 0);
    assert.equal(emptyDone, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('setBinaryPath repoints the driver and describeModel reports the live server version', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-setpath-'));
  try {
    const first = join(tmp, 'yi-agent-first');
    const second = join(tmp, 'yi-agent-second');
    for (const candidate of [first, second]) {
      writeFileSync(candidate, '#!/bin/sh\nexit 1\n');
      chmodSync(candidate, 0o755);
    }
    const { scriptPath } = createFakeYiAppServer(tmp);
    const driver = createYiAgentDriver({ binaryPath: first, runtimeKit });
    assert.equal(driver.getBinaryPath(), first);
    assert.equal(typeof driver.setBinaryPath, 'function', 'v0.2.0 requires setBinaryPath for Settings path editing');
    driver.setBinaryPath(second);
    assert.equal(driver.getBinaryPath(), second);
    driver.setBinaryPath(scriptPath);
    assert.equal(driver.getBinaryPath(), scriptPath);
    assert.match(driver.describeModel({ available: true }), /yi-agent/);
    await new Promise((resolve) => {
      driver.discoverModels({ onUpdate() {}, onDone: resolve });
    });
    assert.equal(driver.describeModel({ available: true }), 'Local CLI (yi-agent 0.1.20)');
    assert.match(driver.describeModel({ available: false }), /not installed/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('readYiModelsCatalog resolves the instance home from YI_AGENT_HOME', () => {
  const previous = process.env.YI_AGENT_HOME;
  const tmp = mkdtempSync(join(tmpdir(), 'yi-home-'));
  try {
    assert.equal(resolveYiHome({}), join(homedir(), '.yi-agent'));
    assert.equal(resolveYiHome({ YI_AGENT_HOME: tmp }), join(tmp, '.yi-agent'));
    assert.equal(resolveYiHome({ YI_AGENT_HOME: join(tmp, '.yi-agent') }), join(tmp, '.yi-agent'));

    mkdirSync(join(tmp, '.yi-agent'), { recursive: true });
    writeFileSync(
      join(tmp, '.yi-agent', 'models.json'),
      JSON.stringify({ models: [{ name: 'home/model', model: 'wire-model' }] }),
    );
    process.env.YI_AGENT_HOME = tmp;
    const models = readYiModelsCatalog();
    assert.equal(models[0].id, 'home/model');
    assert.equal(models[0].name, 'home/model');
  } finally {
    if (previous === undefined) delete process.env.YI_AGENT_HOME;
    else process.env.YI_AGENT_HOME = previous;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('default reasoning efforts cover the full yi-agent tier list', () => {
  const driver = createYiAgentDriver({ runtimeKit });
  assert.deepEqual(driver.defaultReasoningEfforts, [
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);
});

test('describeYiLaunchError adds an actionable hint and preserves aborts', () => {
  const wrapped = describeYiLaunchError(new Error("unexpected argument 'app-server' found"));
  assert.match(wrapped.message, /unexpected argument/);
  assert.match(wrapped.message, /Settings -> External Agents/);
  assert.match(wrapped.message, /0\.1\.21/);

  const missing = describeYiLaunchError(new Error('spawn yi-agent ENOENT'));
  assert.match(missing.message, /not installed or not on PATH/);

  const abort = new DOMException('stopped', 'AbortError');
  assert.equal(describeYiLaunchError(abort), abort);
});


test('turn completion waits for the final persist before the process is torn down', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-settle-'));
  try {
    const { scriptPath } = createFakeYiAppServer(tmp);
    const driver = createYiAgentDriver({ binaryPath: scriptPath, runtimeKit });
    let lastEventAt = 0;
    const handle = driver.startTurn(
      {
        cwd: tmp,
        permission: 'default',
        planMode: false,
        prompt: 'SETTLE_TEST',
        model: 'yi/deepseek-reasoner',
        signal: new AbortController().signal,
      },
      {
        emit(event) {
          if (event?.type === 'text_delta' || event?.type === 'activity') lastEventAt = Date.now();
        },
        async request() {
          return { kind: 'approval', allow: true };
        },
      },
    );
    await handle.done;
    const gap = Date.now() - lastEventAt;
    // yi-agent broadcasts turn/completed before it appends the turn; the driver must
    // keep the child alive long enough for that append (regression: instant teardown
    // dropped the last assistant message ~25% of the time).
    assert.ok(gap >= 100, `turn settled only ${gap}ms after the last event; persist grace missing`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('a CLI exit after turn/completed still resolves the turn', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-exit-after-'));
  try {
    const { scriptPath } = createFakeYiAppServer(tmp);
    const driver = createYiAgentDriver({ binaryPath: scriptPath, runtimeKit });
    const handle = driver.startTurn(
      {
        cwd: tmp,
        permission: 'default',
        planMode: false,
        prompt: 'EXIT_AFTER',
        model: 'yi/deepseek-reasoner',
        signal: new AbortController().signal,
      },
      {
        emit() {},
        async request() {
          return { kind: 'approval', allow: true };
        },
      },
    );
    // The commit is latched when turn/completed arrives; the CLI dying during the
    // settle window must not be reported as a failed turn.
    await handle.done;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a CLI death before completion still fails the turn', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-exit-mid-'));
  try {
    const { scriptPath } = createFakeYiAppServer(tmp);
    const driver = createYiAgentDriver({ binaryPath: scriptPath, runtimeKit });
    const handle = driver.startTurn(
      {
        cwd: tmp,
        permission: 'default',
        planMode: false,
        prompt: 'EXIT_MID',
        model: 'yi/deepseek-reasoner',
        signal: new AbortController().signal,
      },
      { emit() {}, async request() { return { kind: 'approval', allow: true }; } },
    );
    await assert.rejects(handle.done, /exited with code 3/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('launch-error hints are narrow and idempotent', () => {
  // yi-agent prefixes every stderr line with [app-server]; that must NOT be read as
  // "the app-server subcommand is missing".
  const persistFailure = new Error('[app-server] failed to persist turn t1: database is locked');
  assert.equal(describeYiLaunchError(persistFailure), persistFailure);
  assert.doesNotMatch(persistFailure.message, /Settings -> External Agents/);

  // A missing working directory is a workspace problem, not a binary problem.
  const chdir = describeYiLaunchError(new Error('spawn /opt/homebrew/bin/yi-agent ENOENT'), {
    cwd: join(tmpdir(), 'yi-definitely-missing-workspace'),
  });
  assert.match(chdir.message, /working directory .* no longer exists/);
  assert.doesNotMatch(chdir.message, /not installed/);

  // A genuine missing binary keeps the install hint, and wrapping twice is a no-op.
  const missing = describeYiLaunchError(new Error('spawn yi-agent ENOENT'));
  assert.match(missing.message, /not installed or not on PATH/);
  const again = describeYiLaunchError(missing);
  assert.equal(again, missing);
  assert.equal(again.message.match(/Settings -> External Agents/g).length, 1);

  // The subcommand case still gets its own hint.
  const oldCli = describeYiLaunchError(new Error("unexpected argument 'app-server' found"));
  assert.match(oldCli.message, /app-server is unavailable/);
});

test('the persist grace stays above the measured requirement', () => {
  // Measured with yi-agent 0.1.21: the append lands within single-digit ms, but
  // settling immediately lost the final message in ~25% of turns. Keep a margin.
  assert.ok(TURN_SETTLE_GRACE_MS >= 50, `grace too small: ${TURN_SETTLE_GRACE_MS}ms`);
});
