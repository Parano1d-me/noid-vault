// Isolated public-devnet UI acceptance harness; never shipped as production UI.
import {solanaScreens} from './web/sol-fee-ui.js';
import {vaultAddress,tokenAddress} from './web/sol-fee-core.mjs';
import {backup,restore,enroll,unlock} from './web/device.js';
import {hexlify,sha256,toUtf8Bytes} from 'ethers';
import publicFixture from './public-devnet/public.json' with {type:'json'};
const profile={genesis:'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',program:'DrLK9cVnzRnPLSZDS3ecRkzdiTJ5o9Wh6Lrw2fMqTHXg',mint:'4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'};
const chain='solana-devnet',device='noid.isolated.devnet.browser',domain=sha256(toUtf8Bytes('NOID-Reserve/v2/network/SOL/'+profile.genesis)).slice(2);
const body=document.querySelector('#sheet-body'),sheet=document.querySelector('#sheet');
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;}
const p=text=>body.append(node('p',text)),code=text=>body.append(node('div',text,'code'));
const button=(parent,text,cls,fn)=>{const b=node('button',text,cls);b.onclick=fn;parent.append(b);return b;};
function buttons(){const e=node('div',undefined,'actions');body.append(e);return e;}
function dialog(title){body.replaceChildren();document.querySelector('#sheet-title').textContent=title;if(!sheet.open)sheet.showModal();}
function field(label,type='input'){const l=node('label',label),e=node(type);e.id='field-'+body.querySelectorAll('label').length;l.htmlFor=e.id;body.append(l,e);return e;}
function details(rows){const dl=node('dl',undefined,'details');for(const [k,v] of rows)dl.append(node('dt',k),node('dd',v));body.append(dl);}
const read=(k,v)=>JSON.parse(localStorage.getItem(k))??v,store=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
async function api(mode,d={}){const r=await fetch('/api/'+chain+'/'+mode,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chain,...d})});const out=await r.json();if(!r.ok)throw Error(out.error);return out;}
function prove(root,request='0'.repeat(64),context='0'.repeat(64)){
 const w=new Worker('worker.js');return new Promise((resolve,reject)=>{w.onerror=e=>{w.terminate();reject(Error(e.message));};w.onmessage=({data})=>{w.terminate();data.error?reject(Error(data.error)):resolve(data);};w.postMessage({root,request,context,network:domain});});
}
let current,state,recovery,record,setupBusy=false;
async function refresh(){state=await api('info',{commitment:current.commitment});if(state.vault!==current.vault)throw Error('Vault mismatch');}
async function setup(root){
 try{const {meta}=await prove(root);const c=hexlify(Uint8Array.from(meta.authority_commitment));
 current={commitment:c.slice(2),vault:vaultAddress(c,profile)};recovery=await backup(root);await enroll(root,device);await refresh();}
 finally{root.fill(0);}
}
async function action(fn){document.querySelector('#error').textContent='';try{await fn();}catch(e){document.querySelector('#error').textContent=e.message;}}
const screens=solanaScreens({api,dialog,p,code,field,buttons,button,details,node,body,action,unlock,device,prove,read,store,
 remove:k=>localStorage.removeItem(k),refresh,message:p,current:()=>current,state:()=>state,
 networkProfile:profile,chain,relayer:'3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v',record:r=>record=r});
window.qa={public:()=>current?{commitment:'0x'+current.commitment,vault:current.vault,tokenAccount:tokenAddress(current.vault,profile.mint),recipient:publicFixture.recipient}:null,
 exportRecovery:()=>recovery,record:()=>record,balances:()=>state?.balances,
 open:async asset=>{record=null;await refresh();screens.withdraw(asset);}};
document.querySelector('#create').onclick=()=>action(async()=>{if(setupBusy)return;setupBusy=true;try{await setup(crypto.getRandomValues(new Uint8Array(32)));}finally{setupBusy=false;}});
document.querySelector('#restore').onclick=()=>action(async()=>{const field=document.querySelector('#recovery');const root=await restore(field.value);field.value='';await setup(root);});
