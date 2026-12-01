// Operator-only pilot deposits. Quote by default; signed deposits are journaled before broadcast.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Contract, JsonRpcProvider, Wallet, Transaction, formatEther, keccak256 } from 'ethers';
import { baseMainnet as net, baseReserve } from './base-config.mjs';
const [asset, commitment, vault, option] = process.argv.slice(2);
assert(['ETH', 'USDC'].includes(asset) && /^[0-9a-f]{64}$/.test(commitment));
const p = new JsonRpcProvider('https://mainnet.base.org', undefined, {
  cacheTimeout: -1,
  batchMaxCount: 1,
  pollingInterval: 900,
});
const file = '/root/NOID/reserve-wallet/keys/mainnet-v2-pilot';
const art = JSON.parse(fs.readFileSync('evidence/temp/base-fee-contracts.json'));
const token = new Contract(
  net.usdc,
  [
    'function transfer(address,uint256) returns(bool)',
    'function balanceOf(address) view returns(uint256)',
    'event Transfer(address indexed from,address indexed to,uint256 value)',
  ],
  p,
);
const factory = new Contract(net.factory, art.ReserveFactory.abi, p);
const amount = asset === 'ETH' ? 1000000000000n : 20000n;
async function send(label, target, data, value) {
  const log = path.join(file, 'fund-' + asset + '-' + label + '.signed'),
    gasPrice = BigInt(await p.send('eth_gasPrice', []));
  let raw;
  if (fs.existsSync(log)) {
    raw = fs.readFileSync(log, 'utf8');
  } else {
    assert(gasPrice <= 10000000n);
    const signer = new Wallet(
      fs.readFileSync('/root/NOID/reserve-wallet/keys/base-relayer', 'utf8').trim(),
    );
    assert.equal(signer.address, net.sponsor);
    const gas = await p.estimateGas({ from: net.sponsor, to: target, data, value });
    const gasLimit = (gas * 115n) / 100n;
    assert(gasLimit <= 150000n);
    raw = await signer.signTransaction({
      type: 0,
      to: target,
      data,
      value,
      gasLimit,
      gasPrice,
      nonce: await p.getTransactionCount(net.sponsor, 'pending'),
      chainId: 8453,
    });
    fs.writeFileSync(log, raw, { flag: 'wx', mode: 0o600 });
  }
  const signed = Transaction.from(raw);
  assert.equal(signed.to, target);
  assert.equal(signed.from, net.sponsor);
  assert.equal(signed.data, data);
  assert.equal(signed.chainId, 8453n);
  if (label === 'gas') assert(signed.value <= 500000000000000n);
  else assert.equal(signed.value, value);
  if (!(await p.getTransaction(signed.hash))) await p.broadcastTransaction(raw);
  const r = await p.waitForTransaction(signed.hash, 1, 90000);
  assert(r?.status === 1);
  console.log(
    JSON.stringify({
      asset: label === 'gas' ? 'ETH' : 'USDC',
      vault,
      hash: r.hash,
      block: r.blockNumber,
      amount: String(label === 'gas' ? signed.value : amount),
    }),
  );
  if (label === 'token') {
    const e = r.logs
      .filter((l) => l.address.toLowerCase() === net.usdc.toLowerCase())
      .map((l) => token.interface.parseLog(l))
      .find((e) => e?.name === 'Transfer');
    assert(e?.args.from === net.sponsor && e.args.to === vault && e.args.value === amount);
  }
}
try {
  assert.equal((await p.getNetwork()).chainId, 8453n);
  assert.equal(keccak256(await p.getCode(net.factory)), net.factoryHash);
  assert.equal(baseReserve('0x' + commitment, art.ReserveVault.bytecode, net), vault);
  assert.equal(await factory.addressOf('0x' + commitment, 0), vault);
  const local = 'http://localhost:8783';
  const res = await fetch(local + '/api/mainnet/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: local },
    body: JSON.stringify({
      chain: 'base-mainnet',
      asset,
      vault,
      commitment,
      to: net.sponsor,
      amount: String(amount),
    }),
  });
  const quote = await res.json();
  assert(res.ok, JSON.stringify(quote));
  assert(quote.vault === vault && quote.to === net.sponsor && quote.asset === asset);
  assert.equal(quote.nonce, asset === 'ETH' ? '0' : '1');
  const fee = BigInt(quote.feeWei),
    eth = await p.getBalance(net.sponsor),
    reserve = await p.getBalance(vault);
  const wanted = fee + (asset === 'ETH' ? amount : 0n) + 2500000000000n;
  const needed = wanted > reserve ? wanted - reserve : 0n;
  const required = needed + fee + 3500000000000n;
  const shortage = required > eth ? required - eth : 0n;
  console.log(
    JSON.stringify({
      walletETH: formatEther(eth),
      walletUSDC: String(await token.balanceOf(net.sponsor)),
      reserveETH: formatEther(reserve),
      asset,
      feeETH: formatEther(fee),
      depositETH: formatEther(needed),
      shortfallETH: formatEther(shortage),
    }),
  );
  if (option === '--fund') {
    assert(shortage === 0n, 'Insufficient simultaneous reserve funding and relayer float');
    assert(needed <= 500000000000000n && fee <= 500000000000000n);
    if (needed || fs.existsSync(path.join(file, 'fund-' + asset + '-gas.signed')))
      await send('gas', vault, '0x', needed);
    if (
      asset === 'USDC' &&
      ((await token.balanceOf(vault)) < amount ||
        fs.existsSync(path.join(file, 'fund-USDC-token.signed')))
    )
      await send('token', net.usdc, token.interface.encodeFunctionData('transfer', [vault, amount]), 0n);
    assert((await p.getBalance(vault)) >= fee + (asset === 'ETH' ? amount : 0n));
    if (asset === 'USDC') assert((await token.balanceOf(vault)) >= amount);
  }
} finally {
  p.destroy();
}
