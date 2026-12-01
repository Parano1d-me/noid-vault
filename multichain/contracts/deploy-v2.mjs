// Deploys FeeReserveV2Factory on Base with the same verifier, parameters and USDC as the
// live V1 factory, then checks the deployed contract against the reviewed build.
// Usage: node deploy-v2.mjs <rpc url> <key file> <output json> [--send]
// Without --send it only checks everything and estimates the cost. The key is read from a
// file and never printed.
import fs from 'node:fs';
import { Contract, ContractFactory, JsonRpcProvider, Wallet, formatEther, keccak256 } from 'ethers';

const [rpc, keyFile, out] = process.argv.slice(2);
const send = process.argv.includes('--send');
if (!rpc || !keyFile || !out) throw Error('usage: node deploy-v2.mjs <rpc url> <key file> <output json> [--send]');

const V1_FACTORY = '0x6229Dd4FDcbbc25dee4c449011e0728F26592a06';
const VERIFIER = '0xd49617c1C0414ba1205524C24ca34DC440C03459';
const VERIFIER_CODEHASH = '0x107e504f3fee32c5bb845309165e2750a0757555428e7c9500d5d885784bbddd';
const PARAMETERS = '0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const CONFIRMATIONS = 10;

const artifact = JSON.parse(fs.readFileSync(new URL('./fee-reserve-v2.json', import.meta.url), 'utf8'));
const built = artifact.FeeReserveV2Factory;
if (keccak256(built.bytecode) !== built.creationHash) throw Error('Factory bytecode does not match its creationHash');

const provider = new JsonRpcProvider(rpc, 8453, { staticNetwork: true });
const wallet = new Wallet(fs.readFileSync(keyFile, 'utf8').trim(), provider);
if ((await provider.getNetwork()).chainId !== 8453n) throw Error('Not Base mainnet (chain 8453)');
if (keccak256(await provider.getCode(VERIFIER)) !== VERIFIER_CODEHASH) throw Error('Unexpected verifier code');
const v1 = new Contract(V1_FACTORY, ['function verifier() view returns(address)', 'function parameters() view returns(bytes32)', 'function usdc() view returns(address)'], provider);
if (await v1.verifier() !== VERIFIER || await v1.parameters() !== PARAMETERS || await v1.usdc() !== USDC) throw Error('V1 factory settings differ');

const factory = new ContractFactory(built.abi, built.bytecode, wallet);
const tx = await factory.getDeployTransaction(VERIFIER, PARAMETERS, USDC);
const gas = await provider.estimateGas({ ...tx, from: wallet.address });
const fee = await provider.getFeeData();
const balance = await provider.getBalance(wallet.address);
console.log(JSON.stringify({ deployer: wallet.address, balanceEth: formatEther(balance), gas: gas.toString(),
  maxCostEth: formatEther(gas * (fee.maxFeePerGas ?? fee.gasPrice)), send }));
if (!send) process.exit(0);

const contract = await factory.deploy(VERIFIER, PARAMETERS, USDC, { gasLimit: gas * 12n / 10n });
const sent = contract.deploymentTransaction();
console.log(JSON.stringify({ tx: sent.hash, address: await contract.getAddress() }));
const receipt = await sent.wait(CONFIRMATIONS);
if (receipt.status !== 1) throw Error('Deployment failed');
const address = await contract.getAddress();
const deployed = new Contract(address, built.abi, provider);
if (await deployed.verifier() !== VERIFIER || await deployed.parameters() !== PARAMETERS || await deployed.usdc() !== USDC) throw Error('Deployed factory settings differ');
const runtime = await provider.getCode(address);
const record = { network: 'base-mainnet', chainId: 8453, factory: address, factoryCodeHash: keccak256(runtime),
  factoryCreationHash: built.creationHash, vaultCreationHash: artifact.FeeReserveV2.creationHash,
  verifier: VERIFIER, parameters: PARAMETERS, usdc: USDC, deployer: wallet.address, tx: sent.hash,
  block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(), confirmations: CONFIRMATIONS, compiler: artifact.compiler };
fs.writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record));
