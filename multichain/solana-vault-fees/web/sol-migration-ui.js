import {formatUnits,hexlify} from 'ethers';
import {MAIN,LEGACY_MAIN,vaultAddress,digest,verifyPayout} from './sol-fee-core.mjs';

export function checkMigration(b,c,asset,profile,legacy,relayer){
  const old=vaultAddress(c,legacy),next=vaultAddress(c,profile);
  if(!/^[a-f0-9]{32}$/.test(b.id)||b.commitment!==c||b.asset!==asset||b.oldVault!==old||b.vault!==next||
    !/^\d+$/.test(b.amount)||BigInt(b.amount)<=0n||!/^\d+$/.test(b.feeLamports)||BigInt(b.feeLamports)<=0n||b.approvals?.length!==2)throw Error('Migration review does not match your vaults');
  b.approvals.forEach((q,i)=>{
    const p=i===0?legacy:profile;
    if(q.migration!==b.id||q.id!==b.children[i]||q.commitment!==c||q.account!==relayer||q.feeLamports||
      q.profile?.program!==p.program||q.profile?.genesis!==p.genesis||q.profile?.mint!==p.mint||
      q.vault!==(i===0?old:next)||q.to!==(i===0?next:relayer)||q.asset!==(i===0?asset:'SOL')||
      q.amount!==(i===0?b.amount:b.feeLamports)||q.kind!==(i===0?'migration-transfer':'migration-fee'))throw Error('Migration destination or fee changed');
    const hash=digest(q,p);if(hash.request!==q.request||hash.context!==q.context)throw Error('Migration proof details changed');
  });return b;
}
export function migrationScreens(h){
  const profile=h.networkProfile||MAIN,legacy=h.legacyProfile||LEGACY_MAIN,relayer=h.relayer||'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
  const {api,dialog,p,code,field,buttons,button,details,node,body,action,unlock,device,prove,read,store,remove,refresh}=h;
  const fmt=(n,a='SOL')=>formatUnits(n,a==='SOL'?9:6),wait=ms=>new Promise(r=>setTimeout(r,ms));
  const lock=fn=>navigator.locks.request('noid.solana.vault-fees',{ifAvailable:true},l=>{if(!l)throw Error('Another tab is using this vault');return fn();});
  const currentCommitment=()=>h.current().commitment.startsWith('0x')?h.current().commitment:'0x'+h.current().commitment;
  async function monitor(saved){
    const b=saved.reviewed;
    checkMigration(b,currentCommitment(),b.asset,profile,legacy,relayer);
    dialog('Moving to your new Solana vault','solana-mainnet');
    const label=node('p'),bar=node('progress');label.setAttribute('role','status');bar.setAttribute('aria-label','Migration progress');body.append(label,bar);
    p('Keep this page open. If interrupted, choose Resume migration. Your saved approvals will not create a second transfer.');
    if(saved.proofs){await api('migration-submit',{id:b.id,proofs:saved.proofs});delete saved.proofs;store('solMigration',saved);}
    else await api('migration-resume',{id:b.id});
    for(let n=0;n<1800;n++){
      const s=await api('migration-status',{id:b.id});
      if(JSON.stringify(s.approvals)!==JSON.stringify(b.approvals))throw Error('Migration status differs from your approval');
      const index=s.stage==='paying-fee'?1:0,child=s.children[index];
      label.textContent=s.stage==='checking'?'Checking both complete proofs before moving funds...':s.stage==='paying-fee'?'Assets arrived. Paying the approved fee from your new vault...':'Moving '+b.asset+' directly into your new vault...';
      if(child?.progress){bar.max=child.progress.total*2;bar.value=index*child.progress.total+child.progress.index;}
      if(s.stage==='rejected')remove('solMigration');
      if(['paused','rejected'].includes(s.stage))throw Error(s.error||'Migration paused. Resume the saved approval.');
      if(s.stage==='complete'){
        const signatures=[];
        for(let i=0;i<2;i++){
          const child=s.children[i],q=b.approvals[i],pinned=i===0?legacy:profile;
          if(!child||JSON.stringify(child.reviewed)!==JSON.stringify(q))throw Error('Missing migration receipt');
          const tx=await api('rpc',{method:'getTransaction',params:[child.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]});
          if(!tx)throw Error('Final receipt pending. Resume migration to check again.');
          const keys=tx.transaction.message.accountKeys,pi=keys.indexOf(pinned.program),ix=tx.transaction.message.instructions.find(x=>x.programIdIndex===pi&&x.accounts.length>=4);
          if(!ix)throw Error('Missing migration payment instruction');
          verifyPayout(tx,q,keys[ix.accounts[2]],pinned);signatures.push(child.signature);
        }
        const r={id:b.id,mode:'migration',chain:h.chain||'solana-mainnet',vault:b.vault,fromVault:b.oldVault,asset:b.asset,amount:b.amount,feeLamports:b.feeLamports,
          signature:signatures[0],feeSignature:signatures[1],displayedAt:Date.now(),finalized:true,elapsedMs:Date.now()-saved.approvedAt};
        h.record(r);store('solMigrationReceipt',r);remove('solMigration');await refresh();
        dialog('Your vault upgrade is complete','solana-mainnet');
        p(fmt(b.amount,b.asset)+' '+b.asset+' moved to your new vault. The '+fmt(b.feeLamports)+' SOL fee was paid from that vault.');
        p('Use this new address for future Solana deposits:');code(b.vault);
        p('Your recovery code is unchanged. Other assets still in the original vault remain accessible below.');
        for(let i=0;i<2;i++){const a=node('a',i?'View fee payment':'View vault transfer');a.href='https://solscan.io/tx/'+signatures[i]+(h.chain==='solana-devnet'?'?cluster=devnet':'');a.target='_blank';a.rel='noreferrer';body.append(a,node('br'));}
        button(buttons(),'Check remaining assets','outline',()=>action(home));return;
      }
      await wait(1200);
    }throw Error('Migration is taking longer. Resume the saved approval to check its status.');
  }
  async function home(){
    const saved=read('solMigration',null);
    if(saved){dialog('Resume vault migration','solana-mainnet');p('Continue the approved transfer and fee payment without creating another transfer.');button(buttons(),'Resume migration','primary',()=>action(()=>lock(()=>monitor(saved))));return;}
    if(read('solStream',null)){dialog('Finish your previous withdrawal','solana-mainnet');p('Resume or cancel the saved withdrawal before moving this vault.');button(buttons(),'Open previous withdrawal','primary',()=>h.legacyWithdraw());return;}
    if(read('solFeePending',null))throw Error('Finish the current withdrawal before migrating.');
    const st=await api('migration-info',{commitment:currentCommitment()});
    if(st.old.vault!==vaultAddress(currentCommitment(),legacy)||st.next.vault!==h.current().vault)throw Error('Unexpected migration addresses');
    dialog('Upgrade your Solana vault','solana-mainnet');
    p('Move your assets to a vault that pays withdrawal fees from its own SOL. Your passkey and recovery code stay the same.');
    p('Original vault');code(st.old.vault);p('New deposit address');code(st.next.vault);
    details([['SOL in original vault',fmt(st.old.balances.SOL)+' SOL'],['USDC in original vault',fmt(st.old.balances.USDC,'USDC')+' USDC']]);
    const asset=field('Asset to move','select');for(const a of ['SOL','USDC']){const o=node('option',a);o.value=a;asset.append(o);}
    asset.value=BigInt(st.old.balances.SOL)>0n?'SOL':'USDC';
    p('Move SOL first so the new vault can pay the migration and future withdrawal fees. Move each asset separately.');
    button(buttons(),'Review migration','primary',()=>action(async()=>{
      const b=checkMigration(await api('migration-quote',{commitment:currentCommitment(),oldVault:st.old.vault,vault:st.next.vault,asset:asset.value}),currentCommitment(),asset.value,profile,legacy,relayer);
      dialog('Review vault migration','solana-mainnet');
      details([['Asset moved',fmt(b.amount,b.asset)+' '+b.asset],['Fixed fee from new vault',fmt(b.feeLamports)+' SOL'],['SOL retained for original account',fmt(b.oldRentLamports)+' SOL'],['New vault account minimum',fmt(b.newRentLamports)+' SOL']]);
      p('From your original vault');code(b.oldVault);p('To your new vault');code(b.vault);
      p('One passkey approval creates two NOID proofs. First your asset moves directly to the new vault, then that vault pays the displayed fee. Both proofs are checked before the transfer starts. These are separate on-chain payments; if interrupted, resume to finish.');
      p('This upgrade takes two proof sequences, so it can take longer than a normal withdrawal. No SOL is needed in a separate gas wallet.');
      button(buttons(),'Approve migration with passkey','primary',()=>action(()=>lock(async()=>{
        let approvedAt;const root=await unlock(device,()=>approvedAt=Date.now());
        const saved={reviewed:b,approvedAt:approvedAt||Date.now(),proofs:[]};
        dialog('Preparing your migration','solana-mainnet');const label=node('p'),bar=node('progress');bar.max=2;bar.value=0;body.append(label,bar);
        try{
          for(let i=0;i<2;i++){
            label.textContent='Creating NOID proof '+(i+1)+' of 2 on this device...';
            const q=b.approvals[i],packet=await prove(root,q.request.slice(2),q.context.slice(2));
            if(hexlify(Uint8Array.from(packet.meta.authority_commitment))!==b.commitment)throw Error('Passkey belongs to another vault');
            saved.proofs.push({request:q.request,context:q.context,proof:packet.proof});bar.value=i+1;
          }
          store('solMigration',saved);root.fill(0);await monitor(saved);
        }finally{root.fill(0);}
      })));
      button(buttons(),'Back','outline',()=>action(home));
    }));
    if(h.legacyGas)button(buttons(),'Manage original gas account','outline',()=>h.legacyGas());
  }
  return {home};
}
