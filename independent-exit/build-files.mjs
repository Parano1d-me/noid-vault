// The files the signer app loads, derived from its imports, so a new module cannot be
// forgotten. Used by both build scripts. Paths are relative to the repository root.
import fs from 'node:fs/promises';
import path from 'node:path';
import { builtinModules } from 'node:module';

const code = /\.(mjs|js|cjs)$/;

export async function appFiles(repo) {
  const files = new Set(), packages = new Set();
  const desktop = 'independent-exit/desktop';
  // Renderer imports are URLs served by main's literal assets map, not necessarily
  // files next to ui.js. In particular /passkey.mjs is ../passkey.mjs on disk.
  const main = await fs.readFile(path.join(repo, desktop, 'main.mjs'), 'utf8');
  const assets = new Map([...main.matchAll(/\[\s*['"](\/[^'"]*)['"]\s*,\s*\[\s*['"]([^'"]+)['"]\s*,\s*['"](?:text|application|font|image)\/[\w.+-]+['"]\s*\]\s*\]/g)]
    .map(([, url, file]) => [url, path.posix.join(desktop, file)]));
  async function add(file, from) {
    if (files.has(file)) return;
    if (file.startsWith('..')) throw Error(`${from} reaches outside the repository: ${file}`);
    const text = await fs.readFile(path.join(repo, file), code.test(file) ? 'utf8' : null)
      .catch(() => { throw Error(`${from} names ${file}, which does not exist`); });
    files.add(file);
    if (!code.test(file)) return;
    const local = spec => add(path.posix.join(path.posix.dirname(file), spec), file);
    // import ... from 'x', export ... from 'x', import 'x', import('x')
    for (const [, a, b] of text.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const spec = a ?? b;
      if (spec.startsWith('.')) {
        const served = file === `${desktop}/ui.js` ? assets.get(new URL(spec, 'https://app.invalid/ui.js').pathname) : undefined;
        if (served) await add(served, file);
        else await local(spec);
      }
      else if (!spec.startsWith('node:') && !builtinModules.includes(spec) && spec !== 'electron')
        packages.add(spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/'));
    }
    // Files opened at run time: new URL('./x', import.meta.url) and path.join(here, 'x')
    for (const [, a, b] of text.matchAll(/new URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url|path\.join\(here,\s*['"]([^'"]+)['"]/g))
      await local(a ?? b);
  }
  // The window's own files (page, script, style, preload) are served by name: the whole folder ships.
  for (const item of await fs.readdir(path.join(repo, desktop), { withFileTypes: true })) {
    if (!item.isFile()) throw Error(`Unexpected entry in ${desktop}: ${item.name}`);
    await add(`${desktop}/${item.name}`, desktop);
  }
  for (const file of assets.values()) await add(file, `${desktop}/main.mjs assets`);
  return { files: [...files].sort(), packages: [...packages].sort() };
}
