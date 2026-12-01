import {formatUnits,parseUnits} from 'ethers';
import {networks} from './networks.mjs';

// Keep amounts as decimal strings at the phone boundary and integers on the wire.
export function assetOn(chain, symbol) {
  const asset=networks[chain]?.assets.find(entry=>entry.symbol===symbol);
  if(!asset) throw new Error('Unknown asset on this network');
  return asset;
}
export function parseAmount(chain,symbol,input) {
  const {decimals}=assetOn(chain,symbol);
  if(typeof input!=='string'||!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(input)) throw new Error('Enter a decimal amount');
  if((input.split('.')[1]?.length??0)>decimals) throw new Error('Too many decimal places for this asset');
  const value=parseUnits(input,decimals);
  const max=chain==='solana'?(1n<<64n)-1n:(1n<<256n)-1n;
  if(value<=0n||value>max) throw new Error('Amount outside the network range');
  return value;
}
export function displayAmount(chain,symbol,units) {
  return formatUnits(units,assetOn(chain,symbol).decimals);
}
