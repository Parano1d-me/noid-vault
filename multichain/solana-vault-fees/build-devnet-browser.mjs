import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const R=path.dirname(fileURLToPath(import.meta.url));
await build({entryPoints:[R+'/devnet-browser.mjs'],bundle:true,platform:'browser',outfile:R+'/results/site/devnet-browser.js'});
fs.copyFileSync(R+'/devnet-browser.html',R+'/results/site/devnet-browser.html');
