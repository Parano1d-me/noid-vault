import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const R=path.dirname(fileURLToPath(import.meta.url));
await build({entryPoints:[R+'/ui-harness.mjs'],bundle:true,platform:'browser',outfile:R+'/results/site/ui-harness.js'});
fs.copyFileSync(R+'/ui-harness.html',R+'/results/site/ui-harness.html');
