import { basename } from 'node:path';

import { resolveYiHome } from './driver.mjs';

// `thread/list` is a cheap read; `thread/readItems` on a long conversation is not.
const LIST_TIMEOUT_MS = 20_000;
const READ_TIMEOUT_MS = 120_000;
// `thread/readItems` without `limit` returns the entire conversation in one frame.
// Paging keeps one JSON line small for very long sessions; the assembled result is
// still the full snapshot the import contract asks for.
const ITEM_PAGE_SIZE = 400;
const MAX_ITEM_PAGES = 500;
// The dialog asks for the project list and then one page per project; cache the
// `workspace/list` answer so those calls do not each spawn an app-server.
const WORKSPACE_CACHE_MS = 15_000;

export function createYiSessionImporter(driver, runtimeKit) {
  let workspaceCache = null;

  async function withServer(signal, cwd, action, timeoutMs = LIST_TIMEOUT_MS) {
    const binary = driver.getBinaryPath();
    if (!binary) {
      throw new Error('Yi Agent CLI is unavailable (set the binary path in Settings -> External Agents).');
    }
    // Keep the import budget separate from the caller's signal: the host treats an
    // aborted scan as "dialog closed", so a hung app-server must not look like one.
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (signal?.aborted) throw new DOMException('Yi Agent request cancelled', 'AbortError');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    try {
      const server = runtimeKit.spawnJsonLineProcess({
        binary,
        args: ['app-server'],
        cwd,
        signal: controller.signal,
        onMessage() {},
      });
      server.done.catch(() => {});
      try {
        await server.rpc('initialize', {
          clientInfo: { name: 'dsh-external-session-import', version: '1' },
        });
        return await action(server.rpc);
      } finally {
        server.stop();
      }
    } catch (error) {
      if (timedOut && !signal?.aborted) {
        throw new Error(
          `Yi Agent did not answer within ${Math.round(timeoutMs / 1000)}s (${cwd || 'workspace list'}).`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function fetchWorkspaces(signal) {
    const result = await withServer(signal, undefined, (rpc) => rpc('workspace/list', {}));
    const list = Array.isArray(result?.workspaces) ? result.workspaces : [];
    return [...new Set(list
      .filter((item) => item?.exists && typeof item.path === 'string')
      .map((item) => item.path))];
  }

  async function workspaces(signal) {
    if (workspaceCache && Date.now() - workspaceCache.at < WORKSPACE_CACHE_MS) {
      return workspaceCache.value;
    }
    const value = await fetchWorkspaces(signal);
    workspaceCache = { at: Date.now(), value };
    return value;
  }

  function summary(thread, workspace) {
    return {
      id: JSON.stringify([workspace, thread.thread_id]),
      externalSessionId: thread.thread_id,
      title: thread.title || '',
      cwd: thread.cwd || workspace,
      updatedAt: thread.updated_at,
      model: thread.model_ref || thread.model,
    };
  }

  // Lead threads and driver-owned threads belong to another owner; the import
  // adapter only ever offers regular conversations.
  function importable(thread) {
    return Boolean(thread && thread.thread_id) && thread.role !== 'lead' && !thread.driver_project;
  }

  async function listThreads(signal, workspace, timeoutMs) {
    const listed = await withServer(signal, workspace, (rpc) => rpc('thread/list', {}), timeoutMs);
    const threads = Array.isArray(listed?.threads) ? listed.threads : [];
    return threads.filter(importable);
  }

  const TORN_READ = 'The Yi conversation changed while it was being read; reopen the import dialog.';

  // Pages backwards from the tail (`beforeItemId`) and reassembles oldest-first.
  // Every exit must be a complete conversation: a truncated snapshot would be hashed
  // and recorded as "imported", and a later re-import would never repair it.
  async function readAllItems(rpc, threadId, signal) {
    const pages = [];
    let before;
    for (let index = 0; index < MAX_ITEM_PAGES; index += 1) {
      signal.throwIfAborted();
      const page = await rpc('thread/readItems', {
        threadId,
        limit: ITEM_PAGE_SIZE,
        ...(before ? { beforeItemId: before } : {}),
      });
      if (page?.anchorMissing) throw new Error(TORN_READ);
      const batch = Array.isArray(page?.items) ? page.items : [];
      if (batch.length > 0) pages.push(batch);
      if (!page?.hasOlder) return pages.reverse().flat();
      const next = typeof page?.oldestItemId === 'string' ? page.oldestItemId : '';
      if (!next || next === before || batch.length === 0) throw new Error(TORN_READ);
      before = next;
    }
    throw new Error(
      `The Yi conversation is longer than ${MAX_ITEM_PAGES} pages; open it in yi-agent and split it before importing.`,
    );
  }

  function messagesFromItems(items) {
    const messages = [];
    let assistantBlocks = [];
    const flushAssistant = () => {
      if (!assistantBlocks.length) return;
      messages.push({ role: 'assistant', blocks: assistantBlocks });
      assistantBlocks = [];
    };
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'userMessage' || item.type === 'userInterjection') {
        flushAssistant();
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        // yi-agent stores the prompt text separately from its images/attachments; an
        // image-only turn has no text at all. The host only accepts text blocks, so
        // keep the turn visible with placeholders instead of dropping it.
        const notes = [];
        const images = Array.isArray(item.images) ? item.images.length : 0;
        if (images > 0) notes.push(images === 1 ? '[image]' : `[${images} images]`);
        for (const attachment of Array.isArray(item.attachments) ? item.attachments : []) {
          const name = typeof attachment?.name === 'string' && attachment.name
            ? attachment.name
            : typeof attachment?.path === 'string'
              ? basename(attachment.path)
              : '';
          notes.push(name ? `[attachment: ${name}]` : '[attachment]');
        }
        const body = [text, ...notes].filter(Boolean).join('\n');
        if (body) messages.push({ role: 'user', text: body });
      } else if (item.type === 'reasoning' || item.type === 'thinking') {
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (text) assistantBlocks.push({ type: 'reasoning', text });
      } else if (item.type === 'agentMessage') {
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (text) assistantBlocks.push({ type: 'text', text });
      } else if (item.type === 'toolCall') {
        const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : item.id;
        const output = typeof item.result === 'string'
          ? item.result
          : item.result != null
            ? JSON.stringify(item.result)
            : typeof item.error === 'string'
              ? item.error
              : '';
        const isError = Boolean(item.is_error || item.isError || item.status === 'failed' || item.error);
        assistantBlocks.push({
          type: 'tool_call',
          ...(typeof callId === 'string' && callId ? { callId } : {}),
          name: typeof item.name === 'string' && item.name ? item.name : 'external_tool',
          arguments: item.input ?? item.arguments ?? {},
          output: output || (isError ? 'Tool failed' : 'Completed'),
          ...(isError ? { isError: true } : {}),
        });
      }
    }
    flushAssistant();
    return messages;
  }

  return {
    contractVersion: 1,
    providerId: driver.provider.id,
    sourceId: resolveYiHome(),
    displayName: driver.provider.displayName,

    async listProjects({ signal }) {
      const dirs = await workspaces(signal);
      return dirs.map((path) => ({ id: path, title: basename(path) || path, path }));
    },

    async listSessions({ projectId, signal }) {
      const dirs = await workspaces(signal);
      if (!dirs.includes(projectId)) throw new Error('The Yi workspace is unavailable.');
      const threads = await listThreads(signal, projectId);
      const sessions = threads.map((thread) => summary(thread, projectId));
      sessions.sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0));
      // The whole (already fully materialized) list is one stable page: an
      // index-based cursor shifted whenever a session was added between pages.
      return { sessions, cursor: null };
    },

    // v0.2.0 streaming contract: emit projects/sessions as they are discovered so
    // the import dialog can show progress and the catalog never needs a second pass.
    async scan({ signal, emit }) {
      const dirs = await workspaces(signal);
      let firstError = null;
      let succeeded = 0;
      for (const workspace of dirs) {
        signal.throwIfAborted();
        const project = {
          id: workspace,
          title: basename(workspace) || workspace,
          path: workspace,
          existing: true,
        };
        await emit(project);
        let threads;
        try {
          threads = await listThreads(signal, workspace);
        } catch (error) {
          if (signal.aborted) throw error;
          firstError ??= error;
          continue;
        }
        succeeded += 1;
        for (const thread of threads) await emit(project, summary(thread, workspace));
      }
      if (succeeded === 0 && firstError) throw firstError;
    },

    async readSession({ sessionId, signal }) {
      let locator;
      try {
        locator = JSON.parse(sessionId);
      } catch {
        throw new Error('Invalid Yi session ID.');
      }
      if (!Array.isArray(locator) || locator.length !== 2 || !locator.every((part) => typeof part === 'string')) {
        throw new Error('Invalid Yi session ID.');
      }
      const [cwd, threadId] = locator;
      if (!(await workspaces(signal)).includes(cwd)) throw new Error('The Yi workspace is unavailable.');
      return withServer(signal, cwd, async (rpc) => {
        const listed = await rpc('thread/list', {});
        const threads = Array.isArray(listed?.threads) ? listed.threads.filter(importable) : [];
        const thread = threads.find((item) => item.thread_id === threadId);
        if (!thread) throw new Error('The Yi session is unavailable.');
        const items = await readAllItems(rpc, threadId, signal);
        return { ...summary(thread, cwd), messages: messagesFromItems(items) };
      }, READ_TIMEOUT_MS);
    },
  };
}
