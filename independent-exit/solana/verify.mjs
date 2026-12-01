// Checks a Solana withdrawal against public chain data, read from the signer's own providers.
// A transaction id from the withdrawal service is only a hint: what counts is that the
// transaction is final, succeeded, carries the reviewed counter, amount and expiry to the vault
// program, and moved exactly the reviewed amount out of the vault to the reviewed recipient.
import { decodeBase58, toBeArray } from 'ethers';
import { SOLANA_MAINNET } from './config.mjs';
import { TOKEN, tokenAddress } from './address.mjs';
import { proofRequests } from './review.mjs';
import { readVault, twoProviders } from './vault.mjs';

const mismatch = () => Error('The Solana transaction does not match the approved payment');
const disagree = () => Error('Solana providers disagree about this withdrawal');
const whole = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);

// The two transfers a review approves: the payment at the vault counter, the fee at the next one.
export function transfers(reviewed, profile = SOLANA_MAINNET) {
  proofRequests(reviewed, profile);
  const r = reviewed;
  return [
    { vault: r.vault, to: r.to, asset: r.asset, amount: r.amount, nonce: r.nonce, expiry: r.expiry },
    { vault: r.vault, to: r.relayer, asset: 'SOL', amount: r.feeLamports, nonce: (BigInt(r.nonce) + 1n).toString(), expiry: r.expiry, fee: true },
  ];
}

function instructionBytes(text) {
  // Real instruction data is under 5,000 characters. Longer text is not decoded.
  if (typeof text !== 'string' || !text || text.length > 8192) return Buffer.alloc(0);
  try {
    const zeros = text.length - text.replace(/^1+/, '').length;
    return Buffer.concat([Buffer.alloc(zeros), Buffer.from(zeros === text.length ? [] : toBeArray(decodeBase58(text)))]);
  } catch { return Buffer.alloc(0); }
}

// tx: the result of getTransaction with json encoding. expected: one entry of transfers().
export function checkTransfer(tx, expected, profile = SOLANA_MAINNET) {
  const e = expected, message = tx?.transaction?.message, meta = tx?.meta, keys = message?.accountKeys;
  const lamports = list => Array.isArray(list) && list.length === keys.length && list.every(n => Number.isSafeInteger(n) && n >= 0);
  if (!meta || meta.err !== null || !Array.isArray(keys) || !keys.every(key => typeof key === 'string') || !Array.isArray(message.instructions) ||
      !lamports(meta.preBalances) || !lamports(meta.postBalances) || !Number.isSafeInteger(tx.slot) || !Array.isArray(meta.innerInstructions) ||
      meta.loadedAddresses?.writable?.length || meta.loadedAddresses?.readonly?.length) throw mismatch();
  const usdc = e.asset === 'USDC';
  if (!usdc && e.asset !== 'SOL') throw mismatch();
  const ours = ix => !!ix && keys[ix.programIdIndex] === profile.program;
  // A payout transaction holds exactly one proof instruction (tag 2) of the vault program, and the
  // vault program is not called from inside another instruction. Every piece of a proof carries the
  // same counter, amount and expiry, so a transaction with two of them could mix two approvals.
  const proof = message.instructions.filter(ix => ours(ix) && instructionBytes(ix.data)[0] === 2);
  if (proof.length !== 1 || meta.innerInstructions.some(group => !Array.isArray(group?.instructions) || group.instructions.some(ours))) throw mismatch();
  // The accounts the vault program was given for this payment, in the order the program reads them.
  const wanted = usdc
    ? { 0: e.vault, 1: e.to, 4: profile.mint, 5: tokenAddress(e.vault, profile.mint), 6: tokenAddress(e.to, profile.mint), 7: TOKEN }
    : { 0: e.vault, 1: e.to };
  const [ix] = proof, data = instructionBytes(ix.data);
  if (!Array.isArray(ix.accounts) || ix.accounts.length !== (usdc ? 8 : 4) || data.length <= 29 ||
      data.readBigUInt64LE(1) !== BigInt(e.nonce) || data.readBigUInt64LE(9) !== BigInt(e.amount) || data.readBigUInt64LE(17) !== BigInt(e.expiry) ||
      !Object.entries(wanted).every(([position, address]) => keys[ix.accounts[position]] === address)) throw mismatch();
  const index = address => { const i = keys.indexOf(address); if (i < 0) throw mismatch(); return i; };
  const moved = address => BigInt(meta.postBalances[index(address)]) - BigInt(meta.preBalances[index(address)]);
  const amount = BigInt(e.amount);
  if (usdc) {
    const held = (side, address) => {
      if (!Array.isArray(meta[side])) throw mismatch();
      const i = index(address);
      return meta[side].filter(b => b?.accountIndex === i && b.mint === profile.mint).reduce((sum, b) => {
        if (typeof b.uiTokenAmount?.amount !== 'string' || !/^[0-9]+$/.test(b.uiTokenAmount.amount)) throw mismatch();
        return sum + BigInt(b.uiTokenAmount.amount);
      }, 0n);
    };
    const tokens = address => held('postTokenBalances', address) - held('preTokenBalances', address);
    if (tokens(wanted[5]) !== -amount || tokens(wanted[6]) !== amount || moved(e.vault) !== 0n) throw mismatch();
  } else {
    if (moved(e.vault) !== -amount) throw mismatch();
    // The fee goes to the account that also paid the network fee and got the proof buffer back,
    // so its balance change is not the fee alone. The vault side is exact.
    if (!e.fee && moved(e.to) !== amount) throw mismatch();
  }
  return { slot: tx.slot };
}

const signature = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value);

// Confirms a withdrawal on at least two providers. signatures: { payment, fee }; without a fee id
// (missing or null) it confirms the payment alone. Throws "not final on Solana yet" while a
// provider lacks a transaction. This is the only function that says a withdrawal happened as approved.
export async function verifyWithdrawal(rpcs, reviewed, signatures, { profile = SOLANA_MAINNET } = {}) {
  const expected = transfers(reviewed, profile);
  twoProviders(rpcs);
  const wanted = signatures?.fee == null ? [signatures?.payment] : [signatures.payment, signatures.fee];
  if (!wanted.every(signature) || wanted[0] === wanted[1]) throw Error('Invalid transaction signature');
  let slots;
  for (const rpc of rpcs) {
    // readVault also checks that the provider is on the expected network.
    const vault = await readVault(rpc, reviewed.commitment, profile, 'finalized'), seen = [];
    for (const [i, id] of wanted.entries()) {
      const tx = await rpc('getTransaction', [id, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]);
      if (tx === null) throw Error('The withdrawal is not final on Solana yet');
      if (tx?.transaction?.signatures?.[0] !== id) throw mismatch();
      seen.push(checkTransfer(tx, expected[i], profile).slot);
    }
    // Final transactions with a vault counter that did not move, or different slots, cannot both be true.
    if (BigInt(vault.nonce) < BigInt(reviewed.nonce) + BigInt(wanted.length) || (slots && slots.some((slot, i) => slot !== seen[i]))) throw disagree();
    slots = seen;
  }
  const result = { payment: { signature: wanted[0], slot: slots[0] } };
  if (wanted.length === 2) result.fee = { signature: wanted[1], slot: slots[1] };
  return result;
}

// What the final vault counter and slot say about a reviewed withdrawal:
//   used     how many of its two counter values are used up: 0, 1 (the payment's) or 2 (the fee's too)
//   expired  the approval has run out, so nothing more can be paid with it
// used 0 and expired: nothing was paid and nothing can be. A used counter says that some proof for
// it was accepted; that it was this payment is shown only by verifyWithdrawal.
export function standing(reviewed, { nonce, slot }, profile = SOLANA_MAINNET) {
  proofRequests(reviewed, profile);
  if (!whole(nonce) || !whole(slot)) throw Error('Invalid Solana RPC answer');
  const used = BigInt(nonce) - BigInt(reviewed.nonce);
  if (used < 0n) throw Error('The Solana provider is behind this withdrawal');
  return { used: used >= 2n ? 2 : Number(used), expired: BigInt(slot) > BigInt(reviewed.expiry) };
}

// standing() from at least two providers. They must agree on the counter. The slot is the one each
// provider read the vault at, and the earliest counts: "expired" means every provider showed the
// counter at a slot after the expiry.
export async function readStanding(rpcs, reviewed, { profile = SOLANA_MAINNET } = {}) {
  proofRequests(reviewed, profile);
  let nonce, slot;
  for (const rpc of twoProviders(rpcs)) {
    const vault = await readVault(rpc, reviewed.commitment, profile, 'finalized');
    if (nonce !== undefined && nonce !== vault.nonce) throw disagree();
    nonce = vault.nonce; slot = slot === undefined || BigInt(vault.slot) < BigInt(slot) ? vault.slot : slot;
  }
  return standing(reviewed, { nonce, slot }, profile);
}
