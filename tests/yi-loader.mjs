import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const externalAgentsPackages = resolvePath(here, '../../dsh-external-agents/packages');
const dshModulesDir =
  process.env.DSH_MODULES_DIR ||
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules';

const LOCAL_PACKAGES = new Map([
  ['dsh-external-agent-providers', join(externalAgentsPackages, 'dsh-external-agent-providers')],
  ['dsh-hybrid-agent-loop', join(externalAgentsPackages, 'dsh-hybrid-agent-loop')],
  ['dsh-external-host-bridge', join(externalAgentsPackages, 'dsh-external-host-bridge')],
  ['dsh-external-agents', join(externalAgentsPackages, 'dsh-external-agents')],
  ['dsh-external-agent-yi', resolvePath(here, '..')],
]);

function resolvePackageEntry(pkgDir, subpath = '.') {
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const exportsField = pkg.exports;
  let target = null;
  if (exportsField && typeof exportsField === 'object') {
    const entry = exportsField[subpath];
    if (typeof entry === 'string') target = entry;
    else if (entry && typeof entry === 'object') {
      target = entry.import || entry.default || entry.node;
    }
  }
  if (!target && subpath === '.') {
    target = pkg.module || pkg.main || 'index.js';
  }
  if (!target) return null;
  return resolvePath(pkgDir, target);
}

export async function resolve(specifier, context, nextResolve) {
  const parts = specifier.split('/');
  const isScoped = specifier.startsWith('@');
  const pkgName = isScoped ? `${parts[0]}/${parts[1]}` : parts[0];
  const rest = parts.slice(isScoped ? 2 : 1).join('/');
  const subpath = rest ? `./${rest}` : '.';

  if (LOCAL_PACKAGES.has(pkgName)) {
    const entry = resolvePackageEntry(LOCAL_PACKAGES.get(pkgName), subpath);
    if (entry && existsSync(entry)) {
      return { url: pathToFileURL(entry).href, shortCircuit: true };
    }
  }

  if (
    specifier.startsWith('@deepseek-ai/') ||
    specifier === 'zod' ||
    specifier.startsWith('zod/')
  ) {
    try {
      return await nextResolve(specifier, context);
    } catch {
      const pkgDir = join(dshModulesDir, pkgName);
      const entry = resolvePackageEntry(pkgDir, subpath);
      if (entry && existsSync(entry)) {
        return { url: pathToFileURL(entry).href, shortCircuit: true };
      }
    }
  }

  return nextResolve(specifier, context);
}
