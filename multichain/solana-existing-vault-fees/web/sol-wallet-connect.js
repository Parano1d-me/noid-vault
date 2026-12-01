import {encodeBase58} from 'ethers';

// Wallet Standard discovery. Registration only; connecting and signing require explicit user clicks.
const registered=new Set();
const register=(...wallets)=>{wallets.forEach(w=>registered.add(w));return()=>wallets.forEach(w=>registered.delete(w));};
const registration=Object.freeze({register});
if(typeof window!=='undefined'){
  window.addEventListener('wallet-standard:register-wallet',e=>{if(typeof e.detail==='function')e.detail(registration);});
  class Ready extends Event {get detail(){return registration;}}
  window.dispatchEvent(new Ready('wallet-standard:app-ready'));
}
const sendFeature='solana:signAndSendTransaction';
export function availableSolanaWallets(chain='solana:mainnet') {
  const result=[];
  for(const wallet of registered){
    const feature=wallet.features?.[sendFeature];
    if(!wallet.chains?.includes(chain)||!wallet.features?.['standard:connect']||!feature?.supportedTransactionVersions?.includes('legacy'))continue;
    result.push({name:wallet.name,connect:async()=>{
      await wallet.features['standard:connect'].connect();
      return wallet.accounts.filter(a=>a.chains.includes(chain)&&a.features.includes(sendFeature)).map(account=>({
        name:wallet.name,address:account.address,
        isCurrent:()=>wallet.accounts.some(a=>a.address===account.address&&a.chains.includes(chain)&&a.features.includes(sendFeature)),
        send:async transaction=>{
          const selected=wallet.accounts.find(a=>a.address===account.address&&a.chains.includes(chain)&&a.features.includes(sendFeature));
          if(!selected)throw Error('The wallet account changed. Reconnect and review setup again.');
          const outputs=await feature.signAndSendTransaction({account:selected,chain,
            transaction:transaction.serialize({requireAllSignatures:false,verifySignatures:false}),options:{skipPreflight:false,preflightCommitment:'confirmed',commitment:'confirmed'}});
          if(outputs.length!==1||outputs[0]?.signature?.length!==64)throw Error('The wallet did not return a transaction signature.');
          return encodeBase58(outputs[0].signature);
        }
      }));
    }});
  }
  // Older Phantom versions may expose the injected provider without Wallet Standard registration.
  const phantom=globalThis.window?.phantom?.solana;
  if(phantom?.isPhantom&&!result.some(w=>w.name==='Phantom'))result.push({name:'Phantom',connect:async()=>{
    await phantom.connect();const address=phantom.publicKey?.toBase58();if(!address)throw Error('Connect a Solana account.');
    return [{name:'Phantom',address,isCurrent:()=>phantom.publicKey?.toBase58()===address,
      send:async transaction=>(await phantom.signAndSendTransaction(transaction,{skipPreflight:false,preflightCommitment:'confirmed'})).signature}];
  }});
  return result;
}
