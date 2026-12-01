// Review of a Solana withdrawal before anything is proven.
// The withdrawal service's quote is untrusted. From it the signer takes only an id, a fee, an
// expiry slot and the service address, and checks each against its own rules. Everything else
// (vault, recipient, amount, counter, network, program) is the signer's own value. The two hashes
// that get proven are computed here; the quote's hashes must be equal to them.
import { formatUnits, parseUnits } from 'ethers';
import { prove } from '../../src/prove.js';
import { solanaIntent } from '../../multichain/src/solana-intent.mjs';
import { LIMITS, SAVED_APPROVAL_LIMITS, SOLANA_MAINNET } from './config.mjs';
import { ASSOCIATED, SYSTEM, TOKEN, addressBytes, onCurve, tokenAddress, vaultAddress } from './address.mjs';
import { loadProver, metaHex, readForReview, solanaDomain } from './vault.mjs';
import { shortAmount } from '../amount-text.mjs';

const DECIMALS = { SOL: 9, USDC: 6 };
const supported = asset => asset === 'SOL' || asset === 'USDC';
const U64 = 1n << 64n;
const whole = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const units = value => { if (!whole(value) || BigInt(value) <= 0n || BigInt(value) >= U64) throw Error('Invalid amount'); return BigInt(value); };
const sol = lamports => formatUnits(lamports, 9) + ' SOL';
// The same, rounded for a message (amount-text.mjs).
const short = (lamports, round) => shortAmount(lamports, 9, round) + ' SOL';
const reviews = new WeakSet();

// The amount a user typed, as an exact count of the smallest unit.
export function parseAmount(asset, text) {
  if (!supported(asset)) throw Error('Unsupported asset');
  if (typeof text !== 'string' || !new RegExp(`^(0|[1-9][0-9]*)(\\.[0-9]{1,${DECIMALS[asset]}})?$`).test(text)) throw Error('Enter an amount in ' + asset);
  const value = parseUnits(text, DECIMALS[asset]);
  if (value <= 0n || value >= U64) throw Error('Enter an amount in ' + asset);
  return value.toString();
}

// The two things that get proven: the payment at the vault counter, the fee at the next one.
function approvals(r, profile) {
  const shared = { genesis: profile.genesis, program: profile.program, vault: r.vault, parameters: profile.parameters, expiry: r.expiry };
  return [
    solanaIntent({ ...shared, recipient: r.to, nonce: r.nonce, mint: r.asset === 'USDC' ? profile.mint : null, amount: r.amount }),
    solanaIntent({ ...shared, recipient: r.relayer, nonce: (BigInt(r.nonce) + 1n).toString(), mint: null, amount: r.feeLamports }),
  ];
}
const networkCost = limits => 2n * limits.signaturesPerProof * limits.feePerSignature;

// Why the vault cannot pay, in numbers the owner can act on; '' when it can. Lamports and USDC
// units. sol is what the vault holds above its Solana account minimum (rent), which always stays.
// Without a quote, fee is the fixed network cost: the least a withdrawal can cost. A new USDC
// account for the recipient can add to it; the review then checks the quoted fee.
export function solanaShortfall({ asset, amount = 0n, fee = networkCost(LIMITS), sol: held, usdc, rent }) {
  const have = BigInt(held), cost = BigInt(fee), value = BigInt(amount), problems = [];
  const minimum = rent == null ? '' : `, not counting the Solana account minimum of ${short(rent, 'nearest')} that stays in the vault`;
  if (have < cost || (asset === 'SOL' && have <= cost))
    problems.push(`Not enough SOL in the vault for the withdrawal fee. Fee: ${short(cost, 'nearest')}. In vault: ${short(have, 'down')}${minimum}. ` +
      `Deposit at least ${short(cost + (asset === 'SOL' ? value : 0n) - have || 1n, 'up')} to this vault.`);
  else if (asset === 'SOL' && have < cost + value)
    problems.push(`Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: ${short(have - cost, 'down')}.`);
  if (asset === 'USDC' && BigInt(usdc) < value)
    problems.push(`Amount is more than the vault holds. Maximum you can send now: ${shortAmount(usdc, 6, 'down')} USDC.`);
  return problems.join(' ');
}
// Max on the Send tab: all USDC, or all SOL above the account minimum after the withdrawal fee.
export function solanaMax({ asset, sol: held, usdc, rent, fee = networkCost(LIMITS) }) {
  if (!supported(asset)) throw Error('Unsupported asset');
  if (asset === 'SOL' ? BigInt(held) <= BigInt(fee) : BigInt(usdc) <= 0n)
    throw Error(solanaShortfall({ asset, fee, sol: held, usdc, rent }) || 'There is no USDC in this vault to send.');
  return asset === 'SOL' ? formatUnits(BigInt(held) - BigInt(fee), 9) : formatUnits(usdc, 6);
}
// Addresses that can never be a recipient: the vault itself, the service, and the programs involved.
function recipientAllowed(to, vault, profile) {
  addressBytes(to);
  if ([vault, tokenAddress(vault, profile.mint), ...profile.relayers, profile.program, profile.mint, SYSTEM, TOKEN, ASSOCIATED].includes(to))
    throw Error('Choose a different recipient');
}

// Rules that need no chain reading. They hold for a fresh review and for one read back from the journal.
function settle(r, identity, profile, limits) {
  if (r.kind !== 'solana' || r.chain !== profile.chain || typeof r.id !== 'string' || !/^[a-f0-9]{32}$/.test(r.id)) throw Error('Saved withdrawal is not valid');
  if (r.commitment !== identity.commitment || r.vault !== identity.vault || vaultAddress(r.commitment, profile) !== r.vault)
    throw Error('This withdrawal belongs to another vault');
  if (!supported(r.asset)) throw Error('Unsupported asset');
  recipientAllowed(r.to, r.vault, profile);
  const amount = units(r.amount), fee = units(r.feeLamports);
  if (![r.nonce, r.expiry, r.slot, r.tokenSetup].every(whole) || BigInt(r.nonce) + 1n >= U64 || BigInt(r.expiry) >= U64) throw Error('Saved withdrawal is not valid');
  if (!profile.relayers.includes(r.relayer)) throw Error('Unknown withdrawal service address');
  const setup = BigInt(r.tokenSetup), base = networkCost(limits), left = BigInt(r.expiry) - BigInt(r.slot);
  if (fee > base + setup || setup > limits.maxTokenSetup || (setup > 0n && (r.asset !== 'USDC' || fee !== base + setup)))
    throw Error('The quoted fee is above the fixed network cost');
  if (left < limits.minExpirySlots || left > limits.maxExpirySlots) throw Error('The withdrawal approval lifetime is out of range');
  const computed = approvals(r, profile);
  if (!Array.isArray(r.approvals) || r.approvals.length !== 2 ||
      r.approvals.some((a, i) => !a || a.request !== computed[i].request || a.context !== computed[i].context)) throw Error('Saved withdrawal is not valid');
  const reviewed = Object.freeze({ kind: 'solana', chain: profile.chain, network: profile.name, id: r.id, commitment: r.commitment, vault: r.vault,
    asset: r.asset, to: r.to, amount: amount.toString(), feeLamports: fee.toString(), tokenSetup: setup.toString(), relayer: r.relayer,
    nonce: r.nonce, expiry: r.expiry, slot: r.slot,
    approvals: Object.freeze(computed.map(a => Object.freeze({ request: a.request, context: a.context }))) });
  reviews.add(reviewed);
  return reviewed;
}

// The review itself. identity: deriveVault(root). request: what the user typed, { asset, recipient,
// amount in base units }. quote: the service's answer. Reads the vault and the recipient from at
// least two Solana providers, which must agree; one provider alone is never believed.
export async function reviewWithdrawal({ identity, request, quote, rpcs, profile = SOLANA_MAINNET, limits = LIMITS }) {
  const reading = await readForReview(rpcs, identity.commitment, request.recipient, profile);
  return reviewWithReading({ identity, request, quote, ...reading, profile, limits });
}

// The rules of the review, for a chain reading that is already in hand (readForReview).
// The app calls reviewWithdrawal; this is exported so every rule can be tested on its own.
export function reviewWithReading({ identity, request, quote, vault, recipient, profile = SOLANA_MAINNET, limits = LIMITS }) {
  const q = quote, list = q?.approvals;
  if (!q || typeof q !== 'object' || q.version !== 3 || typeof q.id !== 'string' || !/^[a-f0-9]{32}$/.test(q.id) ||
      q.commitment !== identity.commitment || q.vault !== identity.vault || vault.vault !== identity.vault || recipient.address !== request.recipient ||
      !Array.isArray(list) || list.length !== 2 || list.some(a => !a || typeof a !== 'object'))
    throw Error('Withdrawal quote does not match this vault');
  if (q.asset !== request.asset || q.to !== request.recipient || q.amount !== request.amount) throw Error('Withdrawal amount or recipient changed');
  if (!supported(request.asset)) throw Error('Unsupported asset');
  recipientAllowed(request.recipient, identity.vault, profile);
  const amount = units(request.amount), fee = units(q.feeLamports);
  const relayer = list[0].account;
  if (list[1].account !== relayer || !profile.relayers.includes(relayer)) throw Error('Unknown withdrawal service address');
  if (list[0].nonce !== vault.nonce) throw Error('Vault changed. Review the withdrawal again.');
  // Whatever the fee is above the fixed network cost must be the rent of a USDC account the chain really lacks.
  const base = networkCost(limits), needed = request.asset === 'USDC' && recipient.usdcAccount === 'missing' ? BigInt(recipient.tokenRent) : 0n;
  const setup = fee > base ? fee - base : 0n;
  if (setup > needed || setup > limits.maxTokenSetup) throw Error('The quoted fee is above the fixed network cost');
  // slot is the earliest slot any provider reported, latestSlot the latest. The approval must not
  // reach too far past the first (checked in settle), and must leave enough time after the second.
  const expiry = list[0].expiry, latest = recipient.latestSlot ?? recipient.slot;
  if (list[1].expiry !== expiry) throw Error('The withdrawal service quoted a different payment');
  if (!whole(expiry) || !whole(recipient.slot) || !whole(latest) || BigInt(expiry) - BigInt(latest) < limits.minExpirySlots)
    throw Error('The withdrawal approval lifetime is out of range');
  if (BigInt(vault.sol) < fee + (request.asset === 'SOL' ? amount : 0n) || (request.asset === 'USDC' && BigInt(vault.usdc) < amount))
    throw Error(solanaShortfall({ asset: request.asset, amount, fee, sol: vault.sol, usdc: vault.usdc, rent: vault.rent }));
  if (request.asset === 'USDC' && !['ready', 'missing'].includes(recipient.usdcAccount)) throw Error('The recipient USDC account is unavailable or frozen');
  // A recipient must be an ordinary wallet: one that exists as such, or a new address a key can exist for.
  // A token account or a program account typed here would strand the funds.
  const to = request.recipient;
  if (recipient.exists ? !recipient.plain : !onCurve(addressBytes(to))) throw Error('The recipient is not a wallet address. Enter the wallet address, not a token account.');
  if (request.asset === 'SOL' && !recipient.exists && amount < BigInt(recipient.walletRent))
    throw Error('A new recipient must receive at least ' + sol(recipient.walletRent));
  const draft = { kind: 'solana', chain: profile.chain, id: q.id, commitment: identity.commitment, vault: identity.vault, asset: request.asset, to,
    amount: request.amount, feeLamports: q.feeLamports, tokenSetup: setup.toString(), relayer, nonce: vault.nonce, expiry, slot: recipient.slot };
  const computed = approvals(draft, profile);
  if (computed.some((a, i) => list[i].request !== a.request || list[i].context !== a.context)) throw Error('The withdrawal service quoted a different payment');
  return settle({ ...draft, approvals: computed }, identity, profile, limits);
}

// A review read back from the journal. It is checked again and may then be proven or resumed.
export function reopenReviewed(saved, identity, { profile = SOLANA_MAINNET, limits = SAVED_APPROVAL_LIMITS } = {}) {
  if (!saved || typeof saved !== 'object') throw Error('Saved withdrawal is not valid');
  return settle(saved, identity, profile, limits);
}

// The two hash pairs to prove. Like every function that acts on a review, it accepts only an
// object returned by this module, for the network it was reviewed on.
export function proofRequests(reviewed, profile = SOLANA_MAINNET) {
  if (!reviews.has(reviewed) || reviewed.chain !== profile.chain) throw Error('Review the withdrawal first');
  return reviewed.approvals.map(a => ({ request: a.request, context: a.context }));
}

// Makes the two NOID proofs on this device.
export async function makeProofs(root, reviewed, { wasm, profile = SOLANA_MAINNET, onProgress = () => {} } = {}) {
  const requests = proofRequests(reviewed, profile);
  if (!(root instanceof Uint8Array) || root.length !== 32) throw Error('Invalid vault root');
  const module = wasm ?? await loadProver(), domain = solanaDomain(profile), proofs = [];
  for (const [i, { request, context }] of requests.entries()) {
    onProgress(`Creating NOID proof ${i + 1} of 2 on this device: ${i ? 'the withdrawal fee' : 'your ' + reviewed.asset + ' payment'}`);
    const packet = await prove(new Uint8Array(root), domain, request.slice(2), module, context.slice(2));
    if (metaHex(packet.meta.authority_commitment) !== reviewed.commitment) throw Error('This recovery code belongs to another vault');
    if (metaHex(packet.meta.request_id) !== request || metaHex(packet.meta.request_context) !== context || metaHex(packet.meta.network_domain) !== '0x' + domain ||
        metaHex(packet.meta.parameter_id) !== profile.parameters || packet.meta.honest_proof_verified !== true ||
        typeof packet.proof !== 'string' || packet.proof.length > 2500000) throw Error('The NOID proof does not match the reviewed withdrawal');
    proofs.push({ request, context, proof: packet.proof });
  }
  return proofs;
}

// The rows of the review screen and of both confirmation windows, in plain words.
// now: { slot, seconds } from slotClock, for how long the approval is still valid. Without a
// measured slot time the row names the slot instead of guessing a duration.
export function rows(reviewed, now) {
  if (!reviews.has(reviewed)) throw Error('Review the withdrawal first');
  const r = reviewed, paid = formatUnits(r.amount, DECIMALS[r.asset]) + ' ' + r.asset;
  const left = Number.isSafeInteger(now?.slot) ? Number(BigInt(r.expiry) - BigInt(now.slot)) : null, minutes = Math.round(left * now?.seconds / 60);
  return [
    ['From', 'Solana vault ' + r.vault], ['To', r.to], ['Amount', paid],
    ['Withdrawal fee, paid from the vault', sol(r.feeLamports) + (r.tokenSetup !== '0' ? ` (${sol(r.tokenSetup)} of it opens a USDC account for the recipient)` : '')],
    ['Total leaving the vault', r.asset === 'SOL' ? sol(BigInt(r.amount) + BigInt(r.feeLamports)) : paid + ' and ' + sol(r.feeLamports)],
    ['Valid for', left === null || (left >= 1 && !now.seconds) ? 'until Solana slot ' + r.expiry : left < 1 ? 'the time to send it has passed' :
      minutes >= 90 ? `about ${Math.round(minutes / 60)} hours` : `about ${Math.max(1, minutes)} minute${minutes > 1 ? 's' : ''}`],
    ['Takes', 'about 6 to 10 minutes'],
  ];
}

// The text for the signer's own confirmation dialog.
export function summary(reviewed) {
  if (!reviews.has(reviewed)) throw Error('Review the withdrawal first');
  const r = reviewed, paid = formatUnits(r.amount, DECIMALS[r.asset]) + ' ' + r.asset;
  const total = r.asset === 'SOL' ? sol(BigInt(r.amount) + BigInt(r.feeLamports)) : paid + ' + ' + sol(r.feeLamports);
  return [
    'Network: ' + r.network,
    'Vault: ' + r.vault,
    'Recipient: ' + r.to,
    'Recipient gets: ' + paid,
    'Withdrawal fee, paid from SOL in your vault: ' + sol(r.feeLamports),
    ...(r.tokenSetup !== '0' ? ['This includes ' + sol(r.tokenSetup) + ' to open a USDC account for the recipient.'] : []),
    'Total from your vault: ' + total,
    'The fee goes to the withdrawal service: ' + r.relayer,
    'Two NOID proofs are made on this device: one for the payment, one for the fee. Solana checks both.',
    'This takes about 6 to 10 minutes. The approval ends at Solana slot ' + r.expiry + '.',
  ].join('\n');
}
