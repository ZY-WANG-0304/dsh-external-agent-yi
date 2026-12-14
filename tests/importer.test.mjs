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
const LONG_ITEM_COUNT = 950;

// Workspaces live under the per-test temp dir: two concurrent `npm test` runs in
// different worktrees must never share (or delete) fixtures.
function createFakeYiAppServer(dir) {
  const workspaceA = join(dir, 'yi-import-a');
  const workspaceB = join(dir, 'yi-import-b');
  const scriptPath = join(dir, 'fake-yi-agent.mjs');
  const logPath = join(dir, 'rpc-log.jsonl');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
appendFileSync(logPath, JSON.stringify({ event: 'spawn', args: process.argv.slice(2) }) + '\\n');
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n');

const WORKSPACES = [
  { path: ${JSON.stringify(workspaceA)}, exists: true, linked_to: null },
  { path: ${JSON.stringify(workspaceB)}, exists: true, linked_to: null },
  { path: ${JSON.stringify(join(dir, 'yi-import-gone'))}, exists: false, linked_to: null },
];

const THREADS = {
  [${JSON.stringify(workspaceA)}]: [
    { thread_id: 'thread-new', title: 'Newest', cwd: ${JSON.stringify(workspaceA)}, updated_at: 300, model_ref: 'yi/alpha' },
    { thread_id: 'thread-old', title: 'Older', cwd: ${JSON.stringify(workspaceA)}, updated_at: 100, model: 'fallback-model' },
    { thread_id: 'thread-lead', title: 'Lead', cwd: ${JSON.stringify(workspaceA)}, updated_at: 200, role: 'lead' },
    { thread_id: 'thread-card', title: 'Card', cwd: ${JSON.stringify(workspaceA)}, updated_at: 250, driver_project: '/tmp/card-project' },
    { thread_id: 'thread-long', title: 'Long', cwd: ${JSON.stringify(workspaceA)}, updated_at: 150 },
    { thread_id: 'thread-media', title: 'Media', cwd: ${JSON.stringify(workspaceA)}, updated_at: 175 },
    { thread_id: 'thread-torn-anchor', title: 'Torn anchor', cwd: ${JSON.stringify(workspaceA)}, updated_at: 50 },
    { thread_id: 'thread-torn-empty', title: 'Torn empty', cwd: ${JSON.stringify(workspaceA)}, updated_at: 40 },
  ],
  [${JSON.stringify(workspaceB)}]: [],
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
  'thread-media': [
    {
      type: 'userMessage',
      id: 'm1',
      text: '',
      images: [{ path: '/tmp/pic.png', media_type: 'image/png', size: 12 }],
      attachments: [{ name: 'spec.pdf', path: '/tmp/spec.pdf', size: 99 }],
    },
    { type: 'agentMessage', id: 'm2', text: 'read it' },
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
    const threadId = msg.params.threadId;
    if (threadId === 'thread-torn-anchor') {
      // The server rewrote the log under us: the anchor no longer exists.
      send({ jsonrpc: '2.0', id: msg.id, result: { items: [], hasOlder: false, oldestItemId: null, anchorMissing: true, totalCount: 5 } });
      return;
    }
    if (threadId === 'thread-torn-empty') {
      // hasOlder but nothing returned: never a complete conversation.
      send({ jsonrpc: '2.0', id: msg.id, result: { items: [], hasOlder: true, oldestItemId: 'ghost', totalCount: 5 } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: pageItems(ITEMS[threadId] ?? [], msg.params) });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found: ' + msg.method } });
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return { scriptPath, logPath, workspaceA, workspaceB };
}

function logLines(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function countRpc(logPath, method) {
  return logLines(logPath).filter((entry) => entry.event === 'rx' && entry.method === method).length;
}

function countSpawns(logPath) {
  return logLines(logPath).filter((entry) => entry.event === 'spawn').length;
}

test('session importer lists workspaces, streams sessions, and reads full conversations', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'yi-importer-'));
  try {
    const { scriptPath, logPath, workspaceA, workspaceB } = createFakeYiAppServer(tmp);
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });
    const driver = createYiAgentDriver({ binaryPath: scriptPath, runtimeKit });
    const importer = createYiSessionImporter(driver, runtimeKit);
    const signal = new AbortController().signal;

    assert.equal(importer.contractVersion, 1);
    assert.equal(importer.providerId, 'local-yi-agent');
    assert.equal(typeof importer.scan, 'function', 'v0.2.0 streaming scan must be implemented');

    // --- listProjects: only existing workspaces
    const projects = await importer.listProjects({ signal });
    assert.deepEqual(projects.map((project) => project.id), [workspaceA, workspaceB]);
    assert.equal(projects[0].title, 'yi-import-a');
    assert.equal(projects[0].path, workspaceA);

    // --- listSessions: one stable page, newest first, lead/card threads excluded
    const listed = await importer.listSessions({ projectId: workspaceA, signal });
    assert.equal(listed.cursor, null);
    assert.deepEqual(listed.sessions.map((session) => session.externalSessionId), [
      'thread-new',
      'thread-media',
      'thread-long',
      'thread-old',
      'thread-torn-anchor',
      'thread-torn-empty',
    ]);
    assert.equal(listed.sessions[0].id, JSON.stringify([workspaceA, 'thread-new']));
    assert.equal(listed.sessions[0].model, 'yi/alpha');
    assert.equal(listed.sessions[3].model, 'fallback-model');

    // --- readSession: paged read reassembles oldest-first and maps blocks
    const snapshot = await importer.readSession({
      sessionId: JSON.stringify([workspaceA, 'thread-new']),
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

    // --- image/attachment-only turns stay visible with placeholders
    const media = await importer.readSession({
      sessionId: JSON.stringify([workspaceA, 'thread-media']),
      signal,
    });
    assert.deepEqual(media.messages, [
      { role: 'user', text: '[image]\n[attachment: spec.pdf]' },
      { role: 'assistant', blocks: [{ type: 'text', text: 'read it' }] },
    ]);

    // --- long conversation is read across multiple pages without losing order
    const longSnapshot = await importer.readSession({
      sessionId: JSON.stringify([workspaceA, 'thread-long']),
      signal,
    });
    const texts = longSnapshot.messages.flatMap((message) =>
      (message.blocks ?? []).filter((block) => block.type === 'text').map((block) => block.text));
    assert.equal(texts.length, LONG_ITEM_COUNT);
    assert.equal(texts[0], 'line-0');
    assert.equal(texts.at(-1), `line-${LONG_ITEM_COUNT - 1}`);
    assert.deepEqual(texts.slice(0, 3), ['line-0', 'line-1', 'line-2']);

    // --- a torn read must fail loudly, never import a truncated conversation
    await assert.rejects(
      importer.readSession({ sessionId: JSON.stringify([workspaceA, 'thread-torn-anchor']), signal }),
      /changed while it was being read/,
    );
    await assert.rejects(
      importer.readSession({ sessionId: JSON.stringify([workspaceA, 'thread-torn-empty']), signal }),
      /changed while it was being read/,
    );

    // --- scan streams projects then their sessions
    const emitted = [];
    await importer.scan({
      signal,
      emit: async (project, raw) => {
        emitted.push({ project: project.id, session: raw?.externalSessionId ?? null });
      },
    });
    assert.deepEqual(emitted.filter((entry) => entry.session === null).map((entry) => entry.project), [
      workspaceA,
      workspaceB,
    ]);
    assert.deepEqual(emitted.filter((entry) => entry.session !== null).map((entry) => entry.session), [
      'thread-new',
      'thread-old',
      'thread-long',
      'thread-media',
      'thread-torn-anchor',
      'thread-torn-empty',
    ]);

    // --- workspace/list is cached for the dialog instead of spawning per call
    assert.equal(countRpc(logPath, 'workspace/list'), 1, 'workspace/list must be cached');
    assert.ok(countRpc(logPath, 'thread/readItems') >= 5);
    assert.ok(countSpawns(logPath) <= 12, `unexpected spawn count: ${countSpawns(logPath)}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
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
