import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {Keypair} from '@solana/web3.js';
import {MAIN,vaultAddress,tokenAddress} from './web/sol-fee-core.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),old=path.join(R,'../solana-vault-fees');process.umask(0o077);
for(const live of [false,true]){
  const name=live?'public-devnet':'api-test',dir=R+'/'+name;fs.mkdirSync(dir,{recursive:true});
  const source=old+'/'+name,oldConfig=JSON.parse(fs.readFileSync(source+'/config.json')),f=JSON.parse(fs.readFileSync(source+'/public.json'));
  const profile=live?{genesis:'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',program:'DZXnDzgM3wW9yXfjewvoX4RFF4zNWoqwysvWf6tESkTz',mint:'4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',chain:'solana-devnet'}:{...MAIN,chain:'solana-mainnet'};
  const vault=vaultAddress(f.commitment,profile),fixture={...f,vault,tokenAccount:tokenAddress(vault,profile.mint)};
  const elf=path.resolve(R,live?'../streaming-prototype/results/parano1dx_vault_solana.so':'../streaming-mainnet/results/parano1dx_vault_solana.so');
  const config={...oldConfig,profile,state:dir+'/state',port:live?8798:8796,elf,elfSHA256:createHash('sha256').update(fs.readFileSync(elf)).digest('hex'),fixtures:live?[]:[fixture]};
  delete config.legacy;delete config.legacyService;
  if(!live){config.rpc='http://127.0.0.1:8877';config.transport='http://127.0.0.1:8877/transport';}
  if(!fs.existsSync(dir+'/recovery'))fs.copyFileSync(source+'/recovery',dir+'/recovery');
  fs.writeFileSync(dir+'/config.json',JSON.stringify(config,null,2));fs.writeFileSync(dir+'/public.json',JSON.stringify(fixture));
  console.log(JSON.stringify({test:name,program:profile.program,vault}));
}
