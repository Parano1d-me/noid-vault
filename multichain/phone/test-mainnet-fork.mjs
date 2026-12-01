// Exercise both payouts and their ETH fee on a loopback fork of Base mainnet.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AbiCoder, Contract, JsonRpcProvider, Wallet, ZeroAddress, hexlify, parseEther } from 'ethers';
import { baseMainnet as net, baseReserve } from './base-config.mjs';
import { feeDigest } from '../src/fee-intent.mjs';
import { authorityDomain } from '../src/intent.mjs';
import { createBackup, proveAfterRestore } from '../tests/recovered-proof.mjs';
const p = new JsonRpcProvider('http://127.0.0.1:18543', undefined, {
  cacheTimeout: -1,
  pollingInterval: 100,
});
const art = JSON.parse(fs.readFileSync('evidence/temp/base-fee-contracts.json'));
const work = fs.mkdtempSync(path.resolve('evidence/temp/fee-fork-'));
const native = authorityDomain(8453).slice(2),
  abi = AbiCoder.defaultAbiCoder();
const checks = { chainId: 8453, environment: 'loopback Base fork, funded simulation', assets: {} };
try {
  assert.match(await p.send('web3_clientVersion', []), /anvil/i);
  assert.equal((await p.getNetwork()).chainId, 8453n);
  await p.send('anvil_impersonateAccount', [net.sponsor]);
  await p.send('anvil_setBalance', [net.sponsor, '0x' + parseEther('3').toString(16)]);
  // The well-known Anvil accounts can have EIP-7702 delegations on the fork.
  const relayer = await p.getSigner(net.sponsor),
    fund = await p.getSigner(0),
    recipient = Wallet.createRandom().address;
  assert.equal(await p.getCode(recipient), '0x');
  const factory = new Contract(net.factory, art.ReserveFactory.abi, relayer),
    checker = new Contract(net.verifier, art.VVerifier.abi, p);
  const usdc = new Contract(
    net.usdc,
    [
      'function balanceOf(address) view returns(uint256)',
      'function transfer(address,uint256) returns(bool)',
    ],
    relayer,
  );
  const code = await createBackup(),
    meta = await proveAfterRestore(code, work, native, '0'.repeat(64), '0'.repeat(64));
  const owner = hexlify(Uint8Array.from(meta.authority_commitment));
  const addr = baseReserve(owner, art.ReserveVault.bytecode, net);
  assert.equal(await factory.addressOf(owner, 0), addr);
  await (await fund.sendTransaction({ to: addr, value: parseEther('0.002') })).wait();
  await (await usdc.transfer(addr, 20000n)).wait();
  assert.equal(await p.getCode(addr), '0x');
  await (await factory.create(owner, 0)).wait();
  const vault = new Contract(addr, art.ReserveVault.abi, relayer);
  assert.equal(await vault.authority(), owner);
  assert.equal(await usdc.balanceOf(addr), 20000n);
  let counter = 0n;
  for (const [name, asset, amount] of [
    ['ETH', ZeroAddress, 1000000000000n],
    ['USDC', net.usdc, 7000n],
  ]) {
    const fee = 420000000000000n,
      expiry = BigInt(await p.getBlockNumber()) + 2000n;
    const pay = [asset, recipient, amount, expiry, net.sponsor, fee],
      params = {
        chainId: 8453,
        vault: addr,
        parameters: net.parameters,
        nonce: counter,
        asset,
        recipient,
        amount,
        expiry,
        relayer: net.sponsor,
        feeWei: fee,
        domain: net.feeDomain,
      };
    const { request, context } = feeDigest(params);
    assert.deepEqual([...(await vault.digests(pay))], [request, context]);
    const m = await proveAfterRestore(code, work, native, request.slice(2), context.slice(2));
    assert.equal(hexlify(Uint8Array.from(m.authority_commitment)), owner);
    execFileSync(
      '/root/NOID/source/experiments/native-vault/.build/python/bin/python',
      ['/root/NOID/reserve-devnet/ops/prepare-proof.py', work],
      { stdio: 'pipe' },
    );
    const f = JSON.parse(fs.readFileSync(path.join(work, 'evm-fixture.json'))),
      b = f.base;
    const header = [
      b.evaluations,
      b.roots,
      b.finalPolynomial,
      b.outputs,
      b.outerInverses,
      b.queryPowWitness,
    ];
    const prepared = await checker.prepareCache(header, request, context, { gasLimit: 16000000 }),
      cache = abi.encode([checker.interface.getFunction('prepareCache').outputs[0]], [prepared]);
    const beforeEth = await p.getBalance(addr),
      beforeToken = await usdc.balanceOf(addr);
    const start = await p.getBalance(recipient);
    await (await vault.authorize(pay, header, [], '0x', { gasLimit: 16000000 })).wait();
    const altered = [...pay];
    altered[5] += 1n;
    assert.notDeepEqual([...(await vault.digests(altered))], [request, context]);
    let receipt;
    for (let i = 0; i < 64; i += 12) {
      const qs = f.queries.slice(i, i + 12).map((q) => [q.leaves, q.paths, q.inverses]);
      const plain = prepared.toArray(true);
      assert(await checker.checkQueries(header, i, qs, plain, { gasLimit: 16000000 }));
      if (i === 0)
        await assert.rejects(
          vault.authorize.staticCall(altered, header, qs, cache, { gasLimit: 16000000 }),
        );
      receipt = await (await vault.authorize(pay, header, qs, cache, { gasLimit: 16000000 })).wait();
    }
    const logs = receipt.logs.filter((l) => l.address === addr).map((l) => vault.interface.parseLog(l));
    assert.equal(logs.find((e) => e.name === 'RelayFeePaid').args.weiAmount, fee);
    assert.equal(await vault.nonce(), ++counter);
    assert.equal(beforeEth - (await p.getBalance(addr)), fee + (name === 'ETH' ? amount : 0n));
    assert.equal(beforeToken - (await usdc.balanceOf(addr)), name === 'USDC' ? amount : 0n);
    if (name === 'ETH') assert.equal((await p.getBalance(recipient)) - start, amount);
    else assert.equal(await usdc.balanceOf(recipient), amount);
    checks.assets[name] = {
      payout: String(amount),
      feeWei: String(fee),
      counter: String(counter),
      alteredFeeRejected: true,
      recovered: true,
    };
    console.log(name, 'fork payout and ETH-only fee verified');
  }
  fs.writeFileSync('evidence/base-mainnet-fee-fork.json', JSON.stringify(checks, null, 2) + '\n');
} finally {
  p.destroy();
}
