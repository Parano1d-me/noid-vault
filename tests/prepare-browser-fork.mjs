import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {JsonRpcProvider} from 'ethers';
const d=JSON.parse(fs.readFileSync(0,'utf8'));
const mode=d.__testMode || 'prepare-user-proof';
if (!['prepare-user-proof','prepare-legacy-proof'].includes(mode)) throw Error('Invalid isolated test mode');
delete d.__testMode;
const provider=new JsonRpcProvider('http://127.0.0.1:18589',8453,{batchMaxCount:1});
if (!String(await provider.send('web3_clientVersion',[])).includes('anvil')) throw Error('Expected isolated fork');
await provider.destroy();
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'noid-relay-synthetic-'));
const sourcePath='multichain/phone/base-relay.mjs';
const tempScript='multichain/phone/.base-relay-isolated-'+randomUUID()+'.mjs';
const python=process.env.NOID_TEST_PYTHON || 'python';
const localPrepare=path.resolve('tests/fixtures/base/prepare-local.py').replaceAll('\\','/');
const source=fs.readFileSync(sourcePath,'utf8')
 .replace("'https://mainnet.base.org'", "'http://127.0.0.1:18589'")
 .replaceAll("'/root/NOID/source/experiments/native-vault/.build/python/bin/python'",JSON.stringify(python))
 .replaceAll("'/root/NOID/reserve-devnet/ops/prepare-proof.py'",JSON.stringify(localPrepare));
fs.writeFileSync(tempScript,source);
try {
 const result=spawnSync('node',[tempScript,mode,temp],{input:JSON.stringify(d),encoding:'utf8',env:{...process.env,NOID_BASE_PROFILE:'mainnet',STATE_DIRECTORY:temp},maxBuffer:10*1024*1024,timeout:180000});
 if(result.status!==0) throw Error('Isolated backend failed: '+result.stderr);
 process.stdout.write(JSON.stringify({state:'confirmed',...JSON.parse(result.stdout)}));
} finally {fs.unlinkSync(tempScript);}
