import {solanaScreens} from './web/sol-fee-ui.js';
import {MAIN,LEGACY_MAIN,digest,vaultAddress} from './web/sol-fee-core.mjs';
const commitment='11'.repeat(32),current={commitment,vault:vaultAddress('0x'+commitment)};
const state={balances:{SOL:'98943360',USDC:'1000000'}};
const body=document.querySelector('#sheet-body'),sheet=document.querySelector('#sheet');
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;}
const p=text=>body.append(node('p',text)),code=text=>body.append(node('div',text,'code'));
const button=(parent,text,cls,fn)=>{const b=node('button',text,cls);b.onclick=fn;parent.append(b);return b;};
function buttons(){const e=node('div',undefined,'actions');body.append(e);return e;}
function dialog(title){body.replaceChildren();document.querySelector('#sheet-title').textContent=title;if(!sheet.open)sheet.showModal();}
function field(label,type='input'){const l=node('label',label),e=node(type);e.id='field-'+body.querySelectorAll('label').length;l.htmlFor=e.id;body.append(l,e);return e;}
function details(rows){const dl=node('dl',undefined,'details');for(const [k,v] of rows)dl.append(node('dt',k),node('dd',v));body.append(dl);}
let quoteCount=0,proofCount=0;
async function api(mode,d){
 if(mode==='migration-info')return {old:{vault:vaultAddress('0x'+commitment,LEGACY_MAIN),balances:{SOL:'98943360',USDC:'1000000'}},next:{vault:current.vault}};
 if(mode==='migration-quote'){
   const b={id:'33'.repeat(16),commitment:'0x'+commitment,asset:d.asset,oldVault:d.oldVault,vault:current.vault,amount:d.asset==='SOL'?'98943360':'1000000',feeLamports:'1540000',oldRentLamports:'1056640',newRentLamports:'1056640',children:['44'.repeat(16),'55'.repeat(16)]};
   b.approvals=[0,1].map(i=>{const q={id:b.children[i],migration:b.id,commitment:b.commitment,account:'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi',
     profile:i?MAIN:LEGACY_MAIN,vault:i?b.vault:b.oldVault,to:i?'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi':b.vault,asset:i?'SOL':b.asset,amount:i?b.feeLamports:b.amount,
     kind:i?'migration-fee':'migration-transfer',nonce:'0',expiry:'60000'};Object.assign(q,digest(q,q.profile));return q;});return b;
 }
 if(mode!=='quote')throw Error('Unexpected test action');quoteCount++;
 const fee='770000',amount=d.amount==='max'?String(BigInt(state.balances[d.asset])-(d.asset==='SOL'?BigInt(fee):0n)):d.amount;
 if(BigInt(state.balances.SOL)<BigInt(fee)+(d.asset==='SOL'?BigInt(amount):0n))throw Error('Not enough SOL in the vault for this payment and its fee.');
 const q={id:'22'.repeat(16),vault:current.vault,commitment:'0x'+commitment,asset:d.asset,to:d.to,amount,
  account:'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi',feeLamports:fee,profile:MAIN,nonce:'0',expiry:'60000',
  quote:{maxFees:770000,tokenSetup:0,vaultSetup:0,bufferRent:56032400}};
 Object.assign(q,digest(q));return q;
}
const screens=solanaScreens({api,dialog,p,code,field,buttons,button,details,node,body,
 action:async fn=>{document.querySelector('#error').textContent='';try{await fn();}catch(e){document.querySelector('#error').textContent=e.message;}},
 unlock:()=>{throw Error('No real passkeys or funds in UI test');},device:'test',prove:()=>{proofCount++;throw Error('Not requested');},
 read:()=>null,store:()=>{},remove:()=>{},refresh:()=>{},message:p,current:()=>current,state:()=>state});
window.qa={open:asset=>screens.withdraw(asset),migrate:()=>screens.migrate(),setSOL:n=>state.balances.SOL=n,stats:()=>({quoteCount,proofCount})};
screens.withdraw('SOL');
