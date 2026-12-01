import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import solc from 'solc';
import {keccak256} from 'ethers';
import assert from 'node:assert/strict';
export const upstream='/root/NOID/source-mainnet';
const commit='11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c';
export function build(){
  const sourceDir='experiments/native-vault/evm/';
  const names=['VField','VSampler','VParameters','VVerifier','Parano1dVault','Parano1dFactory'];
  const sources={};
  for(const name of names){
    const file=name+'.sol';
    const content=execFileSync('git',['-C',upstream,'show',commit+':'+sourceDir+file],{encoding:'utf8'});
    sources[file]={content};
  }
  sources['ReserveVault.sol']={content:readFileSync('contracts/ReserveVault.sol','utf8')};
  const settings={optimizer:{enabled:true,runs:200},viaIR:true,evmVersion:'cancun',outputSelection:{'*':{'*':['abi','evm.bytecode.object','evm.deployedBytecode.object']}}};
  const built=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources,settings}),{import(file){
    if(!file.startsWith('@openzeppelin/contracts/')||file.includes('..'))return {error:'unexpected import'};
    return {contents:readFileSync(path.join('node_modules',file),'utf8')};
  }}));
  assert.deepEqual((built.errors??[]).filter(e=>e.severity==='error').map(e=>e.formattedMessage),[]);
  const artifacts={};
  const evidence={commit,compiler:solc.version(),optimizerRuns:200,evmVersion:'cancun',contracts:{}};
  for(const [name,file] of Object.entries({VVerifier:'VVerifier',Parano1dVault:'Parano1dVault',Parano1dFactory:'Parano1dFactory',ReserveVault:'ReserveVault',ReserveFactory:'ReserveVault'})){
    const c=built.contracts[file+'.sol'][name];
    const size=c.evm.deployedBytecode.object.length/2;
    assert.ok(size<=24576);
    artifacts[name]={bytecode:'0x'+c.evm.bytecode.object,abi:c.abi};
    evidence.contracts[name]={runtimeTemplateBytes:size,creationHash:keccak256(artifacts[name].bytecode)};
  }
  mkdirSync('evidence/temp',{recursive:true});
  writeFileSync('evidence/temp/contracts.json',JSON.stringify(artifacts));
  writeFileSync('evidence/build.json',JSON.stringify(evidence,null,2)+'\n');
}
build();
