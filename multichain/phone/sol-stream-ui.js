import {PublicKey} from '@solana/web3.js';
import {formatUnits,parseUnits,hexlify} from 'ethers';
import {MAIN,gasKey,rpcClient,quote,snapshot,digest,streamPlan,runStream,signV1,gasTransfer,closeJob,accounts,accountBytes,legacyFeeMessage} from './sol-stream.mjs';

export function solanaScreens(h) {
  const {api,dialog,p,code,field,buttons,button,details,node,body,action,unlock,device,prove,read,store,remove,refresh,copy,message}=h;
  const rpc=rpcClient(api),format=(n,a='SOL')=>formatUnits(n,a==='SOL'?9:6);
  const time=ms=>Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0');
  const emit=raw=>api('submit',{raw});
  const lock=fn=>navigator.locks ? navigator.locks.request('noid.solana.user-gas',{ifAvailable:true},l=>{if(!l)throw Error('Another tab is using your Solana gas account.');return fn();}) : Promise.reject(Error('Use a browser with Web Locks support for safe resumable withdrawals.'));
  function progressView(saved) {
    dialog('NOID withdrawal progress','solana-mainnet');
    const label=node('p','Preparing your proof on this device...'),elapsed=node('p'),bar=node('progress');
    bar.setAttribute('aria-label','Confirmed proof transactions');
    body.append(label,bar,elapsed);
    const tick=()=>{elapsed.textContent='Total since passkey approval: '+time(Date.now()-saved.approvedAt);};
    tick();const timer=setInterval(tick,1000);
    let awake,stopped=false;
    navigator.wakeLock?.request('screen').then(v=>{if(stopped)void v.release();else awake=v;}).catch(()=>{});
    p('Keep this page open and your phone awake. If interrupted, choose Withdraw to resume.');
    return {stop:()=>{stopped=true;clearInterval(timer);void awake?.release();},update:step=>{
      if(step.stage==='network'){bar.max=step.total;bar.value=step.index;label.textContent='Verifying your NOID proof on Solana: '+step.index+' of '+step.total+' transactions confirmed.';}
      else if(step.stage==='finalizing'){bar.value=bar.max;label.textContent='Payment included. Checking final confirmation and the buffer refund...';}
      else label.textContent=step.text;
    }};
  }
  async function finish(j,root,view) {
    const result=await runStream({rpc,emit,root,journal:j,save:x=>store('solStream',x),progress:view.update});
    // Fees are reconciled below from finalized receipts; do not label a quote as the actual total.
    let actual=0;
    for(const entry of j.done) {
      const tx=await rpc('getTransaction',[entry.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
      if(!tx||tx.meta.err||tx.transaction.message.accountKeys[0]!==j.reviewed.account)throw Error('Fee receipt is pending. Resume this withdrawal to complete the receipt.');
      actual+=tx.meta.fee;
    }
    result.feeLamports=actual;
    delete result.packed; // Keep compact receipts; the completed proof is already on-chain.
    const record={id:j.id,mode:'withdraw',chain:'solana-mainnet',vault:j.reviewed.vault,asset:j.reviewed.asset,amount:j.reviewed.amount,
      to:j.reviewed.to,signature:j.signature,displayedAt:j.includedAt,confirmedAt:j.includedAt,finalized:true,
      elapsedMs:j.includedAt-j.approvedAt,proofMs:j.proofFinishedAt-j.proofStartedAt,networkMs:j.includedAt-j.networkStartedAt,
      feeLamports:String(actual),userPaidGas:true,proofTransactions:j.done.map(t=>t.signature),timing:result};
    h.record(record);store('solLastReceipt',result);remove('solStream');
    await refresh();receipt(result);
  }
  function receipt(j) {
    dialog('NOID proof verified. Payment sent.','solana-mainnet');
    const r=j.reviewed;
    p(format(r.amount,r.asset)+' '+r.asset+' sent to '+r.to+'.');
    details([['Full time after passkey approval',time(j.includedAt-j.approvedAt)],['Proof on this device',time(j.proofFinishedAt-j.proofStartedAt)],
      ['Submission through payout',time(j.includedAt-j.networkStartedAt)],['Solana network fees',format(j.feeLamports)+' SOL'],
      ['Proof buffer returned to gas account',format(r.quote.bufferRent)+' SOL']]);
    const link=node('a','View payout on Solscan');link.href='https://solscan.io/tx/'+j.signature;link.target='_blank';link.rel='noreferrer';body.append(link);
    button(buttons(),'Download timing receipt','outline',()=>{
      const url=URL.createObjectURL(new Blob([JSON.stringify(j,null,2)],{type:'application/json'}));
      const a=node('a');a.href=url;a.download='noid-solana-withdrawal-'+j.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }
  async function approvedResume(j) {
    const root=await unlock(device);const view=progressView(j);
    try{await finish(j,root,view);}finally{root.fill(0);view.stop();}
  }
  async function reclaim(j) {
    const pending=j.pending;
    if(pending) {
      const status=(await rpc('getSignatureStatuses',[[pending.signature],{searchTransactionHistory:true}])).value[0];
      const expired=await rpc('getBlockHeight',[{commitment:'finalized'}])>pending.lastHeight;
      if(!(status?.confirmationStatus==='finalized'||(!status&&expired)))throw Error('A submitted transaction is still live. Wait for it to finalize or expire before reclaiming the buffer.');
    }
    const [entry]=(await accounts(rpc,[j.job],'finalized')).value;
    if(!entry){remove('solStream');await refresh();message('No proof buffer remains. Check Activity for any completed payment.');return;}
    if(entry.owner!==MAIN.program||new PublicKey(accountBytes(entry).subarray(49,81)).toBase58()!==j.reviewed.account)throw Error('Unexpected proof buffer owner');
    const root=await unlock(device),key=await gasKey(root);root.fill(0);
    try {
      if(key.address!==j.reviewed.account)throw Error('Wrong gas account');
      await single(key,[closeJob(key.address,j.job)],'solAbort');
      remove('solStream');await refresh();message('Proof buffer returned to your gas account. You can review a new withdrawal.');
    }finally{key.destroy();}
  }
  function withdraw(asset='SOL',recipient='',quantity='') {
    const saved=read('solStream',null);
    if(saved) {
      dialog('Resume Solana withdrawal','solana-mainnet');
      p(format(saved.reviewed.amount,saved.reviewed.asset)+' '+saved.reviewed.asset+' to '+saved.reviewed.to);
      p('Progress is saved on this browser. Resume the same withdrawal to avoid starting again.');
      button(buttons(),'Resume with passkey','primary',()=>action(()=>lock(()=>approvedResume(saved))));
      button(buttons(),'Cancel and reclaim proof buffer','outline',()=>action(()=>lock(()=>reclaim(saved))));return;
    }
    const state=h.state();
    dialog('Withdraw on Solana','solana-mainnet');
    const select=field('Asset','select');for(const a of ['SOL','USDC']){const o=node('option',a);o.value=a;select.append(o);}select.value=asset;select.onchange=()=>withdraw(select.value);
    p('Available: '+format(state.balances[asset],asset)+' '+asset);
    const to=field('Recipient Solana address');to.value=recipient;
    const qty=field('Amount in '+asset);qty.inputMode='decimal';qty.value=quantity;
    button(buttons(),'Max','outline',()=>{qty.value=format(state.balances[asset],asset);});
    p('Your own gas account pays Solana fees. The proof buffer temporarily uses SOL and returns it after withdrawal.');
    code(h.gasAddress());button(buttons(),'Copy gas account address','text',()=>copy(h.gasAddress()));
    button(buttons(),'Review withdrawal','primary',()=>action(async()=>{
      const destination=new PublicKey(to.value.trim()).toBase58(),units=parseUnits(qty.value,asset==='SOL'?9:6);
      const st=await snapshot(rpc,'0x'+h.current().commitment);
      if(units<=0n||units>BigInt(st.balances[asset]))throw Error('Amount exceeds the vault balance.');
      const q=await quote(rpc,st,h.gasAddress(),destination,asset);
      if(asset==='SOL'&&units<BigInt(q.minimumRecipientLamports))throw Error('This recipient needs at least '+format(q.minimumRecipientLamports)+' SOL to meet Solana\'s account minimum.');
      const r={commitment:'0x'+h.current().commitment,vault:st.vault,initialized:st.initialized,nonce:st.nonce,
        account:h.gasAddress(),asset,to:destination,amount:String(units),expiry:String(await rpc('getSlot',[{commitment:'confirmed'}])+60000),quote:q};
      const hashes=digest(r);
      dialog('Review withdrawal','solana-mainnet');
      details([['Recipient',destination],['Recipient receives',format(units,asset)+' '+asset],['Temporary proof buffer (returned)',format(q.bufferRent)+' SOL'],
        ['Maximum network fee allowance',format(q.maxFees)+' SOL'],['One-time vault account rent',format(q.vaultSetup)+' SOL'],['New recipient token account',format(q.tokenSetup)+' SOL'],
        ['Gas account balance',format(q.balance)+' SOL'],['Gas account balance required',format(q.required)+' SOL']]);
      p('The fee allowance is conservative. You pay the actual network fees. Token-account rent, if needed, remains with the recipient. No central wallet pays your gas.');
      p('Proof generation happens in this browser. The latest devnet submission took about 2 minutes, excluding proof generation. This screen will measure both.');
      if(q.balance<q.required){p('Add '+format(q.required-q.balance)+' SOL to your gas account, then review again.');code(r.account);}
      else button(buttons(),'Approve with passkey','primary',()=>action(()=>lock(async()=>{
        if(read('solStream',null))throw Error('Resume the existing withdrawal first.');
        let approvedAt;const root=await unlock(device,()=>{approvedAt=Date.now();});
        const id=crypto.randomUUID().replaceAll('-',''),j={version:1,id,reviewed:r,approvedAt:approvedAt||Date.now(),done:[],pending:null,
          timingScope:'This browser, from passkey approval through on-chain payout, including local proof generation.',
          device:{userAgent:navigator.userAgent,touchPoints:navigator.maxTouchPoints}};
        const view=progressView(j);
        try{
          j.proofStartedAt=Date.now();
          const packet=await prove(root,hashes.request.slice(2),hashes.context.slice(2));j.proofFinishedAt=Date.now();
          if(hexlify(Uint8Array.from(packet.meta.authority_commitment))!==r.commitment)throw Error('Passkey belongs to another vault.');
          view.update({text:'Preparing the proof transactions...'});
          j.packed=await api('pack',{request:hashes.request.slice(2),proof:packet.proof});
          const job=await gasKey(root,id);j.job=job.address;job.destroy();
          streamPlan(r,j.packed,j.job);store('solStream',j);
          await finish(j,root,view);
        }finally{root.fill(0);view.stop();}
      })));
      button(buttons(),'Back','outline',()=>withdraw(asset,destination,qty.value));
    }));
  }
  async function single(key,instructions,slot) {
    let saved=read(slot,null);
    if(!saved){const bh=(await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;saved={...signV1(key.address,instructions,bh.blockhash,[key]),lastHeight:bh.lastValidBlockHeight};store(slot,saved);}
    for(let i=0;i<150;i++) {
      const s=(await rpc('getSignatureStatuses',[[saved.signature],{searchTransactionHistory:true}])).value[0];
      if(s?.err)throw Error('Transaction rejected. Keep its receipt before retrying.');
      if(s?.confirmationStatus==='finalized'){remove(slot);return saved.signature;}
      if(i%5===0)await emit(saved.raw);
      await new Promise(r=>setTimeout(r,1000));
    }
    throw Error('Confirmation pending. Use the same action to resume the saved transaction.');
  }
  function withdrawGas() {
    if(read('solStream',null))return withdraw();
    dialog('Withdraw gas account SOL','solana-mainnet');
    p('This is the SOL used for network fees, separate from your NOID-protected vault.');
    const to=field('Recipient Solana address'),qty=field('Amount in SOL');qty.inputMode='decimal';
    const review=async max=>{
      const dest=new PublicKey(to.value.trim()).toBase58(),account=h.gasAddress();
      if(dest===account)throw Error('Choose another recipient.');
      const bh=(await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;
      const fee=(await rpc('getFeeForMessage',[legacyFeeMessage(account,bh.blockhash),{commitment:'confirmed'}])).value;
      const balance=(await rpc('getBalance',[account,{commitment:'confirmed'}])).value;
      const n=max?BigInt(balance-fee):parseUnits(qty.value,9);
      if(n<=0n||n+BigInt(fee)>BigInt(balance))throw Error('Insufficient SOL including the network fee.');
      dialog('Review gas account transfer','solana-mainnet');details([['To',dest],['Amount',format(n)+' SOL'],['Network fee',format(fee)+' SOL']]);
      button(buttons(),'Approve with passkey','primary',()=>action(()=>lock(async()=>{
        const root=await unlock(device),key=await gasKey(root);root.fill(0);
        try{const sig=await single(key,[gasTransfer(account,dest,n)],'solGasTransfer');await refresh();message('Gas account transfer finalized: '+sig);}
        finally{key.destroy();}
      })));
    };
    button(buttons(),'Review','primary',()=>action(()=>review(false)));
    button(buttons(),'Send maximum','outline',()=>action(()=>review(true)));
  }
  return {withdraw,withdrawGas,receipt,rpc};
}
