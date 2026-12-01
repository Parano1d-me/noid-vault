import {formatUnits} from 'ethers';
import {MAIN,tokenAddress} from './sol-fee-core.mjs';
import {usdcReceivingStatus,quoteUSDCSetup,verifyUSDCSetupReceipt} from './sol-deposit.mjs';
import {availableSolanaWallets} from './sol-wallet-connect.js';

export function usdcSetupScreens(h) {
  const {api,dialog,p,code,button,buttons,details,node,body,action,message,read,store,field}=h;
  const profile=h.profile||MAIN,rpc=(method,params=[])=>api('rpc',{method,params});
  const fmt=n=>formatUnits(n,9).replace(/\.0$/,'');
  const key=()=> 'usdcSetup.'+h.current().vault;
  let memory;
  const pending=()=>memory?.vault===h.current().vault?memory:read(key(),null);
  const save=v=>{memory=v;store(key(),v);};
  const status=()=>usdcReceivingStatus(rpc,h.current(),profile);
  const receiptLink=signature=>{const a=node('a','View setup transaction');a.href='https://solscan.io/tx/'+encodeURIComponent(signature)+(h.devnet?'?cluster=devnet':'');a.target='_blank';a.rel='noreferrer';body.append(a);};
  async function ready() {
    save(null);await h.onReady();
  }
  async function lock(fn) {
    if(!navigator.locks)throw Error('Use a current browser to set up USDC.');
    return navigator.locks.request('noid.phantom.deposit.'+h.current().vault,{ifAvailable:true},l=>{
      if(!l)throw Error('Another tab is setting up this vault. Check it there first.');return fn();
    });
  }
  function uncertain(saved) {
    dialog('Check USDC setup','solana-mainnet');
    p('Your wallet did not return a transaction signature. Check the account status before trying again.');
    button(buttons(),'Check account status','primary',()=>action(async()=>{
      if((await status()).ready)return ready();
      message('The receiving account is not ready yet. Check your sending wallet for a pending setup transaction.');
    }));
    const sig=field('Setup transaction signature');
    button(buttons(),'Check transaction','outline',()=>action(async()=>{
      const signature=sig.value.trim();if(!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature))throw Error('Paste the transaction signature from your wallet.');
      save({...saved,signature});await monitor(pending());
    }));
    const label=node('label'),check=node('input');check.type='checkbox';label.append(check,document.createTextNode(' I checked my wallet: setup was not submitted.'));body.append(label);
    button(buttons(),'Try setup again','outline',()=>action(async()=>{
      if(!check.checked)throw Error('Check your wallet first to avoid paying another network fee.');save(null);await h.onReady();
    }));
  }
  async function monitor(saved) {
    if(saved.vault!==h.current().vault||saved.destination!==tokenAddress(saved.vault,profile.mint)||saved.mint!==profile.mint)throw Error('The saved setup belongs to a different vault.');
    if(!saved.signature){if((await status()).ready)return ready();uncertain(saved);return;}
    if(!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(saved.signature))throw Error('Invalid setup signature.');
    dialog('Creating your USDC receiving account','solana-mainnet');
    p('Waiting for Solana confirmation. No USDC is moved during this setup.');
    const bar=node('progress');bar.setAttribute('aria-label','Confirming USDC account setup');body.append(bar);receiptLink(saved.signature);
    for(let n=0;n<(h.attempts??30);n++){
      if(!bar.isConnected)return;
      try{
        const s=(await rpc('getSignatureStatuses',[[saved.signature],{searchTransactionHistory:true}])).value[0];
        if(s?.err){save(null);dialog('USDC setup failed','solana-mainnet');p('The setup transaction failed. No USDC moved; the sending wallet may have paid a network fee.');receiptLink(saved.signature);button(buttons(),'Check setup again','outline',()=>action(h.onReady));return;}
        if(s&&['confirmed','finalized'].includes(s.confirmationStatus)){
          const tx=await rpc('getTransaction',[saved.signature,{encoding:'jsonParsed',commitment:'confirmed',maxSupportedTransactionVersion:1}]);
          if(tx){verifyUSDCSetupReceipt(tx,saved);if((await status()).ready)return ready();}
        }
      }catch{ /* Keep the saved signature and offer a read-only recheck on timeout. */ }
      if(n+1<(h.attempts??30))await new Promise(r=>setTimeout(r,h.pollMs??2000));
    }
    bar.remove();p('Confirmation is taking longer than usual. Check this setup again; no new transaction will be sent.');
    button(buttons(),'Check confirmation','primary',()=>action(()=>monitor(saved)));
  }
  async function review(account) {
    if(!account.isCurrent())throw Error('The connected wallet changed. Choose your wallet again.');
    const q=await quoteUSDCSetup(rpc,{...h.current(),sender:account.address},profile);
    if(q.ready)return ready();
    dialog('Set up USDC receiving','solana-mainnet');
    p('Create the USDC receiving account for this vault. You only need to do this once.');
    details([['Account storage',fmt(q.setupLamports)+' SOL'],['Network fee estimate',fmt(q.feeLamports)+' SOL'],['Estimated total',fmt(q.totalLamports)+' SOL']]);
    p('Paid from your connected '+account.name+' account');code(account.address);
    p('Review the final network fee in your wallet before approving. The storage SOL stays in the USDC token account. Your vault keeps ownership. This does not move any USDC or change your vault address.');
    if(!q.canAfford)p('This connected account needs '+fmt(q.totalLamports-q.balanceLamports)+' more SOL for setup. Add SOL there, then check again.');
    button(buttons(),'Choose another wallet','outline',()=>action(choose));
    button(buttons(),q.canAfford?'Approve and create USDC account':'Recheck SOL balance','primary',()=>action(()=>lock(async()=>{
      if(pending()){await monitor(pending());return;}
      if(!account.isCurrent())throw Error('The wallet account changed. Choose your wallet again.');
      const fresh=await quoteUSDCSetup(rpc,{...h.current(),sender:account.address},profile);
      if(fresh.ready)return ready();
      if(!q.canAfford||!fresh.canAfford||fresh.totalLamports>q.totalLamports){await review(account);return;}
      if(!account.isCurrent()||fresh.vault!==q.vault)throw Error('The account changed. Review setup again.');
      const {transaction,...saved}=fresh;save(saved);
      dialog('Approve USDC setup in '+account.name,'solana-mainnet');p('Approve the one-time SOL cost in your sending wallet. This transaction creates the receiving account only.');
      let signature;
      try{signature=await account.send(transaction);}catch(e){
        if(e.code===4001){save(null);await review(account);message('Setup cancelled. Nothing was sent.',true);return;}
        uncertain(saved);return;
      }
      if(!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature||'')){uncertain(saved);return;}
      try{save({...saved,signature});}catch{memory={...saved,signature};}
      await monitor(memory);
    })));
  }
  async function choose() {
    dialog('Choose a wallet for USDC setup','solana-mainnet');
    p('Use the Solana wallet you send from to pay the one-time setup cost. You will review the cost before approving.');
    const wallets=availableSolanaWallets(h.devnet?'solana:devnet':'solana:mainnet');
    if(!wallets.length){p('No compatible Solana wallet was detected. Open this site in your wallet\u2019s browser or enable its browser extension, then refresh the wallet list.');}
    for(const wallet of wallets)button(buttons(),wallet.name,'outline',()=>action(async()=>{
      const accounts=await wallet.connect();if(!accounts.length)throw Error('Select a Solana mainnet account in your wallet.');
      if(accounts.length===1)return review(accounts[0]);
      dialog('Choose the account that pays for setup','solana-mainnet');
      for(const a of accounts){code(a.address);button(buttons(),'Use this '+a.name+' account','outline',()=>action(()=>review(a)));}
    }));
    button(buttons(),'Refresh wallet list','text',()=>action(choose));
  }
  async function enter() {
    const st=await status();
    if(st.ready){save(null);return {ready:true,...st};}
    if(pending()){await monitor(pending());return {ready:false};}
    p('Set up USDC before your first deposit');
    p('Your vault needs a USDC receiving account. We will create it after you approve the one-time SOL cost.');
    details([['Account storage',fmt(st.setupLamports)+' SOL'],['Network fee','Shown before approval'],['Paid from','Your sending Solana wallet']]);
    p('This belongs to your existing vault. Once ready, you can send USDC using your wallet\u2019s normal Send screen.');
    button(buttons(),'Set up USDC receiving','primary',()=>action(choose));
    button(buttons(),'Recheck account status','outline',()=>action(async()=>{await h.onReady();}));
    return {ready:false,...st};
  }
  return {enter,status};
}
