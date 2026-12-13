import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createYiAgentDriver } from '../src/driver.mjs';
import { createYiSessionImporter } from '../src/session-importer.mjs';
import * as runtimeKit from 'dsh-external-agent-providers/runtime-kit';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');

const WORKSPACE_A = '/tmp/yi-import-a';
const WORKSPACE_B = '/tmp/yi-import-b';
const LONG_ITEM_COUNT = 950;

function createFakeYiAppServer(dir) {
  const scriptPath = join(dir, 'fake-yi-agent.mjs');
  const logPath = join(dir, 'rpc-log.jsonl');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
appendFileSync(logPath, JSON.stringify({ event: 'spawn', args: process.argv.slice(2) }) + '\\n');
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n');

const WORKSPACES = [
  { path: ${JSON.stringify(WORKSPACE_A)}, exists: true, linked_to: null },
  { path: ${JSON.stringify(WORKSPACE_B)}, exists: true, linked_to: null },
  { path: '/tmp/yi-import-gone', exists: false, linked_to: null },
];

const THREADS = {
  [${JSON.stringify(WORKSPACE_A)}]: [
    { thread_id: 'thread-new', title: 'Newest', cwd: ${JSON.stringify(WORKSPACE_A)}, updated_at: 300, model_ref: 'yi/alpha' },
    { thread_id: 'thread-old', title: 'Older', cwd: ${JSON.stringify(WORKSPACE_A)}, updated_at: 100, model: 'fallback-model' },
    { thread_id: 'thread-lead', title: 'Lead', cwd: ${JSON.stringify(WORKSPACE_A)}, updated_at: 200, role: 'lead' },
    { thread_id: 'thread-card', title: 'Card', cwd: ${JSON.stringify(WORKSPACE_A)}, updated_at: 250, driver_project: '/tmp/card-project' },
    { thread_id: 'thread-long', title: 'Long', cwd: ${JSON.stringify(WORKSPACE_A)}, updated_at: 150 },
  ],
  [${JSON.stringify(WORKSPACE_B)}]: [],
};

function longItems() {
  const items = [];
  for (let i = 0; i < ${LONG_ITEM_COUNT}; i += 1) {
    items.push({ type: 'agentMessage', id: 'long-' + i, text: 'line-' + i });
  }
  return items;
}

const ITEMS = {
  'thread-new': [
    { type: 'userMessage', id: 'u1', text: 'hello' },
    { type: 'thinking', id: 't1', text: 'pondering' },
    { type: 'toolCall', id: 'tc1', call_id: 'call-1', name: 'bash', input: { command: 'ls' }, status: 'completed', result: 'a\\nb' },
    { type: 'agentMessage', id: 'a1', text: 'done' },
  ],
  'thread-long': longItems(),
  'thread-old': [],
};

function pageItems(items, params) {
  const limit = Number(params.limit ?? 0) || items.length;
  const before = typeof params.beforeItemId === 'string' ? params.beforeItemId : '';
  let start;
  let end;
  if (before) {
    const index = items.findIndex((item) => item.id === before);
    if (index < 0) return { items: [], hasOlder: false, oldestItemId: null, totalCount: items.length };
    end = index;
    start = Math.max(0, end - limit);
  } else {
    end = items.length;
    start = Math.max(0, end - limit);
  }
  const slice = items.slice(start, end);
  return {
    items: slice,
    hasOlder: start > 0,
    oldestItemId: slice.length ? slice[0].id : null,
    totalCount: items.length,
  };
}

const cwdKey = process.cwd().replace(/^\\/private(?=\\/)/, '');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ event: 'rx', method: msg.method, cwd: process.cwd() }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'fake-yi', version: '0.1.21' } } });
    return;
  }
  if (msg.method === 'workspace/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { workspaces: WORKSPACES } });
    return;
  }
  if (msg.method === 'thread/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { threads: THREADS[cwdKey] ?? [] } });
    return;
  }
  if (msg.method === 'thread/readItems') {
    const items = ITEMS[msg.params.threadId] ?? [];
    send({ jsonrpc: '2.0', id: msg.id, result: pageItems(items, msg.params) });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found: ' + msg.method } });
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return { scriptPath, logPath };
}

function spawns(logPath) {
  if (!existsSync(logPath)) return 0;
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('"event":"spawn"'))
    .length;
}

test('session importer lists workspaces, streams sessions, and reads full conversations', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-importer-'));
  mkdirSync(WORKSPACE_A, { recursive: true });
  mkdirSync(WORKSPACE_B, { recursive: true });
  try {
    const { scriptPath, logPath } = createFakeYiAppServer(tmp);
    const driver = createYiAgentDriver({ binaryPath: scriptPath, runtimeKit });
    const importer = createYiSessionImporter(driver, runtimeKit);
    const signal = new AbortController().signal;

    assert.equal(importer.contractVersion, 1);
    assert.equal(importer.providerId, 'local-yi-agent');
    assert.equal(typeof importer.scan, 'function', 'v0.2.0 streaming scan must be implemented');

    // --- listProjects: only existing workspaces
    const projects = await importer.listProjects({ signal });
    assert.deepEqual(projects.map((project) => project.id), [WORKSPACE_A, WORKSPACE_B]);
    assert.equal(projects[0].title, 'yi-import-a');
    assert.equal(projects[0].path, WORKSPACE_A);

    // --- listSessions: one stable page, newest first, lead/card threads excluded
    const listed = await importer.listSessions({ projectId: WORKSPACE_A, signal });
    assert.equal(listed.cursor, null);
    assert.deepEqual(listed.sessions.map((session) => session.externalSessionId), [
      'thread-new',
      'thread-long',
      'thread-old',
    ]);
    assert.equal(listed.sessions[0].id, JSON.stringify([WORKSPACE_A, 'thread-new']));
    assert.equal(listed.sessions[0].model, 'yi/alpha');
    assert.equal(listed.sessions[2].model, 'fallback-model');

    // --- readSession: paged read reassembles oldest-first and maps blocks
    const snapshot = await importer.readSession({
      sessionId: JSON.stringify([WORKSPACE_A, 'thread-new']),
      signal,
    });
    assert.equal(snapshot.externalSessionId, 'thread-new');
    assert.deepEqual(snapshot.messages, [
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        blocks: [
          { type: 'reasoning', text: 'pondering' },
          {
            type: 'tool_call',
            callId: 'call-1',
            name: 'bash',
            arguments: { command: 'ls' },
            output: 'a\nb',
          },
          { type: 'text', text: 'done' },
        ],
      },
    ]);

    // --- long conversation is read across multiple pages without losing order
    const longSnapshot = await importer.readSession({
      sessionId: JSON.stringify([WORKSPACE_A, 'thread-long']),
      signal,
    });
    const texts = longSnapshot.messages.flatMap((message) =>
      (message.blocks ?? []).filter((block) => block.type === 'text').map((block) => block.text));
    assert.equal(texts.length, LONG_ITEM_COUNT);
    assert.equal(texts[0], 'line-0');
    assert.equal(texts.at(-1), `line-${LONG_ITEM_COUNT - 1}`);
    assert.deepEqual(texts.slice(0, 3), ['line-0', 'line-1', 'line-2']);

    // --- scan streams projects then their sessions
    const emitted = [];
    await importer.scan({
      signal,
      emit: async (project, raw) => {
        emitted.push({ project: project.id, session: raw?.externalSessionId ?? null });
      },
    });
    assert.deepEqual(emitted.filter((entry) => entry.session === null).map((entry) => entry.project), [
      WORKSPACE_A,
      WORKSPACE_B,
    ]);
    assert.deepEqual(emitted.filter((entry) => entry.session !== null).map((entry) => entry.session), [
      'thread-new',
      'thread-old',
      'thread-long',
    ]);

    // --- workspace list is cached: 5 calls above must not spawn 5 extra processes
    // listProjects(1) + listSessions(1) + scan(1) + long read(1) + short read(1)
    assert.ok(spawns(logPath) <= 6, `unexpected spawn count: ${spawns(logPath)}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(WORKSPACE_A, { recursive: true, force: true });
    rmSync(WORKSPACE_B, { recursive: true, force: true });
  }
});

test('session importer reports a missing binary instead of spawning', async () => {
  const importer = createYiSessionImporter({
    getBinaryPath: () => undefined,
    provider: { id: 'local-yi-agent', displayName: 'Yi Agent' },
  }, runtimeKit);
  await assert.rejects(
    importer.listProjects({ signal: new AbortController().signal }),
    /Yi Agent CLI is unavailable/,
  );
});

test('package keeps its zero-external-dependency contract', () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
});
