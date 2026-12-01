// Browser-proven Base payments. The mainnet process has a separate signer and state directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { feeDigest as signedFeeDigest, FEE_V3 } from '../src/fee-intent.mjs';
// This code only knows the FeeReserve (v1) vault: its NOID proofs sign the v3 domain.
const feeDigest = fields => signedFeeDigest({ ...fields, domain: FEE_V3 });
import { execFileSync } from 'node:child_process';
import {
  AbiCoder,
  Contract,
  JsonRpcProvider,
  Transaction,
  Wallet,
  ZeroAddress,
  getAddress,
  keccak256,
} from 'ethers';
import { base as sepolia, baseMainnet, baseReserve } from './base-config.mjs';
import { digest } from '../src/intent.mjs';
import { buildBaseProofCalls } from './base-proof-plan.mjs';
import { legacyBaseAddress, legacyBaseDigest, legacyFactoryInterface, legacyVaultInterface, legacyProofCalls } from './base-legacy.mjs';
import legacyDeployment from './legacy-base-deployment.json' with { type: 'json' };

process.umask(0o077);
const [mode, dir] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const live = process.env.NOID_BASE_PROFILE === 'mainnet';
const base = live ? baseMainnet : sepolia;
assert.equal(input.chain, live ? 'base-mainnet' : 'base');
const p = new JsonRpcProvider(
  live ? 'https://mainnet.base.org' : 'https://sepolia.base.org',
  undefined,
  {
    batchMaxCount: 1,
    cacheTimeout: -1,
    pollingInterval: 900,
  },
);
const artifact = JSON.parse(
  fs.readFileSync(
    new URL(
      live ? '../evidence/temp/base-fee-contracts.json' : '../evidence/temp/contracts.json',
      import.meta.url,
    ),
  ),
);
const abi = AbiCoder.defaultAbiCoder();
const token = new Contract(
  base.usdc,
  [
    'function balanceOf(address) view returns(uint256)',
    'function decimals() view returns(uint8)',
    'function transfer(address,uint256) returns(bool)',
    'event Transfer(address indexed from,address indexed to,uint256 value)',
  ],
  p,
);
const factory = new Contract(base.factory, artifact.ReserveFactory.abi, p);
const checker = new Contract(base.verifier, artifact.VVerifier.abi, p);
const oracle = new Contract(
  '0x420000000000000000000000000000000000000F',
  ['function getL1FeeUpperBound(uint256) view returns(uint256)'],
  p,
);
const quoteDir = path.join(process.env.STATE_DIRECTORY ?? '/var/lib/noid-base-mainnet-pilot', 'quotes');
async function makeQuote(deployed, nonce, addr) {
  const to = getAddress(input.to),
    asset = input.asset,
    maxRequested = input.amount === "max";
  let amount = maxRequested ? 0n : BigInt(input.amount);
  assert(['ETH', 'USDC'].includes(asset) && (maxRequested || amount > 0n) && to !== ZeroAddress && to !== addr);
  const price = BigInt(await p.send('eth_gasPrice', []));
  assert(price <= 10000000n, 'Gas price exceeds the relay limit; request a fresh quote later');
  // Count all seven proof calls and the one-time first-use deployment when needed.
  const widths = [10600, 126700, 126700, 126700, 126700, 126700, 56800, ...(deployed ? [] : [700])];
  const dataFees = await Promise.all(widths.map((n) => oracle.getL1FeeUpperBound(n)));
  const fee = price * (71400000n + (deployed ? 0n : 1100000n)) + dataFees.reduce((a, b) => a + b, 0n);
  if (maxRequested) {
    const eth = await p.getBalance(addr);
    amount = asset === 'ETH' ? eth - fee : await token.balanceOf(addr);
    if (eth < fee || amount <= 0n)
      return { unavailable: true, feeWei: String(fee), nativeBalance: String(eth) };
  }
  const id = randomUUID().replaceAll('-', ''),
    block = await p.getBlockNumber();
  const quote = {
    id,
    commitment: input.commitment,
    vault: addr,
    asset,
    to,
    amount: String(amount),
    nonce: String(nonce),
    expiry: String(block + 2400),
    expiresAt: Date.now() + 480000,
    feeWei: String(fee),
    gasPrice: String(price),
    relayer: base.sponsor,
    includesCreation: !deployed,
  };
  fs.mkdirSync(quoteDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(quoteDir, id + '.json'), JSON.stringify(quote), {
    flag: 'wx',
    mode: 0o600,
  });
  return quote;
}
function checkQuote(started) {
  assert(/^[0-9a-f]{32}$/.test(input.quoteId), 'Missing fee quote');
  const q = JSON.parse(fs.readFileSync(path.join(quoteDir, input.quoteId + '.json'), 'utf8'));
  for (const k of [
    'commitment',
    'vault',
    'asset',
    'to',
    'amount',
    'nonce',
    'expiry',
    'feeWei',
    'relayer',
  ])
    assert.equal(input[k], q[k], 'Fee quote does not match ' + k);
  if (!started) assert(Date.now() <= q.expiresAt, 'Fee quote expired; review again');
  return q;
}
async function mainnetGas(payer, request) {
  const price = BigInt(await p.send('eth_gasPrice', []));
  // Cap the fee at the pilot's existing 0.01-gwei operating limit.
  assert(price <= 10000000n, 'Gas quote exceeds the pilot limit');
  const used = await p.estimateGas({ ...request, from: payer.address });
  const limit = (used * 107n) / 100n + 15000n;
  assert(limit <= 16000000n, 'Transaction exceeds the verifier gas limit');
  const upper = limit * price + (await oracle.getL1FeeUpperBound((request.data?.length ?? 2) / 2 + 200));

  assert(upper <= (await p.getBalance(payer.address)), 'Relayer needs ETH for network fees');
  return { options: { type: 0, gasLimit: limit, gasPrice: price }, maxCostWei: String(upper) };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function file(name) {
  return path.join(dir, name);
}
function save(name, data) {
  const f = file(name);
  fs.writeFileSync(f + '.tmp', JSON.stringify(data));
  fs.renameSync(f + '.tmp', f);
}
function load(name) {
  return JSON.parse(fs.readFileSync(file(name)));
}
async function send(payer, label, request) {
  const name = label + '.signed.json';
  if (!fs.existsSync(file(name))) {
    assert.equal(Number(await p.send('eth_chainId', [])), base.chainId);
    const fee = live ? await mainnetGas(payer, request) : { options: {} };
    const tx = await payer.populateTransaction({ ...request, ...fee.options, chainId: base.chainId });
    save(name, {
      raw: await payer.signTransaction(tx),
      ...(live ? { commitment: input.commitment, maxCostWei: fee.maxCostWei } : {}),
    });
  }
  const { raw } = load(name),
    signed = Transaction.from(raw);
  assert.equal(signed.from, base.sponsor);
  assert.equal(signed.chainId, BigInt(base.chainId));
  assert.equal(getAddress(signed.to), getAddress(request.to));
  assert.equal(signed.data, request.data ?? '0x');
  assert.equal(signed.value, request.value ?? 0n);
  let receipt = await p.getTransactionReceipt(signed.hash);
  if (!receipt) {
    try {
      await p.broadcastTransaction(raw);
    } catch (e) {
      if (!(await p.getTransaction(signed.hash)) && !(await p.getTransactionReceipt(signed.hash)))
        throw e;
    }
    for (let i = 0; i < 60 && !receipt; i++) {
      await sleep(900);
      receipt = await p.getTransactionReceipt(signed.hash);
    }
  }
  if (!receipt) throw Object.assign(Error('Waiting for the submitted transaction'), { code: 'TIMEOUT' });
  assert.equal(receipt.status, 1, 'Base transaction reverted');
  return receipt;
}
function fundedByRelay(receipt, vault, value) {
  return receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== base.usdc.toLowerCase()) return false;
    const e = token.interface.parseLog(log);
    return (
      e?.name === 'Transfer' &&
      e.args.from === base.sponsor &&
      e.args.to === vault &&
      e.args.value === value
    );
  });
}
async function main() {
  assert.equal(Number(await p.send('eth_chainId', [])), base.chainId);
  if (mode === 'settlement') {
    // Status is returned only for the exact successful payment previously observed.
    const r = await p.getTransactionReceipt(input.signature);
    const target = input.to
      ? input.vault
      : input.asset === 'USDC'
        ? base.usdc
        : input.asset === 'ETH'
          ? input.vault
          : base.factory;
    if (!r || r.status !== 1 || r.to !== target || r.from !== base.sponsor)
      return { canonical: false, finalized: false };
    const block = await p.getBlock(r.blockNumber);
    if (block?.hash !== r.blockHash) return { canonical: false, finalized: false };
    if (
      r.blockHash !== input.blockHash &&
      !input.to &&
      input.asset === 'USDC' &&
      !fundedByRelay(r, input.vault, BigInt(input.amount))
    )
      return { canonical: false, finalized: false };
    if (r.blockHash !== input.blockHash && input.to) {
      const iface = new Contract(input.vault, artifact.ReserveVault.abi, p).interface;
      const events = r.logs.filter((l) => l.address === input.vault).map((l) => iface.parseLog(l));
      const e = events.find((l) => l?.name === 'Withdrawn');
      if (live) {
        const fee = events.find((l) => l?.name === 'RelayFeePaid');
        if (
          !e ||
          !fee ||
          fee.args.relayer !== input.relayer ||
          fee.args.weiAmount !== BigInt(input.feeWei) ||
          fee.args.withdrawalNonce !== e.args.withdrawalNonce
        )
          return { canonical: false, finalized: false };
      }
      if (
        !e ||
        e.args.recipient !== input.to ||
        e.args.amount !== BigInt(input.amount) ||
        e.args.asset !== (input.asset === 'ETH' ? ZeroAddress : base.usdc)
      )
        return { canonical: false, finalized: false };
    }
    const tip = await p.getBlock('finalized');
    return {
      canonical: true,
      finalized: tip.number >= r.blockNumber,
      finalizedHead: tip.number,
      block: r.blockNumber,
      blockHash: r.blockHash,
    };
  }
  if (live && mode === 'prepare-legacy-proof') {
    const owner = '0x' + input.commitment;
    const addr = legacyBaseAddress(owner);
    assert.equal(getAddress(input.vault), addr);
    assert.equal(keccak256(await p.getCode(legacyDeployment.factory.address)), legacyDeployment.factory.hash);
    assert.equal(keccak256(await p.getCode(base.verifier)), base.verifierHash);
    const vault = new Contract(addr, legacyVaultInterface, p);
    const initialized = (await p.getCode(addr)) !== '0x';
    const reviewed = { vault: addr, commitment: owner, to: getAddress(input.to),
      amount: input.amount, nonce: input.nonce, expiry: input.expiry };
    // An exit whose fee is paid from the vault has two proofs: the payment at the counter and
    // the fee right after it. The fee proof is prepared before the payment has run.
    const counter = initialized ? await vault.nonce() : 0n, second = BigInt(input.nonce) === counter + 1n;
    assert(second || BigInt(input.nonce) === counter, 'Legacy withdrawal counter changed');
    assert(BigInt(await p.getBlockNumber()) <= BigInt(input.expiry), 'Legacy withdrawal expired');
    assert((await p.getBalance(addr)) >= BigInt(input.amount) && BigInt(input.amount) > 0n, 'Insufficient legacy balance');
    const digest = legacyBaseDigest(reviewed);
    assert.equal(digest.request, '0x' + input.request);
    assert.equal(digest.context, '0x' + input.context);
    save('native-proof.json', { request_id: [...Buffer.from(input.request, 'hex')] });
    fs.writeFileSync(file('evm-export.json'), input.proof, 'utf8');
    execFileSync('/root/NOID/source/experiments/native-vault/.build/python/bin/python',
      ['/root/NOID/reserve-devnet/ops/prepare-proof.py', dir], { stdio: 'pipe', timeout: 60000 });
    const calls = await legacyProofCalls({ reviewed, fixture: load('evm-fixture.json'), checker, initialized: initialized || second });
    return { calls, initialized: initialized || second, vault: addr };
  }
  const owner = '0x' + input.commitment,
    addr = baseReserve(owner, artifact.ReserveVault.bytecode, base);
  const vault = new Contract(addr, artifact.ReserveVault.abi, p);
  if (live && mode === 'info' && (await p.getCode(base.factory)) === '0x') {
    return {
      vault: addr,
      initialized: false,
      factoryReady: false,
      balances: { ETH: String(await p.getBalance(addr)), USDC: String(await token.balanceOf(addr)) },
      nonce: '0',
      expiry: '0',
    };
  }
  const [factoryCode, verifierCode, predicted, precision] = await Promise.all([
    p.getCode(base.factory),
    p.getCode(base.verifier),
    factory.addressOf(owner, 0),
    token.decimals(),
  ]);
  assert.equal(keccak256(factoryCode), base.factoryHash);
  assert.equal(keccak256(verifierCode), base.verifierHash);
  assert.equal(predicted, addr);
  assert.equal(precision, 6n);
  const initialized = (await p.getCode(addr)) !== '0x';
  if (initialized) {
    const [authority, parameters, verifier, enabled] = await Promise.all([
      vault.authority(),
      vault.parameters(),
      vault.verifier(),
      vault.enabled(base.usdc),
    ]);
    assert.equal(authority, owner);
    assert.equal(parameters, base.parameters);
    assert.equal(verifier, base.verifier);
    assert(enabled);
  }
  if (mode === 'info') {
    const [eth, usdc, block, nonce] = await Promise.all([
      p.getBalance(addr),
      token.balanceOf(addr),
      p.getBlockNumber(),
      initialized ? vault.nonce() : 0n,
    ]);
    return {
      vault: addr,
      initialized,
      ...(live ? { factoryReady: true } : {}),
      balances: { ETH: String(eth), USDC: String(usdc) },
      nonce: String(nonce),
      expiry: String(block + 6000),
    };
  }
  if (mode !== 'initialize') assert.equal(input.vault, addr);
  if (live && mode === 'quote')
    return makeQuote(initialized, initialized ? await vault.nonce() : 0n, addr);
  if (live && mode === 'prepare-user-proof') {
    const asset = input.asset === 'ETH' ? ZeroAddress : base.usdc;
    assert(['ETH', 'USDC'].includes(input.asset));
    const recipient = getAddress(input.to);
    const payer = getAddress(input.relayer);
    const nonce = BigInt(input.nonce), amount = BigInt(input.amount), expiry = BigInt(input.expiry);
    // Zero for the gas-account flow. A positive fee is bound into the proof and paid from
    // vault ETH to the named submitter, which is then the only account able to send the stages.
    assert(/^[0-9]{1,78}$/.test(input.feeWei ?? '0'), 'Invalid withdrawal fee');
    const feeWei = BigInt(input.feeWei ?? '0');
    assert((initialized ? await vault.nonce() : 0n) === nonce, 'Withdrawal counter changed');
    assert(BigInt(await p.getBlockNumber()) <= expiry, 'Withdrawal expired');
    assert((input.asset === 'ETH' ? await p.getBalance(addr) : await token.balanceOf(addr)) >= amount, 'Insufficient balance');
    assert(await p.getBalance(addr) >= feeWei + (input.asset === 'ETH' ? amount : 0n), 'Insufficient ETH for the withdrawal fee');
    const { request, context } = feeDigest({ chainId: base.chainId, vault: addr,
      parameters: base.parameters, nonce, asset, recipient, amount, expiry, relayer: payer, feeWei });
    assert.equal(request, '0x' + input.request);
    assert.equal(context, '0x' + input.context);
    save('native-proof.json', { request_id: [...Buffer.from(input.request, 'hex')] });
    fs.writeFileSync(file('evm-export.json'), input.proof, 'utf8');
    execFileSync('/root/NOID/source/experiments/native-vault/.build/python/bin/python',
      ['/root/NOID/reserve-devnet/ops/prepare-proof.py', dir], { stdio: 'pipe', timeout: 60000 });
    const calls = await buildBaseProofCalls({ vault: addr, owner,
      payment: [asset, recipient, amount, expiry, payer, feeWei], nonce, request, context,
      fixture: load('evm-fixture.json'), factoryInterface: factory.interface,
      vaultInterface: vault.interface, checker, initialized, expectedFeeWei: feeWei });
    return { calls, initialized, vault: addr };
  }
  if (live) {
    throw Error('Base withdrawals are submitted by the user gas account');
  }
  const payer = new Wallet(
    fs
      .readFileSync(
        live
          ? '/root/NOID/reserve-wallet/keys/base-relayer'
          : '/root/NOID/multichain-test-keys/evm-relay',
        'utf8',
      )
      .trim(),
    p,
  );
  assert.equal(payer.address, base.sponsor);
  const result = (receipt, values = {}) => ({
    chain: live ? 'base-mainnet' : 'base',
    vault: addr,
    signature: receipt.hash,
    block: receipt.blockNumber,
    blockHash: receipt.blockHash,
    finalized: false,
    ...values,
  });
  if (mode === 'initialize') {
    const r = await send(payer, 'create', await factory.create.populateTransaction(owner, 0));
    assert.equal(await vault.authority(), owner);
    return result(r);
  }
  assert(initialized || live, 'Activate this reserve first');
  const asset = input.asset;
  assert(['ETH', 'USDC'].includes(asset));
  const isToken = asset === 'USDC';
  if (mode === 'deposit') {
    const value = isToken ? 20000n : 30000000000000n;
    const r = await send(
      payer,
      'deposit',
      isToken ? await token.transfer.populateTransaction(addr, value) : { to: addr, value },
    );
    if (isToken) assert(fundedByRelay(r, addr, value));
    return result(r, { asset, amount: String(value) });
  }
  assert.equal(mode, 'withdraw');
  const to = getAddress(input.to),
    amount = BigInt(input.amount),
    nonce = BigInt(input.nonce),
    expiry = BigInt(input.expiry);
  const assetAddress = isToken ? base.usdc : ZeroAddress;
  const bound = live ? { relayer: input.relayer, feeWei: input.feeWei } : {};
  const { request, context } = (live ? feeDigest : digest)({
    ...bound,
    chainId: base.chainId,
    vault: addr,
    parameters: base.parameters,
    nonce,
    asset: assetAddress,
    recipient: to,
    amount,
    expiry,
  });
  assert.equal(request, '0x' + input.request);
  assert.equal(context, '0x' + input.context);
  const pay = [assetAddress, to, amount, expiry, ...(live ? [input.relayer, BigInt(input.feeWei)] : [])];
  const started = fs.existsSync(file('init.signed.json')) || fs.existsSync(file('create.signed.json'));
  const quote = live ? checkQuote(started) : null;
  if (!fs.existsSync(file('init.signed.json'))) {
    if (live) {
      const price = BigInt(await p.send('eth_gasPrice', []));
      assert(
        price <= (BigInt(quote.gasPrice) * 110n) / 100n || started,
        'Gas price changed; request a fresh quote',
      );
      assert(
        (await p.getBalance(addr)) >= BigInt(input.feeWei) + (isToken ? 0n : amount),
        'ETH in the reserve must cover the payment and quoted fee',
      );
      assert(
        (await p.getBalance(payer.address)) >= BigInt(input.feeWei) || started,
        'Relayer needs additional ETH float to submit this proof',
      );
    }
    assert(
      (initialized ? await vault.nonce() : 0n) === nonce && BigInt(await p.getBlockNumber()) <= expiry,
      'Withdrawal changed or expired',
    );
    assert(
      (isToken ? await token.balanceOf(addr) : await p.getBalance(addr)) >= amount,
      'Insufficient balance',
    );
    if (initialized) assert.deepEqual([...(await vault.digests(pay))], [request, context]);
  }
  // Regenerate on retry if preparation did not finish.
  if (!fs.existsSync(file('base-prepared.json'))) {
    save('native-proof.json', { request_id: [...Buffer.from(input.request, 'hex')] });
    // Some proof integers exceed Number.MAX_SAFE_INTEGER. Preserve the WASM output byte-for-byte.
    fs.writeFileSync(file('evm-export.json'), input.proof, 'utf8');
    try {
      execFileSync(
        '/root/NOID/source/experiments/native-vault/.build/python/bin/python',
        ['/root/NOID/reserve-devnet/ops/prepare-proof.py', dir],
        { stdio: 'pipe', timeout: 60000 },
      );
    } catch {
      throw Error('Could not prepare this proof. Review and approve a new withdrawal.');
    }
    save('base-prepared.json', true);
  }
  const f = load('evm-fixture.json'),
    b = f.base;
  assert.equal(f.queries.length, 64);
  const header = [
    b.evaluations,
    b.roots,
    b.finalPolynomial,
    b.outputs,
    b.outerInverses,
    b.queryPowWitness,
  ];
  assert.equal(await checker.commitment(header), owner);
  const prepared = await checker.prepareCache(header, request, context, { gasLimit: 16000000 });
  const cache = abi.encode([checker.interface.getFunction('prepareCache').outputs[0]], [prepared]);
  let creation;
  if (live) {
    if (!started) {
      // Check today's payout path before advancing gas for the seven proof calls.
      if (isToken) {
        assert(await token.transfer.staticCall(to, amount, { from: addr }), 'USDC payout simulation failed');
      } else {
        await p.call({ from: addr, to, value: amount });
      }
      for (let i = 0; i < 64; i += 12) {
        const chunk = f.queries.slice(i, i + 12).map((q) => [q.leaves, q.paths, q.inverses]);
        assert(
          await checker.checkQueries(header, i, chunk, prepared.toArray(true), { gasLimit: 16000000 }),
          'Local proof verification failed',
        );
      }
    }
    if (!initialized || fs.existsSync(file('create.signed.json'))) {
      creation = await send(payer, 'create', await factory.create.populateTransaction(owner, 0));
      assert.equal(await vault.authority(), owner);
    }
    if (!fs.existsSync(file('init.signed.json')))
      assert.deepEqual([...(await vault.digests(pay))], [request, context]);
  }
  const submit = (label, queries, bytes) =>
    vault.authorize
      .populateTransaction(pay, header, queries, bytes, { gasLimit: 16000000 })
      .then((tx) => send(payer, label, tx));
  let r = await submit('init', [], '0x');
  const hashes = [r.hash];
  save('progress.json', { confirmed: 1, total: 7 });
  for (let i = 0; i < 64; i += 12) {
    r = await submit(
      'queries-' + i,
      f.queries.slice(i, i + 12).map((q) => [q.leaves, q.paths, q.inverses]),
      cache,
    );
    hashes.push(r.hash);
    save('progress.json', { confirmed: hashes.length, total: 7 });
  }
  const event = r.logs
    .filter((l) => l.address === addr)
    .map((l) => vault.interface.parseLog(l))
    .find((l) => l?.name === 'Withdrawn');
  assert(
    event &&
      event.args.withdrawalNonce === nonce &&
      event.args.asset === assetAddress &&
      event.args.recipient === to &&
      event.args.amount === amount,
  );
  assert.equal(await vault.nonce({ blockTag: r.blockNumber }), nonce + 1n);
  if (live) {
    const fee = r.logs
      .filter((l) => l.address === addr)
      .map((l) => vault.interface.parseLog(l))
      .find((e) => e?.name === 'RelayFeePaid');
    assert(
      fee &&
        fee.args.relayer === base.sponsor &&
        fee.args.weiAmount === BigInt(input.feeWei) &&
        fee.args.withdrawalNonce === nonce,
    );
  }
  return result(r, {
    ...(live
      ? { feeWei: input.feeWei, relayer: base.sponsor, creationTransaction: creation?.hash ?? null }
      : {}),
    asset,
    amount: String(amount),
    to,
    confirmedGroups: 7,
    transactions: hashes.length,
    proofTransactions: hashes,
  });
}
try {
  console.log(JSON.stringify(await main()));
} catch (e) {
  const retry = ['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'UNKNOWN_ERROR', 'NONCE_EXPIRED'].includes(
    e.code,
  );
  console.error(
    retry
      ? 'Base RPC interrupted. Resume this request.'
      : e.code === 'CALL_EXCEPTION'
        ? 'Base rejected this request. Refresh the reserve and review again.'
        : 'Base verification failed: ' +
          String(e.shortMessage ?? e.message)
            .split('\n')[0]
            .slice(0, 140),
  );
  process.exitCode = retry ? 75 : 1;
} finally {
  p.destroy();
}
