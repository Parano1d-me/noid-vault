import {PublicKey} from '@solana/web3.js';
import {formatUnits,parseUnits,hexlify} from 'ethers';
import {MAIN,vaultAddress,digest,verifyPayout,rpcClient} from './sol-fee-core.mjs';
export function checkBundle(b,c,profile,relayer,{asset,to,amount}={}){
  if(!/^[a-f0-9]{32}$/.test(b.id)||b.version!==3||b.commitment!==c||b.vault!==vaultAddress(c,profile)||
    !['SOL','USDC'].includes(b.asset)||[b.vault,relayer].includes(b.to)||new PublicKey(b.to).toBase58()!==b.to||
    !/^\d+$/.test(b.amount)||BigInt(b.amount)<=0n||!/^\d+$/.test(b.feeLamports)||BigInt(b.feeLamports)<=0n||b.approvals?.length!==2)throw Error('Withdrawal quote does not match this vault');
  if(asset&&b.asset!==asset||to&&b.to!==to||amount&&amount!=='max'&&b.amount!==amount)throw Error('Withdrawal amount or recipient changed');
  b.approvals.forEach((q,i)=>{
    if(q.bundle!==b.id||q.id!==b.children[i]||q.commitment!==c||q.vault!==b.vault||q.account!==relayer||q.feeLamports||
      q.profile?.program!==profile.program||q.profile?.genesis!==profile.genesis||q.profile?.mint!==profile.mint||
      q.to!==(i?relayer:b.to)||q.asset!==(i?'SOL':b.asset)||q.amount!==(i?b.feeLamports:b.amount)||q.kind!==(i?'migration-fee':'withdraw')||
      i&&BigInt(q.nonce)!==BigInt(b.approvals[0].nonce)+1n)throw Error('Withdrawal or fee authorization changed');
    const hash=digest(q,profile);if(hash.request!==q.request||hash.context!==q.context)throw Error('Withdrawal proof details changed');
  });return b;
}
export function solanaScreens(h){
  const profile=h.networkProfile||MAIN,relayer=h.relayer||'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi',chain=h.chain||'solana-mainnet';
  const {api,dialog,p,code,field,buttons,button,details,node,body,action,unlock,device,prove,read,store,remove,refresh}=h;
  const rpc=rpcClient(api),fmt=(n,a='SOL')=>formatUnits(n,a==='SOL'?9:6),wait=ms=>new Promise(r=>setTimeout(r,ms));
  const time=ms=>Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0');
  const c=()=>h.current().commitment.startsWith('0x')?h.current().commitment:'0x'+h.current().commitment;
  const lock=fn=>navigator.locks?navigator.locks.request('noid.solana.vault-fees',{ifAvailable:true},l=>{if(!l)throw Error('Another tab is using this vault');return fn();}):Promise.reject(Error('Use a current browser to submit this withdrawal.'));
  const slot='solFeePendingV3';
  const estimatedTime='About 6\u20138 minutes after approval';
  function proofStage(title,description,generating=false){
    const panel=node('div',undefined,'proof-progress withdrawal-proof'),mark=node('span',undefined,'noid-progress-mark'+(generating?' pulse':'')),logo=node('img');
    logo.src='noid-logo.png';logo.alt='NOID';mark.append(logo);
    const words=node('div'),label=node('strong',title),detail=node('p',description);
    label.setAttribute('role','status');words.append(label,detail);panel.append(mark,words);body.append(panel);return {label,detail};
  }
  function showTiming(approvedAt){
    const estimate=node('p'),elapsed=node('p',undefined,'proof-elapsed'),feeElapsed=node('p',undefined,'proof-elapsed'),hint=node('p',undefined,'muted');
    let paymentAt=null;feeElapsed.hidden=true;
    estimate.append(node('strong','Estimated total, including fee confirmation: '+estimatedTime.toLowerCase()+'.'));body.append(estimate,elapsed,feeElapsed,hint);
    const update=()=>{
      const duration=approvedAt?Math.max(0,Date.now()-approvedAt):null;
      elapsed.textContent=paymentAt
        ?(approvedAt?'Payment confirmed after '+time(Math.max(0,paymentAt-approvedAt))+'.':'Payment confirmed.')
        :duration==null?'Resumed withdrawal: checking saved progress.':'Time since approval: '+time(duration);
      feeElapsed.hidden=!paymentAt;
      if(paymentAt)feeElapsed.textContent='Finishing fee confirmation: '+time(Math.max(0,Date.now()-paymentAt));
      hint.textContent=duration!=null&&duration>=8*60000
        ?(paymentAt?'Fee confirmation is taking longer than estimated. Your payment has already been sent.':'This is taking longer than estimated. Keep this page open while we check progress.')
        :paymentAt?'The final receipt appears when fee confirmation finishes.':'Your recipient may receive the funds earlier. Slower devices or network delays can take longer.';
    };
    update();const timer=setInterval(update,1000);
    return {stop:()=>clearInterval(timer),paymentConfirmed:at=>{if(!paymentAt)paymentAt=at||Date.now();update();}};
  }
  function link(text,signature){const a=node('a',text);a.href='https://solscan.io/tx/'+signature+(chain==='solana-devnet'?'?cluster=devnet':'');a.target='_blank';a.rel='noreferrer';body.append(a,node('br'));}
  function receipt(j){
    if(j.version!==3){dialog('Withdrawal receipt','solana-mainnet');p('This receipt was saved by an earlier version of the wallet. The transaction is listed under Activity.');return;}
    const b=j.reviewed;dialog(b.asset+' withdrawal complete','solana-mainnet');
    proofStage('NOID proofs verified on Solana','Your payment and its approved fee have both been confirmed.');
    p(fmt(b.amount,b.asset)+' '+b.asset+' sent to '+b.to+'.');
    const rows=[['Fee paid from vault SOL',fmt(b.feeLamports)+' SOL']];
    if(j.approvedAt){rows.push(['Recipient paid after',time(j.paymentAt-j.approvedAt)],['Payment and fee completed after',time(j.completedAt-j.approvedAt)]);}
    if(j.proofMs!=null)rows.push(['Proofs on this device',time(j.proofMs)]);
    details(rows);p('Both complete NOID proofs were verified by the existing Solana program. Your vault address is unchanged.');
    link('View recipient payment',j.signature);link('View fee payment',j.feeSignature);
    button(buttons(),'Download receipt','outline',()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(j,null,2)],{type:'application/json'}));const a=node('a');a.href=url;a.download='noid-withdrawal-'+b.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
  }
  async function monitor(saved){
    const b=checkBundle(saved.reviewed,c(),profile,relayer);
    dialog(b.asset+' withdrawal','solana-mainnet');
    const {label,detail}=proofStage('Checking your NOID proofs','Your device generated two proofs with NOID technology. Solana verifies them before releasing funds.');
    const bar=node('progress');bar.setAttribute('aria-label','Payment and fee verification progress');body.append(bar);
    const paymentLink=node('a','View '+b.asset+' payment on Solscan');paymentLink.target='_blank';paymentLink.rel='noreferrer';paymentLink.hidden=true;body.append(paymentLink);
    const timing=showTiming(saved.approvedAt);
    p('The approved fee is paid from SOL in your vault. You can resume this withdrawal if interrupted.');
    try{
      if(saved.proofs){await api('withdraw',{id:b.id,proofs:saved.proofs});delete saved.proofs;store(slot,saved);}
      else await api('resume',{id:b.id});
      for(let n=0;n<1800;n++){
        const s=await api('status',{id:b.id});if(JSON.stringify(s.approvals)!==JSON.stringify(b.approvals))throw Error('Status differs from your approval');
        const i=s.stage==='paying-fee'?1:0,child=s.children[i];
        const paid=s.children[0]?.stage==='complete'&&s.children[0]?.signature;
        label.textContent=paid?fmt(b.amount,b.asset)+' '+b.asset+' sent':s.stage==='checking'?'Checking your NOID proofs':'Solana is verifying your NOID payment proof';
        detail.textContent=paid?'Your payment is complete. Solana is verifying the second NOID proof to pay the fee you approved.':s.stage==='checking'?'Both proofs were generated on your device. Checking them before submission.':'NOID generated the proof on your device. Solana checks it before sending your '+b.asset+'.';
        if(paid){timing.paymentConfirmed(s.children[0].includedAt);paymentLink.href='https://solscan.io/tx/'+encodeURIComponent(s.children[0].signature)+(chain==='solana-devnet'?'?cluster=devnet':'');paymentLink.hidden=false;}
        if(child?.progress){bar.max=2*child.progress.total;bar.value=i*child.progress.total+child.progress.index;}
        if(s.stage==='rejected')remove(slot);
        if(['paused','rejected'].includes(s.stage))throw Error(s.error||'Withdrawal paused. Resume the saved approval.');
        if(s.stage==='complete'){
          const signatures=[];
          for(let k=0;k<2;k++){
            const part=s.children[k],q=b.approvals[k];if(!part||JSON.stringify(part.reviewed)!==JSON.stringify(q))throw Error('Missing withdrawal receipt');
            const tx=await rpc('getTransaction',[part.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
            if(!tx)throw Error('Final receipt is pending. Resume to check again.');
            const keys=tx.transaction.message.accountKeys,pi=keys.indexOf(profile.program),ix=tx.transaction.message.instructions.find(x=>x.programIdIndex===pi&&x.accounts.length>=4);
            if(!ix)throw Error('Missing vault payment instruction');verifyPayout(tx,q,keys[ix.accounts[2]],profile);signatures.push(part.signature);
          }
          const j={version:3,reviewed:b,approvedAt:saved.approvedAt,proofMs:saved.proofMs,paymentAt:s.children[0].includedAt,
            completedAt:s.children[1].includedAt,signature:signatures[0],feeSignature:signatures[1],proofTransactions:s.children.flatMap(x=>x.done.map(t=>t.signature))};
          const networkFee=s.children.every(x=>x.feeLamports!=null)?String(s.children.reduce((n,x)=>n+x.feeLamports,0)):null;
          h.record({id:b.id,mode:'withdraw',chain,vault:b.vault,asset:b.asset,amount:b.amount,to:b.to,signature:j.signature,feeSignature:j.feeSignature,
            displayedAt:j.paymentAt,confirmedAt:j.paymentAt,finalized:true,elapsedMs:saved.approvedAt?j.completedAt-saved.approvedAt:null,proofMs:saved.proofMs,
            feeLamports:b.feeLamports,networkFeeLamports:networkFee,feesFromVault:true,proofTransactions:j.proofTransactions,timing:j});
          store('solLastReceipt',j);remove(slot);await refresh();receipt(j);return;
        }
        await wait(1200);
      }throw Error('Confirmation is taking longer. Resume the saved withdrawal to check again.');
    }finally{timing.stop();}
  }
  async function withdraw(asset='SOL',recipient='',quantity=''){
    let saved=read(slot,null);
    if(!saved){const pending=await api('pending',{commitment:c()});if(pending.length){
      const b=pending[0];b.children=b.approvals.map(q=>q.id);checkBundle(b,c(),profile,relayer);saved={reviewed:b,restored:true};store(slot,saved);
    }}
    if(saved){dialog('Resume '+saved.reviewed.asset+' withdrawal','solana-mainnet');p('Finish your saved payment and fee approval without creating another transfer.');button(buttons(),'Resume withdrawal','primary',()=>action(()=>lock(()=>monitor(saved))));return;}
    dialog('Withdraw '+asset+' on Solana','solana-mainnet');
    const select=field('Asset','select');for(const a of ['SOL','USDC']){const o=node('option',a);o.value=a;select.append(o);}select.value=asset;select.onchange=()=>action(()=>withdraw(select.value));
    p('Available: '+fmt(h.state().balances[asset],asset)+' '+asset);
    const to=field('Recipient Solana address');to.value=recipient;const qty=field('Amount in '+asset);qty.inputMode='decimal';qty.value=quantity;
    p('The fee is paid from SOL in this vault.');
    p('Estimated total: '+estimatedTime.toLowerCase()+'. Your device generates NOID proofs, then Solana verifies them to send your payment and pay the fee.');
    const getQuote=async max=>{
      const destination=new PublicKey(to.value.trim()).toBase58(),amount=max?'max':String(parseUnits(qty.value,asset==='SOL'?9:6));
      return checkBundle(await api('quote',{commitment:c(),vault:h.current().vault,to:destination,asset,amount}),c(),profile,relayer,{asset,to:destination,amount});
    };
    button(buttons(),'Max','outline',()=>action(async()=>{const b=await getQuote(true);qty.value=fmt(b.amount,asset);}));
    button(buttons(),'Review withdrawal','primary',()=>action(async()=>{
      const b=await getQuote(false),fee=fmt(b.feeLamports)+' SOL';dialog('Review '+asset+' withdrawal','solana-mainnet');
      details([['Recipient receives',fmt(b.amount,asset)+' '+asset],['Fixed withdrawal fee',fee],['Total from your vault',asset==='SOL'?fmt(BigInt(b.amount)+BigInt(b.feeLamports))+' SOL':fmt(b.amount,asset)+' USDC + '+fee],['Estimated total time',estimatedTime]]);
      p('Recipient on Solana');code(b.to);
      p('Approve once. NOID technology generates two proofs on your device. Solana verifies the first to send your '+asset+', then verifies the second to pay the approved fee from your vault. These are separate payments; resume if interrupted.');
      p('Your recipient may receive the funds before the fee proof finishes. Slower devices or network delays can take longer than the estimate.');
      p('The fixed quote includes a network fee allowance for both proofs. Reusable proof storage is fronted and recovered by the relay.');
      if(b.quote.tokenSetup)p('Includes a new recipient USDC account: '+fmt(b.quote.tokenSetup)+' SOL.');
      button(buttons(),'Approve with passkey','primary',()=>action(()=>lock(async()=>{
        let approvedAt;const root=await unlock(device,()=>approvedAt=Date.now()),saved={reviewed:b,approvedAt:approvedAt||Date.now(),proofs:[]};
        dialog(b.asset+' withdrawal','solana-mainnet');
        const {detail}=proofStage('NOID is generating your proofs','Creating proof 1 of 2 on this device...',true),bar=node('progress');
        bar.setAttribute('aria-label','NOID proof generation');bar.max=2;bar.value=0;body.append(bar);
        const timing=showTiming(saved.approvedAt),start=Date.now();
        try{
          for(let i=0;i<2;i++){
            detail.textContent='Creating proof '+(i+1)+' of 2 on this device: '+(i?'authorize the withdrawal fee.':'authorize your '+b.asset+' payment.');const q=b.approvals[i],packet=await prove(root,q.request.slice(2),q.context.slice(2));
            if(hexlify(Uint8Array.from(packet.meta.authority_commitment))!==b.commitment)throw Error('Passkey belongs to another vault');
            saved.proofs.push({request:q.request,context:q.context,proof:packet.proof});bar.value=i+1;
          }
          saved.proofMs=Date.now()-start;root.fill(0);store(slot,saved);timing.stop();await monitor(saved);
        }finally{timing.stop();root.fill(0);}
      })));
      button(buttons(),'Back','outline',()=>action(()=>withdraw(asset,b.to,fmt(b.amount,asset))));
    }));
  }
  return {withdraw,receipt,rpc};
}
