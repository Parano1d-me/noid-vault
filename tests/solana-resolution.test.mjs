import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Keypair} from '@solana/web3.js';
import {MAIN,digest,vaultAddress} from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import {inspectResolution,isResolved} from '../multichain/solana-existing-vault-fees/resolve-withdrawal.mjs';
import {withdrawals} from '../multichain/solana-existing-vault-fees/split-service.mjs';
import {fakeRpc,vaultAccount,wallet,RELAYER} from '../independent-exit/solana/fixtures/test-chain.mjs';

const profile={...MAIN,chain:'solana-mainnet'},SLOT=469000000;
function scene({nonce=5,slot=SLOT+101,open=false}={}){
  const commitment='0x'+'ab'.repeat(32),vault=vaultAddress(commitment,profile),to=Keypair.generate().publicKey.toBase58();
  const b={id:'a'.repeat(32),version:3,stage:'paused',commitment,vault,to,asset:'SOL',amount:'1000000',feeLamports:'1540000',
    createdAt:1,preflightPassed:true,error:'Fee transport failed',children:['b'.repeat(32),'c'.repeat(32)]};
  b.approvals=b.children.map((id,i)=>{
    const a={id,version:3,bundle:b.id,commitment,vault,to:i?RELAYER:to,asset:'SOL',amount:i?b.feeLamports:b.amount,
      account:RELAYER,nonce:String(4+i),expiry:String(SLOT+100),kind:i?'migration-fee':'withdraw',initialized:true,profile};
    return {...a,...digest(a,profile)};
  });
  const journals=b.approvals.map((r,i)=>({id:r.id,version:3,bundle:b.id,reviewed:r,job:Keypair.generate().publicKey.toBase58(),
    stage:i?'paused':'complete',signature:i?null:'5'.repeat(88),done:[{signature:'4'.repeat(88),kind:'frame',index:0}],pending:null,error:i?'Fee transport failed':null}));
  const accounts={[vault]:vaultAccount({commitment,nonce})};
  if(open)accounts[journals[1].job]=wallet();
  const extra={getSignatureStatuses:params=>({value:params[0].map(()=>({confirmationStatus:'finalized',err:null}))})};
  const rpcs=[fakeRpc(accounts,{slot,extra}),fakeRpc(accounts,{slot,extra})];
  return {bundle:b,journals,accounts,rpcs,relayer:RELAYER,profile};
}

test('resolution requires both approvals dead and buffers absent on two finalized views, checked twice',async()=>{
  const s=scene(),evidence=await inspectResolution(s);
  assert.equal(evidence.reason,'expired');assert.equal(evidence.buffersAbsent,true);
  assert.equal(evidence.observations.length,2);
  assert.ok(isResolved({...s.bundle,stage:'resolved',resolution:evidence}));
  for(const rpc of s.rpcs){assert.deepEqual(rpc.levels,['finalized','finalized']);assert.ok(rpc.calls.every(x=>['getGenesisHash','getMultipleAccounts','getSignatureStatuses','getSlot'].includes(x)));}
  assert.equal(await inspectResolution(scene({slot:SLOT+100})),null,'expiry slot itself is still usable for fee');
  assert.equal(await inspectResolution(scene({open:true})),null,'buffer rent still needs manual recovery');
  const used=await inspectResolution(scene({nonce:6,slot:SLOT}));assert.equal(used.reason,'counters-used');
});

test('absent second provider, wrong network, malformed identity, mismatch and changing evidence never resolve',async()=>{
  let s=scene();await assert.rejects(inspectResolution({...s,rpcs:[s.rpcs[0]]}),/Two recovery providers/);
  s=scene();await assert.rejects(inspectResolution({...s,rpcs:[s.rpcs[0],s.rpcs[0]]}),/Two recovery providers/);
  s=scene();s.rpcs[1]=fakeRpc(s.accounts,{slot:SLOT+101,genesis:'other'});await assert.rejects(inspectResolution(s),/another network/);
  s=scene();const other=s.rpcs[1];s.rpcs[1]=async(m,p)=>m==='getMultipleAccounts'?{context:{slot:SLOT+101},value:[vaultAccount({commitment:s.bundle.commitment,nonce:6}),null,null]}:other(m,p);await assert.rejects(inspectResolution(s),/disagree/);
  s=scene();s.bundle.approvals[1].context='0x'+'12'.repeat(32);await assert.rejects(inspectResolution(s),/digest differs/);
  s=scene();s.accounts[s.bundle.vault]=vaultAccount({commitment:'0x'+'cd'.repeat(32),nonce:5});await assert.rejects(inspectResolution(s),/Unexpected recovery vault/);
  s=scene();let calls=0;const primary=s.rpcs[0];s.rpcs[0]=async(m,p)=>{const result=await primary(m,p);if(m==='getMultipleAccounts'&&++calls===2)result.context.slot=SLOT;return result;};
  await assert.rejects(inspectResolution(s),/evidence changed|Invalid finalized recovery response/);
});

test('a signed open transaction cannot create a buffer after resolution: finality or definitive expiry is required',async()=>{
  const s=scene();s.journals[1].pending={signature:'6'.repeat(88),raw:'saved-wire',index:1,lastHeight:100};
  let height=100,pendingStatus=null;
  s.rpcs=s.rpcs.map(rpc=>async(m,p)=>m==='getBlockHeight'?height:m==='getSignatureStatuses'?{value:p[0].map(signature=>signature===s.journals[1].pending.signature?pendingStatus:{confirmationStatus:'finalized',err:null})}:rpc(m,p));
  await assert.rejects(inspectResolution(s),/can still execute/);
  height=101;assert.ok(await inspectResolution(s),'absent transaction is safe only past its saved validity height on both providers');
  pendingStatus={confirmationStatus:'confirmed',err:null};await assert.rejects(inspectResolution(s),/not finalized/);
  pendingStatus={confirmationStatus:'finalized',err:{InstructionError:[0,'failed']}};assert.ok(await inspectResolution(s),'final failure cannot create anything later');
  pendingStatus=null;delete s.journals[1].pending.lastHeight;await assert.rejects(inspectResolution(s),/lacks finality or expiry/);
});

function serviceScene(t,options={}){
  const s=scene(options),STATE=fs.mkdtempSync(path.join(os.tmpdir(),'noid-resolution-'));
  t.after(()=>fs.rmSync(STATE,{recursive:true,force:true}));
  const jobDir=id=>path.join(STATE,id),read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  for(const id of [s.bundle.id,...s.bundle.children])fs.mkdirSync(jobDir(id));
  const bundleFile=path.join(jobDir(s.bundle.id),'bundle.json'),write=(f,v)=>fs.writeFileSync(f,JSON.stringify(v));
  write(bundleFile,s.bundle);
  for(const j of s.journals)write(path.join(jobDir(j.id),'journal.json'),j);
  const counts={perform:0,writes:0},controls={failWrite:false},h={config:{relayer:RELAYER},rpc:s.rpcs[0],recoveryRpcs:s.rpcs,profile,STATE,jobDir,read,
    atomic:(f,v)=>{counts.writes++;if(controls.failWrite)throw Error('disk unavailable');write(f,v);},publicStatus:j=>j,
    perform:async()=>{counts.perform++;throw Error('must not send');},commitment:x=>x,acquire:()=>true,release(){}};
  return {...s,counts,controls,h,service:withdrawals(h),bundleFile,jobDir,read,write};
}

test('only Resume resolves, preserves every child and receipt, excludes pending and never reruns after restart',async t=>{
  const s=serviceScene(t),before=s.journals.map(j=>fs.readFileSync(path.join(s.jobDir(j.id),'journal.json'),'utf8'));
  assert.equal((await s.service.dispatch('status',{id:s.bundle.id})).stage,'paused');assert.equal(s.counts.writes,0);
  assert.equal((await s.service.dispatch('pending',{commitment:s.bundle.commitment})).length,1);assert.equal(s.counts.writes,0);
  const result=await s.service.dispatch('resume',{id:s.bundle.id});assert.equal(result.stage,'resolved');
  assert.equal(result.children[0].signature,s.journals[0].signature);assert.equal(s.counts.perform,0);
  assert.deepEqual(before,s.journals.map(j=>fs.readFileSync(path.join(s.jobDir(j.id),'journal.json'),'utf8')));
  assert.deepEqual(await s.service.dispatch('pending',{commitment:s.bundle.commitment}),[]);
  const restarted=withdrawals(s.h);await restarted.run(s.bundle.id);await restarted.dispatch('resume',{id:s.bundle.id});
  assert.equal(s.counts.perform,0);assert.equal(s.counts.writes,1);
});

test('changed child journal or failed durable write retains the paused lock',async t=>{
  let s=serviceScene(t),rpc=s.h.recoveryRpcs[0],changed=false;
  s.h.recoveryRpcs[0]=async(m,p)=>{const answer=await rpc(m,p);if(m==='getMultipleAccounts'&&!changed){changed=true;const file=path.join(s.jobDir(s.journals[1].id),'journal.json'),j=s.read(file);j.error='changed by close tool';s.write(file,j);}return answer;};
  await assert.rejects(s.service.dispatch('resume',{id:s.bundle.id}),/changed during recovery/);
  assert.equal(s.read(s.bundleFile).stage,'paused');assert.equal(s.counts.perform,0);
  s=serviceScene(t);s.controls.failWrite=true;
  await assert.rejects(s.service.dispatch('resume',{id:s.bundle.id}),/disk unavailable/);
  assert.equal(s.read(s.bundleFile).stage,'paused');assert.equal(s.counts.perform,0);
});

test('malformed resolution markers cannot release pending locks or execute again',async t=>{
  const s=serviceScene(t);s.bundle.stage='resolved';s.bundle.resolution={version:1};s.write(s.bundleFile,s.bundle);
  assert.equal(isResolved(s.bundle),false);
  assert.equal((await s.service.dispatch('pending',{commitment:s.bundle.commitment})).length,1);
  await assert.rejects(s.service.run(s.bundle.id),/Invalid saved resolution/);assert.equal(s.counts.perform,0);
});
