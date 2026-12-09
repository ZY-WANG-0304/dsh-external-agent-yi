import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';

const PAGE_SIZE = 40;

export function createYiSessionImporter(driver, runtimeKit) {
  async function withServer(signal, cwd, action) {
    const binary = driver.getBinaryPath();
    if (!binary) throw new Error('Yi Agent CLI is unavailable.');
    const server = runtimeKit.spawnJsonLineProcess({
      binary, args: ['app-server'], cwd,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      onMessage() {},
    });
    server.done.catch(() => {});
    try {
      await server.rpc('initialize', { clientInfo: { name: 'dsh-external-session-import', version: '1' } });
      return await action(server.rpc);
    } finally {
      server.stop();
    }
  }

  async function workspaces(signal) {
    const result = await withServer(signal, undefined, (rpc) => rpc('workspace/list', {}));
    const list = Array.isArray(result?.workspaces) ? result.workspaces : [];
    return [...new Set(list.filter((item) => item?.exists && typeof item.path === 'string').map((item) => item.path))];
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

  const instance = resolve(process.env.YI_AGENT_HOME || homedir());
  return {
    contractVersion: 1,
    providerId: driver.provider.id,
    sourceId: basename(instance) === '.yi-agent' ? instance : resolve(instance, '.yi-agent'),
    displayName: driver.provider.displayName,

    async listProjects({ signal }) {
      const dirs = await workspaces(signal);
      return dirs.map((path) => ({ id: path, title: basename(path) || path, path }));
    },

    async listSessions({ projectId, cursor, signal }) {
      const offset = Number(cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid Yi session cursor.');
      if (!(await workspaces(signal)).includes(projectId)) throw new Error('The Yi workspace is unavailable.');
      const listed = await withServer(signal, projectId, (rpc) => rpc('thread/list', {}));
      const threads = Array.isArray(listed?.threads) ? listed.threads : [];
      const sessions = threads.filter((thread) => thread && thread.role !== 'lead');
      const next = offset + PAGE_SIZE;
      return {
        sessions: sessions.slice(offset, next).map((thread) => summary(thread, projectId)),
        cursor: next < sessions.length ? String(next) : null,
      };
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
        const threads = Array.isArray(listed?.threads) ? listed.threads : [];
        const thread = threads.find((item) => item?.thread_id === threadId && item.role !== 'lead');
        if (!thread) throw new Error('The Yi session is unavailable.');
        const { items } = await rpc('thread/readItems', { threadId });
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
            if (typeof item.text === 'string' && item.text.trim()) {
              messages.push({ role: 'user', text: item.text });
            }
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
        return { ...summary(thread, cwd), messages };
      });
    },
  };
}
