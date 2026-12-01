import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {hexlify} from 'ethers';
import {solanaIntent} from '../src/solana-intent.mjs';

const get=p=>JSON.parse(readFileSync(p));
const live=get('evidence/solana-devnet-live.json');
const results=[];
for(const [symbol,asset] of Object.entries(live.assets)){
  for(const [i,payment] of asset.payments.entries()){
    const dir='evidence/temp/solana-public/'+symbol+'-'+(i+1);
    const meta=get(dir+'/native-proof.json'), n=get(dir+'/intent.json');
    const params=hexlify(Uint8Array.from(meta.parameter_id));
    const toHex=bytes=>hexlify(Uint8Array.from(bytes));
    const input={genesis:live.genesis,program:live.program,vault:live.vault,recipient:live.recipient,parameters:params,
      nonce:n.nonce,mint:symbol==='SOL'?null:'4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',amount:payment.units,expiry:n.expiry};
    const want={request:toHex(meta.request_id),context:toHex(meta.request_context)};
    assert.deepEqual(solanaIntent(input),want);
    results.push({input,expected:want,confirmedPayout:payment.signature});
  }
}
assert(results.length);
writeFileSync('evidence/solana-live-vectors.json',JSON.stringify(results,null,2)+'\n');
