import {formatUnits} from 'ethers';
import {MAIN, tokenAddress, vaultAddress} from './sol-fee-core.mjs';
import {quoteDeposit, verifyDepositReceipt} from './sol-deposit.mjs';

// Phantom signs only an ordinary incoming token transfer. Vault withdrawals still require NOID proofs.
export function phantomDeposits(h) {
  const {api,dialog,p,code,field,buttons,button,details,node,body,action,read,store,message,refresh} = h;
  const profile = h.profile || MAIN, rpc = (method,params=[]) => api('rpc',{method,params});
  const fmt = (units, decimals=9) => formatUnits(units,decimals).replace(/\.0$/,'');
  const slot = () => 'phantomDeposit.'+h.current().vault;
  let memory;
  const pending = () => memory?.vault === h.current().vault ? memory : read(slot(),null);
  const save = value => {memory=value;store(slot(),value);};
  const provider = () => {
    const wallet = window.phantom?.solana;
    if (!wallet?.isPhantom) throw Error('Open this page in a browser with the Phantom extension, or in Phantom\u2019s browser, then try again.');
    return wallet;
  };
  const senderOf = wallet => wallet.publicKey?.toBase58();
  const link = (signature) => {
    const a = node('a','View deposit on Solscan');
    a.href = 'https://solscan.io/tx/'+encodeURIComponent(signature)+(h.devnet?'?cluster=devnet':'');
    a.target='_blank';a.rel='noreferrer';body.append(a);return a;
  };
  async function lock(fn) {
    if (!navigator.locks) throw Error('Use a current browser with Phantom to make this deposit.');
    return navigator.locks.request('noid.phantom.deposit.'+h.current().vault,{ifAvailable:true},l => {
      if (!l) throw Error('A deposit is open in another tab. Finish checking it there.');
      return fn();
    });
  }
  function checkSaved(saved) {
    const c = h.current(), commitment = c.commitment.startsWith('0x') ? c.commitment : '0x'+c.commitment;
    if (!saved || saved.vault !== c.vault || saved.vault !== vaultAddress(commitment,profile) || saved.mint !== profile.mint ||
        saved.destination !== tokenAddress(c.vault,profile.mint) || saved.source !== tokenAddress(saved.sender,profile.mint) ||
        !/^\d+$/.test(saved.amount) || BigInt(saved.amount)<=0n) throw Error('Saved deposit does not match this vault.');
    return saved;
  }
  function validateSignature(value) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value)) throw Error('Paste the Solana transaction signature from Phantom.');
    return value;
  }
  function uncertain(saved) {
    dialog('Check your Phantom deposit','solana-mainnet');
    p('Phantom did not return a transaction signature. Check its activity before trying another deposit; a payment may already have been submitted.');
    p('If Phantom shows a submitted payment, paste its transaction signature to check it.');
    const signature = field('Transaction signature');
    button(buttons(),'Check transaction','primary',() => action(async () => {
      const next={...saved,signature:validateSignature(signature.value.trim())};save(next);await monitor(next);
    }));
    const label=node('label'),check=node('input');check.type='checkbox';
    label.append(check,document.createTextNode(' I checked Phantom: this deposit was not submitted.'));body.append(label);
    button(buttons(),'Start a new deposit','outline',() => action(async () => {
      if(!check.checked)throw Error('Check Phantom activity first to avoid sending the deposit twice.');
      save(null);await open();
    }));
  }
  async function monitor(input, attempts=45) {
    const saved=checkSaved(input);
    if(!saved.signature){uncertain(saved);return;}
    validateSignature(saved.signature);
    dialog('Confirming USDC deposit','solana-mainnet');
    p(fmt(saved.amount,6)+' USDC submitted from Phantom. Waiting for Solana confirmation.');
    const bar=node('progress');bar.setAttribute('aria-label','Waiting for deposit confirmation');body.append(bar);
    link(saved.signature);p('Do not send this deposit again while confirmation is pending. You can close this window and check it later.');
    let lastError;
    for(let i=0;i<attempts;i++){
      if(!bar.isConnected) return;
      try {
        const status=(await rpc('getSignatureStatuses',[[saved.signature],{searchTransactionHistory:true}])).value[0];
        if(status?.err){
          save(null);dialog('USDC deposit failed','solana-mainnet');
          p('Solana rejected this transaction. No USDC was deposited; a network fee may have been charged.');link(saved.signature);
          button(buttons(),'Back to deposit','outline',() => action(open));return;
        }
        if(status && ['confirmed','finalized'].includes(status.confirmationStatus)){
          const tx=await rpc('getTransaction',[saved.signature,{encoding:'jsonParsed',commitment:'confirmed',maxSupportedTransactionVersion:0}]);
          if(tx){
            const receipt=verifyDepositReceipt(tx,saved);
            h.record({id:'phantom-'+saved.signature,mode:'deposit',chain:'solana-mainnet',vault:saved.vault,asset:'USDC',amount:saved.amount,
              signature:saved.signature,displayedAt:receipt.confirmedAt,confirmedAt:receipt.confirmedAt,network:'Solana',finalized:status.confirmationStatus==='finalized'});
            save(null);dialog('USDC deposited','solana-mainnet');
            p(fmt(saved.amount,6)+' USDC is confirmed in your NOID vault.');
            details([['Network','Solana '+(h.devnet?'devnet':'mainnet')],['USDC received',fmt(saved.amount,6)+' USDC'],['Network fee paid by Phantom',fmt(receipt.feeLamports)+' SOL']]);
            p('The USDC receiving account belongs to this same vault. Withdrawals use your NOID proof and the SOL held in your vault.');
            link(saved.signature);
            await refresh().catch(() => p('Balance refresh is delayed. Use Refresh on the home page to check again.'));
            return;
          }
        }
      } catch(e){lastError=e;}
      if(i+1<attempts)await new Promise(resolve=>setTimeout(resolve,h.pollMs??2000));
    }
    bar.remove();p(lastError?'Confirmation check is temporarily unavailable. Your saved transaction can be checked again.':'Confirmation is taking longer than usual. Check the saved transaction again; no new payment will be sent.');
    button(buttons(),'Check confirmation','primary',() => action(() => monitor(saved)));
  }
  async function review(wallet, sender, value) {
    if(senderOf(wallet)!==sender)throw Error('The Phantom account changed. Reconnect and review your deposit again.');
    const quoted=await quoteDeposit(rpc,{...h.current(),sender,amount:value},profile);
    if(senderOf(wallet)!==sender)throw Error('The Phantom account changed. Reconnect and review your deposit again.');
    dialog('Review USDC deposit','solana-mainnet');
    details([['Your vault receives',fmt(quoted.amount,6)+' USDC'],['Network','Solana '+(h.devnet?'devnet':'mainnet')],
      ['One-time USDC account setup',fmt(quoted.setupLamports)+' SOL'],['Estimated network fee',fmt(quoted.feeLamports)+' SOL'],
      ['Total SOL paid from Phantom',fmt(quoted.setupLamports+quoted.feeLamports)+' SOL']]);
    p('From your connected Phantom account');code(sender);p('To your NOID vault');code(quoted.vault);
    p(quoted.setupLamports ? 'Phantom will create this vault\u2019s USDC receiving account and deposit your USDC in one transaction. The setup SOL stays in that token account as storage rent.' : 'Your vault\u2019s USDC receiving account is already set up. Only the network fee is needed.');
    p('Your vault address and passkey stay the same. Phantom pays this deposit fee; keep SOL in the vault for future withdrawal fees. Review the final transaction in Phantom before approving.');
    button(buttons(),'Back','outline',() => action(open));
    button(buttons(),'Approve deposit in Phantom','primary',() => action(() => lock(async () => {
      if(pending()){await monitor(pending());return;}
      if(senderOf(wallet)!==sender)throw Error('The Phantom account changed. Reconnect and review your deposit again.');
      const fresh=await quoteDeposit(rpc,{...h.current(),sender,amount:value},profile);
      if(fresh.setupLamports+fresh.feeLamports>quoted.setupLamports+quoted.feeLamports){await review(wallet,sender,value);message('The estimated fee changed. Please review the updated amount.');return;}
      if(fresh.vault!==quoted.vault || senderOf(wallet)!==sender)throw Error('The account changed. Review the deposit again.');
      const {transaction,...saved}=fresh;saved.startedAt=Date.now();save(saved);
      dialog('Approve in Phantom','solana-mainnet');p('Confirm '+fmt(saved.amount,6)+' USDC to your NOID vault in Phantom. Setup and network fees are paid from that Phantom account.');
      let result;
      try {result=await wallet.signAndSendTransaction(transaction,{skipPreflight:false,preflightCommitment:'confirmed'});}
      catch(e){
        if(e.code===4001){save(null);await review(wallet,sender,value);message('Deposit approval cancelled. Nothing was sent.',true);return;}
        uncertain(saved);return;
      }
      const next={...saved,signature:validateSignature(result?.signature||'')};
      try{save(next);}catch{memory=next;}
      await monitor(next);
    })));
  }
  async function open() {
    if(pending()){await monitor(pending());return;}
    const wallet=provider();
    await wallet.connect();const sender=senderOf(wallet);
    if(!sender)throw Error('Connect your Phantom account to continue.');
    dialog('Deposit USDC with Phantom','solana-mainnet');
    p('Connected Phantom account');code(sender);
    const input=field('Amount in USDC');input.inputMode='decimal';input.placeholder='0.1';
    p('Phantom pays the deposit network fee and, on the first deposit, the USDC account setup. You will see the amount before approval.');
    button(buttons(),'Review deposit','primary',() => action(() => review(wallet,sender,input.value.trim())));
  }
  return {open,hasPending:()=>!!pending()};
}
