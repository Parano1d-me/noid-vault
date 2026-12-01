// Prepare only our small test vault. No transfers and no user recovery material.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes} from 'node:crypto';
import {Keypair} from '@solana/web3.js';
import {hexlify} from 'ethers';
import {backup,restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';
import {MAIN,vaultAddress,tokenAddress} from './web/sol-fee-core.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),dir=R+'/mainnet-smoke';process.umask(0o077);fs.mkdirSync(dir,{recursive:true});
const config=JSON.parse(fs.readFileSync(R+'/production-prepared/config.json'));
if(config.profile.program!==MAIN.program||config.profile.genesis!==MAIN.genesis)throw Error('Existing verifier profile required');
if(!fs.existsSync(dir+'/recovery'))fs.writeFileSync(dir+'/recovery',await backup(randomBytes(32)));
if(!fs.existsSync(dir+'/recipient'))fs.writeFileSync(dir+'/recipient',Keypair.generate().secretKey);
const recipient=Keypair.fromSecretKey(fs.readFileSync(dir+'/recipient')).publicKey.toBase58();
const root=await restore(fs.readFileSync(dir+'/recovery','utf8'));
const compiled=await WebAssembly.compile(fs.readFileSync('/root/NOID/reserve-mainnet/site/prover.wasm'));
const domain=createHash('sha256').update('NOID-Reserve/v2/network/SOL/'+MAIN.genesis).digest('hex');
let packet;try{packet=await prove(root,domain,'0'.repeat(64),compiled,'0'.repeat(64));}finally{root.fill(0);}
const commitment=hexlify(Uint8Array.from(packet.meta.authority_commitment)),vault=vaultAddress(commitment);
fs.writeFileSync(dir+'/config.json',JSON.stringify(config));fs.writeFileSync(dir+'/public.json',JSON.stringify({commitment,vault,tokenAccount:tokenAddress(vault,MAIN.mint),recipient}));
console.log(JSON.stringify({prepared:true,existingProgram:MAIN.program,vault,noFundsMoved:true}));
