import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {solanaIntent} from '../src/solana-intent.mjs';
import {networks} from '../src/networks.mjs';

test('mainnet proof binds the exact relay and SOL fee', () => {
  const base = { ...examples[0].input, genesis: networks.solana.id };
  const fee = { relayer: base.recipient, feeLamports: '600000' };
  const signed = solanaIntent({ ...base, ...fee });
  for (const change of [{}, { ...fee, feeLamports: '600001' }, { ...fee, relayer: base.program }]) {
    const changed = solanaIntent({ ...base, ...change });
    assert.notEqual(changed.request, signed.request);
    assert.notEqual(changed.context, signed.context);
  }
  assert.throws(() => solanaIntent({ ...base, feeLamports: '1' }));
  assert.throws(() => solanaIntent({ ...base, ...fee, feeLamports: '0' }));
});

const examples=JSON.parse(readFileSync(new URL('../evidence/solana-live-vectors.json',import.meta.url)));
for(const vector of examples){
  test('phone encoding matches public Solana payout at nonce '+vector.input.nonce,()=>{
    assert.deepEqual(solanaIntent(vector.input),vector.expected);
  });
}
test('network, recipient, mint, quantities and time bind to distinct Solana authorizations',()=>{
  const {input,expected}=examples[0];
  for(const change of [{nonce:17},{genesis:networks.solana.id},{recipient:input.program},{mint:networks.solana.assets[1].address},
      {amount:'9007199254740993'},{expiry:input.expiry+1},{vault:input.program},{program:input.recipient}]){
    const d=solanaIntent({...input,...change});
    assert.notEqual(d.request,expected.request);assert.notEqual(d.context,expected.context);
  }
  for(const change of [{amount:2n**64n},{amount:0},{amount:2**54},{nonce:-1},{mint:'1'},{genesis:'unknown'}]){
    assert.throws(()=>solanaIntent({...input,...change}));
  }
});
