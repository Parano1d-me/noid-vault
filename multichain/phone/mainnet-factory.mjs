// Quote by default. Reuses the exact live verifier and signs only this pinned deployment.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  Transaction,
  getCreateAddress,
  keccak256,
  formatEther,
} from 'ethers';
import { baseMainnet as network, baseReserve } from './base-config.mjs';
const send = process.argv.includes('--deploy');
const fork = process.env.NOID_PILOT_FORK === '1';
const rpc = new JsonRpcProvider(
  fork ? 'http://127.0.0.1:18543' : 'https://mainnet.base.org',
  undefined,
  { batchMaxCount: 1, cacheTimeout: -1 },
);
const art = JSON.parse(
  fs.readFileSync(new URL('../evidence/temp/base-fee-contracts.json', import.meta.url)),
);
const unit = new ContractFactory(art.ReserveFactory.abi, art.ReserveFactory.bytecode);
const args = [network.verifier, network.parameters, network.usdc];
const unsigned = await unit.getDeployTransaction(...args);
const directory = fork
  ? '/tmp/noid-base-mainnet-factory-fork'
  : '/root/NOID/reserve-wallet/keys/mainnet-v2-pilot';
const journal = path.join(directory, 'factory.signed');
try {
  assert.equal((await rpc.getNetwork()).chainId, 8453n);
  assert.equal(keccak256(art.ReserveFactory.bytecode), network.factoryCreationHash);
  assert.equal(keccak256(await rpc.getCode(network.verifier)), network.verifierHash);
  const expected = keccak256(await rpc.call({ ...unsigned, from: network.sponsor }));
  assert.equal(expected, network.factoryHash);
  const code = await rpc.getCode(network.factory);
  if (code !== '0x') assert.equal(keccak256(code), expected);
  else {
    const gas = await rpc.estimateGas({ ...unsigned, from: network.sponsor }),
      price = fork
        ? (await rpc.getBlock('latest')).baseFeePerGas + 1000000n
        : BigInt(await rpc.send('eth_gasPrice', []));
    console.log(
      'Factory execution estimate',
      String(gas),
      'gas,',
      formatEther(gas * price),
      'ETH before L1 data',
    );
    if (!send && !fork) {
      console.log('Quote only.');
      process.exitCode = 0;
    } else {
      const tx = { ...unsigned, type: 0, chainId: 8453, gasPrice: price, gasLimit: (gas * 115n) / 100n };
      assert(price <= 10000000n && tx.gasPrice * tx.gasLimit <= 20000000000000n, 'Fee quote expired');
      let hash;
      if (fork) {
        assert.match(await rpc.send('web3_clientVersion', []), /anvil/i);
        await rpc.send('anvil_impersonateAccount', [network.sponsor]);
        const signer = await rpc.getSigner(network.sponsor);
        assert.equal(
          getCreateAddress({
            from: network.sponsor,
            nonce: await rpc.getTransactionCount(network.sponsor),
          }),
          network.factory,
        );
        hash = (await signer.sendTransaction(tx)).hash;
      } else {
        process.umask(0o077);
        fs.mkdirSync(directory, { mode: 0o700, recursive: true });
        if (!fs.existsSync(journal)) {
          const nonce = await rpc.getTransactionCount(network.sponsor, 'pending');
          assert.equal(getCreateAddress({ from: network.sponsor, nonce }), network.factory);
          const signer = new Wallet(
            fs.readFileSync('/root/NOID/reserve-wallet/keys/base-relayer', 'utf8').trim(),
          );
          assert.equal(signer.address, network.sponsor);
          fs.writeFileSync(journal, await signer.signTransaction({ ...tx, nonce }), {
            flag: 'wx',
            mode: 0o600,
          });
        }
        const raw = fs.readFileSync(journal, 'utf8'),
          saved = Transaction.from(raw);
        assert.equal(saved.data, unsigned.data);
        assert.equal(saved.from, network.sponsor);
        assert.equal(saved.chainId, 8453n);
        assert.equal(getCreateAddress({ from: saved.from, nonce: saved.nonce }), network.factory);
        hash = saved.hash;
        if (!(await rpc.getTransaction(hash))) await rpc.broadcastTransaction(raw);
      }
      const receipt = await rpc.waitForTransaction(hash, 1, 90000);
      assert.equal(receipt?.status, 1);
      console.log('Factory transaction', hash, network.factory);
    }
  }
  if ((await rpc.getCode(network.factory)) !== '0x') {
    const f = new Contract(network.factory, art.ReserveFactory.abi, rpc);
    assert.equal(await f.verifier(), network.verifier);
    assert.equal(await f.parameters(), network.parameters);
    assert.equal(keccak256(await rpc.getCode(network.factory)), expected);
    const owner = '0x' + '00'.repeat(32);
    assert.equal(await f.addressOf(owner, 0), baseReserve(owner, art.ReserveVault.bytecode, network));
    console.log('Factory, verifier, native USDC and deterministic reserve address verified.');
  }
} finally {
  rpc.destroy();
}
