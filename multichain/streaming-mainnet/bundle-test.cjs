const {build}=require('/root/NOID/reserve-devnet/node_modules/esbuild');
build({entryPoints:[process.argv[2]],outfile:process.argv[3],bundle:true,platform:'node',format:'esm',
  banner:{js:'import {createRequire as nodeCreateRequire} from "node:module"; const require = nodeCreateRequire(import.meta.url);'},
  nodePaths:['/root/NOID/reserve-devnet/node_modules']}).catch(e=>{console.error(e);process.exit(1)});
