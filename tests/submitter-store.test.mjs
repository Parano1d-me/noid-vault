import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { openSubmitterStore } from '../independent-exit/submitter-store.mjs';

const script = fileURLToPath(import.meta.url);
if (process.argv[2] === '--worker' || process.argv[2] === '--abrupt-worker') {
  let input = ''; for await (const part of process.stdin) input += part;
  const { file, job } = JSON.parse(input); let store;
  try {
    store = openSubmitterStore(file); store.accept(job);
    if (process.argv[2] === '--abrupt-worker') process.exit(0);
    process.stdout.write('accepted');
  }
  catch (error) { process.stdout.write(`rejected: ${error.message}`); }
  finally { store?.close(); }
} else {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'noid-submitter-store-'));
  const wallet = Wallet.createRandom(), target = Wallet.createRandom().address;
  const id = byte => `0x${byte.repeat(64)}`;
  const rawTransactions = await Promise.all(Array.from({ length: 7 }, (_, nonce) => wallet.signTransaction({
    chainId: 8453, type: 0, nonce, to: target, value: 0, gasLimit: 30000, gasPrice: 1,
  })));
  const job = { id: id('1'), requestHash: id('2'), sender: wallet.address, latestNonce: 0, pendingNonce: 0, rawTransactions };
  const file = path.join(directory, 'jobs.sqlite'); let store;
  function worker(payload, mode = '--worker') {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = ''; child.stdout.on('data', chunk => out += chunk); child.stderr.on('data', chunk => err += chunk);
      child.on('error', reject); child.on('close', code => code === 0 ? resolve(out) : reject(Error(err)));
      child.stdin.end(JSON.stringify(payload));
    });
  }
  try {
    store = openSubmitterStore(file);
    assert.throws(() => store.accept({ ...job, pendingNonce: 1 }), /nonce/);
    assert.throws(() => store.accept({ ...job, rawTransactions: [...rawTransactions].reverse() }), /reserved sequence/);
    const wrongChain = await wallet.signTransaction({ chainId: 1, type: 0, nonce: 0, to: target, value: 0, gasLimit: 30000, gasPrice: 1 });
    const transfersValue = await wallet.signTransaction({ chainId: 8453, type: 0, nonce: 0, to: target, value: 1, gasLimit: 30000, gasPrice: 1 });
    const otherWallet = Wallet.createRandom();
    const wrongSender = await otherWallet.signTransaction({ chainId: 8453, type: 0, nonce: 0, to: target, value: 0, gasLimit: 30000, gasPrice: 1 });
    for (const bad of [wrongChain, transfersValue, wrongSender])
      assert.throws(() => store.accept({ ...job, rawTransactions: [bad, ...rawTransactions.slice(1)] }), /reserved sequence/);
    let saved = store.accept(job);
    assert.equal(saved.state, 'active');
    assert.deepEqual(store.accept(job), saved);
    assert.throws(() => store.accept({ ...job, requestHash: id('3') }), /different request/);
    assert.throws(() => store.accept({ ...job, id: id('4') }), /active job/);
    assert.throws(() => store.confirm(job.id, 1, {}), /out-of-order/);
    assert.throws(() => store.confirm(job.id, 0, { hash: id('0'), status: 1, blockNumber: 10, blockHash: id('9') }), /confirmation/);
    saved = store.confirm(job.id, 0, { hash: saved.entries[0].hash, status: 1, blockNumber: 10, blockHash: id('9') });
    store.close(); store = undefined;
    store = openSubmitterStore(file); saved = store.get(job.id);
    assert.equal(saved.confirmed, 1); assert.equal(saved.entries[0].blockHash, id('9'));
    assert.equal(await worker({ file, job: { ...job, id: id('4') } }), 'rejected: Sender already has an active job');
    for (let i = 1; i < saved.entries.length; i++)
      saved = store.confirm(job.id, i, { hash: saved.entries[i].hash, status: 1, blockNumber: 10 + i, blockHash: id('9') });
    assert.equal(saved.state, 'complete');
    assert.throws(() => store.accept({ ...job, id: id('4') }), /manual reconciliation/);
    store.close(); store = undefined;
    const raceFile = path.join(directory, 'race.sqlite');
    const init = openSubmitterStore(raceFile); init.close();
    const results = await Promise.all([worker({ file: raceFile, job }), worker({ file: raceFile, job: { ...job, id: id('4') } })]);
    assert.equal(results.filter(result => result === 'accepted').length, 1);
    assert.equal(results.filter(result => result.includes('active job')).length, 1);
    const crashFile = path.join(directory, 'abrupt.sqlite');
    await worker({ file: crashFile, job }, '--abrupt-worker');
    store = openSubmitterStore(crashFile);
    assert.deepEqual(store.get(job.id).entries.map(entry => entry.raw), rawTransactions);
    assert.equal(store.get(job.id).state, 'active');
    console.log('PASS durable submitter journal: abrupt process exit, idempotency, ordered confirmations, and concurrent sender exclusion');
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
}
