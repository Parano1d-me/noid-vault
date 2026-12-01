// Builds the deploy bundle for the Base submitter service: every local file the service
// imports (same relative layout) plus ethers and its runtime packages. Usage: node bundle.mjs <repo> <outDir>
import fs from 'node:fs';
import path from 'node:path';

const [repo, out] = process.argv.slice(2).map(p => path.resolve(p));
const seen = new Set(), packages = new Set();
function visit(file) {
  if (seen.has(file)) return;
  seen.add(file);
  if (!/\.m?js$/.test(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (spec.startsWith('.')) visit(path.resolve(path.dirname(file), spec));
    else if (!spec.startsWith('node:')) packages.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
  }
  for (const match of text.matchAll(/new URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url\)/g)) visit(path.resolve(path.dirname(file), match[1]));
}
visit(path.join(repo, 'submitter/service.mjs'));
visit(path.join(repo, 'submitter/balance-alert.mjs'));

// Runtime packages: what the service imports, plus their own dependencies (no @types).
const queue = [...packages], modules = new Set();
while (queue.length) {
  const name = queue.pop();
  if (modules.has(name) || name.startsWith('@types/')) continue;
  modules.add(name);
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules', name, 'package.json'), 'utf8'));
  queue.push(...Object.keys(manifest.dependencies ?? {}));
}

fs.rmSync(out, { recursive: true, force: true });
const files = [...seen].map(file => path.relative(repo, file).split(path.sep).join('/')).sort();
for (const file of files) {
  fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true });
  fs.copyFileSync(path.join(repo, file), path.join(out, file));
}
for (const name of modules) fs.cpSync(path.join(repo, 'node_modules', name), path.join(out, 'node_modules', name), { recursive: true });
console.log(JSON.stringify({ files, modules: [...modules].sort() }, null, 1));
