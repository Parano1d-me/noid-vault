/* Read-only browser exercise. Rebuild a previously spent public intent and prove it again locally. */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {hexlify} from 'ethers';
const prior='/root/NOID/reserve-mainnet';
const require=createRequire(prior+'/package.json');
const engines=createRequire(prior+'/ui-tools/package.json')('playwright');
const build=require('esbuild').build;
const root='/root/NOID/reserve-multichain';
const privateDir='/root/NOID/multichain-test-keys';
const wasm=readFileSync(prior+'/site/prover.wasm');
const source=[
  "import {enroll,unlock,restore} from '"+prior+"/src/device.js';",
  "import {prove} from '"+prior+"/src/prove.js';",
  "import {authorityDomain,digest} from './src/intent.mjs';",
  "import {solanaAuthorityDomain,solanaIntent} from './src/solana-intent.mjs';",
  'const wasm=WebAssembly.compileStreaming(fetch("/prover.wasm"));',
  'globalThis.enrollRehearsal=async code=>{const seed=await restore(code);try{await enroll(seed)}finally{seed.fill(0)}};',
  'globalThis.proveRehearsal=async ({chain,input,code})=>{',
  '  const seed=code?await restore(code):await unlock();',
  '  try{const domain=chain==="base"?authorityDomain(84532):solanaAuthorityDomain(input.genesis);',
  '    const {request,context}=chain==="base"?digest(input):solanaIntent(input);',
  '    const {meta}=await prove(seed,domain.slice(2),request.slice(2),await wasm,context.slice(2));',
  '    return {commitment:meta.authority_commitment,request:meta.request_id,context:meta.request_context,verified:meta.honest_proof_verified};',
  '  }finally{seed.fill(0)}};'
].join('\n');
const bundle=(await build({stdin:{contents:source,resolveDir:root},bundle:true,write:false,platform:'browser',format:'iife',logLevel:'silent'})).outputFiles[0].contents;
const server=createServer((req,res)=>{
  const files={'/':['text/html','<!doctype html><script src="/test.js"></script>'],'/test.js':['text/javascript',bundle],'/prover.wasm':['application/wasm',wasm]};
  const file=files[req.url];if(!file){res.writeHead(404).end();return}
  res.writeHead(200,{'content-type':file[0],'content-security-policy':"default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'"}).end(file[1]);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const url='http://localhost:'+server.address().port;
const get=n=>JSON.parse(readFileSync(n));
const liveBase=get('evidence/base-sepolia-live.json');
const liveSol=get('evidence/solana-devnet-live.json');
const vectors=get('evidence/solana-live-vectors.json');
const hex=a=>hexlify(Uint8Array.from(a));
const cases=[];
for(const [asset,address] of Object.entries({ETH:'0x'+'00'.repeat(20),USDC:'0x036CbD53842c5426634e7929541eC2318f3dCF7e'})){
  const directory='evidence/temp/base-sepolia/'+asset+'-0';
  const reference=get(directory+'/native-proof.json');
  const payment=liveBase.assets[asset].payments[0];
  cases.push({chain:'base',asset,codePath:privateDir+'/base-staging-NR1',reference,payout:payment.hash,
    input:{...get(directory+'/intent.json'),chainId:84532,vault:liveBase.vault,parameters:hex(reference.parameter_id),
      asset:address,recipient:liveBase.recipient,amount:payment.units}});
}
for(const asset of ['SOL','USDC']){
  const payout=liveSol.assets[asset].payments[0].signature;
  const vector=vectors.find(v=>v.confirmedPayout===payout);
  assert(vector,'missing public Solana vector for '+asset);
  cases.push({chain:'solana',asset,codePath:privateDir+'/sol-staging-NR1',payout,input:vector.input,
    reference:get('evidence/temp/solana-public/'+asset+'-1/native-proof.json')});
}
const records=[];
try{
  for(const name of ['chromium','webkit']){
    const wpe='/root/.cache/ms-playwright/webkit-2248/minibrowser-wpe';
    const options=name==='chromium'?{executablePath:'/root/.cache/ms-playwright/chromium-1217/chrome-linux64/chrome'}:{
      executablePath:wpe+'/bin/MiniBrowser',env:{...process.env,WEBKIT_EXEC_PATH:wpe+'/bin',WEBKIT_INJECTED_BUNDLE_PATH:wpe+'/lib',
        WEBKIT_INSPECTOR_RESOURCES_PATH:wpe+'/share',LD_LIBRARY_PATH:wpe+'/lib:'+wpe+'/sys/lib:'+root+'/evidence/temp/webkit-runtime/root/usr/lib/x86_64-linux-gnu'}
    };
    const browser=await engines[name].launch({headless:true,...options});
    try{
      for(const c of cases){
        const context=await browser.newContext();
        try{
          const page=await context.newPage();page.setDefaultTimeout(90000);
          if(name==='chromium'){
            const client=await context.newCDPSession(page);
            await client.send('WebAuthn.enable');
            await client.send('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',ctap2Version:'ctap2_1',
              transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,hasPrf:true,automaticPresenceSimulation:true}});
          }
          await page.goto(url);
          await page.waitForFunction(()=>typeof globalThis.proveRehearsal==='function');
          const code=readFileSync(c.codePath,'utf8');
          if(name==='chromium'){
            await page.evaluate(code=>globalThis.enrollRehearsal(code),code);
            await page.reload();
          }
          const r=await page.evaluate(x=>globalThis.proveRehearsal(x),{chain:c.chain,input:c.input,code:name==='webkit'?code:null});
          assert(r.verified);assert.equal(hex(r.commitment),hex(c.reference.authority_commitment));
          assert.equal(hex(r.request),hex(c.reference.request_id));assert.equal(hex(r.context),hex(c.reference.request_context));
          records.push({engine:name,chain:c.chain,asset:c.asset,publicPayout:c.payout,restoredMatchingAuthority:true,matchingProofTranscript:true,
            localProverVerified:true,deviceFlow:name==='chromium'?'virtual platform passkey PRF, reload and unlock':'fresh WebKit profile with NR1 restore'});
          console.log(name,c.chain,c.asset,'verified');
        }finally{await context.close()}
      }
    }finally{await browser.close()}
  }
  writeFileSync('evidence/public-browser-recovery.json',JSON.stringify({time:new Date().toISOString(),broadcasts:0,physicalDevices:0,records},null,2)+'\n');
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
