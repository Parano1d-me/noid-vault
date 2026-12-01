import {PublicKey} from '@solana/web3.js';
import {formatUnits,parseUnits,hexlify} from 'ethers';
import {MAIN,digest,verifyPayout,rpcClient} from './sol-fee-core.mjs';
import {solanaScreens as legacySolanaScreens} from './sol-stream-ui.js';
import {migrationScreens} from './sol-migration-ui.js';
const RELAYER='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
export function solanaScreens(h){
  // Production callers use the pinned defaults. The isolated devnet harness
  // supplies a compile-time test profile; no URL or server selects these pins.
  const profile=h.networkProfile||MAIN,relayer=h.relayer||RELAYER,chain=h.chain||'solana-mainnet';
  const {api,dialog,p,code,field,buttons,button,details,node,body,action,unlock,device,prove,read,store,remove,refresh,message}=h;
  const rpc=rpcClient(api),fmt=(n,a='SOL')=>formatUnits(n,a==='SOL'?9:6),wait=ms=>new Promise(r=>setTimeout(r,ms));
  const time=ms=>Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0');
  const lock=fn=>navigator.locks?navigator.locks.request('noid.solana.vault-fees',{ifAvailable:true},l=>{if(!l)throw Error('Another tab is processing a withdrawal.');return fn();}):Promise.reject(Error('Please use a current browser to submit this withdrawal.'));
  function checkQuote(q,{asset,to,amount}){
    if(!/^[a-f0-9]{32}$/.test(q.id)||q.vault!==h.current().vault||q.commitment!=='0x'+h.current().commitment||q.asset!==asset||q.to!==to||
      (amount!=='max'&&q.amount!==amount)||q.account!==relayer||!/^\d+$/.test(q.feeLamports)||BigInt(q.feeLamports)<=0n||
      q.profile?.program!==profile.program||q.profile?.genesis!==profile.genesis||q.profile?.mint!==profile.mint)throw Error('The fee quote does not match your withdrawal.');
    const d=digest(q,profile);if(d.request!==q.request||d.context!==q.context)throw Error('The approval details do not match the fee quote.');
    return q;
  }
  function progress(j){
    dialog('Your NOID withdrawal','solana-mainnet');
    const label=node('p','Creating your proof on this device...'),bar=node('progress'),elapsed=node('p');
    label.setAttribute('role','status');bar.setAttribute('aria-label','Withdrawal progress');body.append(label,bar,elapsed);
    const tick=()=>elapsed.textContent='Time since approval: '+time(Date.now()-j.approvedAt);tick();const timer=setInterval(tick,1000);
    p('You pay the approved fee from your vault. The relay handles network fees and temporary proof storage.');
    return {stop:()=>clearInterval(timer),update:s=>{
      if(s.stage==='network'){bar.max=s.progress.total;bar.value=s.progress.index;label.textContent='Verifying your NOID proof on Solana: '+s.progress.index+' of '+s.progress.total+' transactions.';}
      else if(s.stage==='checking')label.textContent='Checking the complete proof before submitting it...';
      else if(s.stage==='finalizing')label.textContent='Payment included. Waiting for final confirmation...';
      else if(s.stage==='queued')label.textContent='Preparing the approved withdrawal...';
    }};
  }
  async function monitor(j,view){
    const deadline=Date.now()+20*60*1000;
    while(Date.now()<deadline){
      const s=await api('status',{id:j.id});
      if(s.id!==j.id||JSON.stringify(s.reviewed)!==JSON.stringify(j.reviewed))throw Error('Saved approval does not match the relay receipt.');
      view.update(s);
      if(s.stage==='rejected'){remove('solFeePending');throw Error(s.error||'The proof was rejected before payment. Review again.');}
      if(s.stage==='paused')throw Error(s.error||'Withdrawal paused. Reopen Withdraw to resume the same request.');
      if(s.stage==='complete'){
        const last=s.done?.at(-1);if(!last||last.signature!==s.signature)throw Error('Missing payout receipt');
        const tx=await rpc('getTransaction',[s.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
        if(!tx)throw Error('Final receipt is not available yet. Resume this withdrawal.');
        const programIndex=tx.transaction.message.accountKeys.indexOf(profile.program);
        const payout=tx.transaction.message.instructions.find(i=>i.programIdIndex===programIndex&&i.accounts.length>=4);
        if(!payout)throw Error('Missing vault payment instruction');
        const job=tx.transaction.message.accountKeys[payout.accounts[2]];
        verifyPayout(tx,j.reviewed,job,profile);
        const result={...j,signature:s.signature,job,done:s.done,includedAt:s.includedAt,finalizedAt:s.finalizedAt,networkStartedAt:s.networkStartedAt,
          feeLamports:s.feeLamports,quotedFeeLamports:j.reviewed.feeLamports};
        const r={id:j.id,mode:'withdraw',chain,vault:j.reviewed.vault,asset:j.reviewed.asset,amount:j.reviewed.amount,to:j.reviewed.to,
          signature:s.signature,displayedAt:s.includedAt,confirmedAt:s.includedAt,finalized:true,elapsedMs:s.includedAt-j.approvedAt,
          proofMs:j.proofFinishedAt-j.proofStartedAt,feeLamports:j.reviewed.feeLamports,networkFeeLamports:s.feeLamports==null?null:String(s.feeLamports),feesFromVault:true,
          proofTransactions:s.done.map(x=>x.signature),timing:result};
        h.record(r);store('solLastReceipt',result);remove('solFeePending');await refresh();receipt(result);return;
      }
      await wait(1200);
    }throw Error('Confirmation is still pending. Reopen Withdraw to resume this request.');
  }
  function receipt(j){
    if(!j.reviewed.feeLamports)return legacySolanaScreens(h).receipt(j);
    dialog('NOID proof verified. Payment sent.','solana-mainnet');const r=j.reviewed;
    p(fmt(r.amount,r.asset)+' '+r.asset+' sent to '+r.to+'.');
    details([['Withdrawal fee paid from your vault',fmt(r.feeLamports)+' SOL'],
      ['Full time after approval',time(j.includedAt-j.approvedAt)],['Proof on this device',time(j.proofFinishedAt-j.proofStartedAt)],
      ['Relay submission through payout',time(j.includedAt-j.networkStartedAt)]]);
    p('Your payment and the approved relay fee were paid together after the complete NOID proof passed.');
    const a=node('a','View payment on Solscan');a.href='https://solscan.io/tx/'+j.signature+(chain==='solana-devnet'?'?cluster=devnet':'');a.target='_blank';a.rel='noreferrer';body.append(a);
    button(buttons(),'Download receipt','outline',()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(j,null,2)],{type:'application/json'}));const a=node('a');a.href=url;a.download='noid-withdrawal-'+j.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
  }
  async function resume(j){
    const view=progress(j);
    try{
      if(j.publicProof){await api('withdraw',{id:j.id,request:j.reviewed.request,context:j.reviewed.context,proof:j.publicProof});delete j.publicProof;store('solFeePending',j);}
      else await api('resume',{id:j.id});
      await monitor(j,view);
    }finally{view.stop();}
  }
  function withdraw(asset='SOL',recipient='',quantity=''){
    if(read('solMigration',null))return migration.home();
    if(read('solStream',null))return legacy.withdraw();
    const saved=read('solFeePending',null);
    if(saved){dialog('Resume withdrawal','solana-mainnet');p('Your approved withdrawal is saved. Continue it without creating a new payment.');button(buttons(),'Resume withdrawal','primary',()=>action(()=>lock(()=>resume(saved))));return;}
    dialog('Withdraw on Solana','solana-mainnet');
    const select=field('Asset','select');for(const a of ['SOL','USDC']){const o=node('option',a);o.value=a;select.append(o);}select.value=asset;select.onchange=()=>withdraw(select.value);
    p('Available in your vault: '+fmt(h.state().balances[asset],asset)+' '+asset);
    const to=field('Recipient Solana address');to.value=recipient;
    const qty=field('Amount in '+asset);qty.inputMode='decimal';qty.value=quantity;
    p('Withdrawal fees are paid from the SOL in this vault.');
    const getQuote=async max=>{
      const destination=new PublicKey(to.value.trim()).toBase58(),amount=max?'max':String(parseUnits(qty.value,asset==='SOL'?9:6));
      return checkQuote(await api('quote',{commitment:h.current().commitment,vault:h.current().vault,to:destination,asset,amount}),{asset,to:destination,amount});
    };
    button(buttons(),'Max','outline',()=>action(async()=>{const q=await getQuote(true);qty.value=fmt(q.amount,asset);}));
    button(buttons(),'Review withdrawal','primary',()=>action(async()=>{
      const q=await getQuote(false),fee=fmt(q.feeLamports)+' SOL';
      dialog('Review withdrawal','solana-mainnet');
      details([['Recipient receives',fmt(q.amount,asset)+' '+asset],['Withdrawal fee',fee],
        ['Total taken from your vault',asset==='SOL'?fmt(BigInt(q.amount)+BigInt(q.feeLamports))+' SOL':fmt(q.amount,asset)+' USDC + '+fee]]);
      p('Recipient on Solana');code(q.to);
      p('This fixed relay quote covers the network fee allowance and any account setup shown below. Temporary proof storage is funded and recovered by the relay; it is not charged to your vault.');
      if(q.quote.tokenSetup)p('New recipient USDC account included: '+fmt(q.quote.tokenSetup)+' SOL.');
      if(q.quote.vaultSetup)p('Vault account setup included: '+fmt(q.quote.vaultSetup)+' SOL.');
      p('Your passkey unlocks proof generation on this device. The complete proof must pass before the recipient and relay are paid.');
      button(buttons(),'Approve with passkey','primary',()=>action(()=>lock(async()=>{
        let approvedAt;const root=await unlock(device,()=>{approvedAt=Date.now();});
        const j={id:q.id,version:2,reviewed:q,approvedAt:approvedAt||Date.now()};const view=progress(j);
        try{
          j.proofStartedAt=Date.now();const packet=await prove(root,q.request.slice(2),q.context.slice(2));j.proofFinishedAt=Date.now();
          if(hexlify(Uint8Array.from(packet.meta.authority_commitment))!==q.commitment)throw Error('Passkey belongs to another vault.');
          root.fill(0);j.publicProof=packet.proof;store('solFeePending',j);
          await api('withdraw',{id:j.id,request:q.request,context:q.context,proof:packet.proof});delete j.publicProof;store('solFeePending',j);
          await monitor(j,view);
        }finally{root.fill(0);view.stop();}
      })));
      button(buttons(),'Back','outline',()=>withdraw(asset,q.to,fmt(q.amount,asset)));
    }));
  }
  const legacy=legacySolanaScreens({...h,api:(mode,d)=>api('legacy-'+mode,d),current:()=>h.legacyCurrent?.()||h.current(),state:()=>h.legacyState?.()||h.state()});
  const migration=migrationScreens({...h,legacyWithdraw:()=>legacy.withdraw(),legacyGas:()=>legacy.withdrawGas()});
  return {withdraw,receipt,rpc,migrate:()=>migration.home(),withdrawGas:()=>legacy.withdrawGas()};
}
