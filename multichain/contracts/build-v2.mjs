// Reproducible build of FeeReserveV2. Usage: node build-v2.mjs <parano1dx clone>
// First rebuilds the deployed FeeReserve.sol and requires the deployed creationHash,
// which proves the compiler, settings and upstream sources are the ones used on mainnet.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import solc from 'solc';
import {keccak256} from 'ethers';

const here = path.dirname(fileURLToPath(import.meta.url));
const upstream = process.argv[2];
if (!upstream) throw Error('Usage: node build-v2.mjs <path to Parano1dX clone>');
const commit = '11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c';
const deployed = {
  FeeReserve: '0x47c3f51c9b1502a85a285fc1cba3b959b697cd6113afcff5f89b1b243f642cf8',
  FeeReserveFactory: '0x7ad12d22edbd06b69df68fa23e11886af48d0366d782f389c096ad980e347131',
};
const settings = {
  optimizer: {enabled: true, runs: 200}, viaIR: true, evmVersion: 'cancun',
  outputSelection: {'*': {'*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object']}},
};
// Upstream files come from the git blob (LF), never a Windows checkout. Local files are
// normalised to LF because the source bytes are part of the metadata hash in the bytecode.
const local = name => fs.readFileSync(path.join(here, name), 'utf8').replace(/\r\n/g, '\n');
const upstreamSources = {};
for (const name of ['VVerifier', 'VField', 'VParameters', 'VSampler'])
  upstreamSources[name + '.sol'] = {content: execFileSync('git', ['-C', upstream, 'show', `${commit}:experiments/native-vault/evm/${name}.sol`], {encoding: 'utf8'})};

function compile(file) {
  const out = JSON.parse(solc.compile(JSON.stringify({language: 'Solidity', sources: {[file]: {content: local(file)}, ...upstreamSources}, settings}), {
    import(name) {
      if (!name.startsWith('@openzeppelin/contracts/') || name.includes('..')) return {error: 'unexpected import'};
      return {contents: fs.readFileSync(path.join(here, 'node_modules', name), 'utf8')};
    },
  }));
  assert.deepEqual((out.errors ?? []).filter(e => e.severity === 'error').map(e => e.formattedMessage), []);
  return out.contracts;
}
function artifact(c) {
  assert(c.evm.deployedBytecode.object.length / 2 <= 24576, 'contract too large');
  const bytecode = '0x' + c.evm.bytecode.object;
  return {abi: c.abi, bytecode, creationHash: keccak256(bytecode)};
}

const old = compile('FeeReserve.sol');
for (const [name, hash] of Object.entries(deployed)) {
  const got = artifact(old['FeeReserve.sol'][name]).creationHash;
  assert.equal(got, hash, `${name} rebuild does not match the deployed creationHash`);
  console.log(name, got, 'matches deployed');
}
const built = compile('FeeReserveV2.sol');
const result = {compiler: solc.version(), upstreamCommit: commit, settings: {optimizer: settings.optimizer, viaIR: true, evmVersion: 'cancun'}};
for (const name of ['FeeReserveV2', 'FeeReserveV2Factory']) {
  result[name] = artifact(built['FeeReserveV2.sol'][name]);
  console.log(name, result[name].creationHash, (built['FeeReserveV2.sol'][name].evm.deployedBytecode.object.length / 2) + ' bytes');
}
result.VVerifier = {abi: built['VVerifier.sol'].VVerifier.abi};
fs.writeFileSync(path.join(here, 'fee-reserve-v2.json'), JSON.stringify(result, null, 1) + '\n');
