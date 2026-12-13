/**
 * Standalone third-party Cordis plugin for `yi-agent` (`dsh-external-agent-yi`).
 *
 * Zero `@deepseek-ai/*` imports! Declares only `inject = ['externalAgents']` and
 * registers its `ExternalAgentDriver` v1 via `ctx.externalAgents.registerDriver(...)`.
 */

import { createYiSessionImporter } from './session-importer.mjs';
import { createYiAgentDriver, YI_AGENT_ICON_SVG, YI_AGENT_ICON_URL } from './driver.mjs';

export {
  createYiAgentDriver,
  YI_AGENT_ICON_SVG,
  YI_AGENT_ICON_URL,
  buildYiInputBlocks,
  buildYiSpawnArgs,
  extractEffortList,
  readYiModelsCatalog,
} from './driver.mjs';

export const name = 'external-agent-yi';
export const inject = ['externalAgents'];

/**
 * @param {any} ctx - Cordis context injected with `externalAgents`
 * @param {{ binaryPath?: string; modelsPath?: string; discoverOnStart?: boolean; exposeUnavailable?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const driver = createYiAgentDriver({
    binaryPath: config.binaryPath || undefined,
    modelsPath: config.modelsPath || undefined,
    runtimeKit: ctx.externalAgents.runtimeKit,
  });
  ctx.externalAgents.registerDriver(driver, {
    discoverOnStart: config.discoverOnStart !== false,
    exposeUnavailable: Boolean(config.exposeUnavailable),
    // Forwarded so Settings -> External Agents can show (and reset to) the
    // configured path; without it the registry treats the driver as having none.
    binaryPath: config.binaryPath || '',
  });
  ctx.externalAgents.registerSessionImporter?.(
    createYiSessionImporter(driver, ctx.externalAgents.runtimeKit),
  );
}
