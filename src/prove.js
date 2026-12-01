import {WASI,File,OpenFile,ConsoleStdout,PreopenDirectory} from '@bjorn3/browser_wasi_shim';
export async function prove(root,network,request,wasm,context='0'.repeat(64)){
  if(root.length!==32 || !/^[0-9a-f]{64}$/.test(network) || !/^[0-9a-f]{64}$/.test(request)) throw Error('Invalid proof input');
  const files=new Map([['root',new File(root)],['out',new PreopenDirectory('out',new Map()).dir]]);
  const directory=new PreopenDirectory('.',files);
  const log=[];
  const wasi=new WASI(['prover','out',request,network,context],['PARANO1DX_RESEARCH_ROOT_FILE=root'],
    [new OpenFile(new File([])),ConsoleStdout.lineBuffered(x=>log.push(x)),ConsoleStdout.lineBuffered(x=>log.push(x)),directory],{debug:false});
  const instance=await WebAssembly.instantiate(wasm,{wasi_snapshot_preview1:wasi.wasiImport});
  if(!globalThis.crypto?.getRandomValues) throw Error('Secure random generator required');
  try {
    const status=wasi.start(instance);
    if(status) throw Error('prover exited '+status);
    const outputs=files.get('out').contents;
    const read=name=>new TextDecoder().decode(outputs.get(name).data);
    return {meta:JSON.parse(read('native-proof.json')), proof:request==='0'.repeat(64)?null:read('evm-export.json')};
  }catch(e){throw Error(String(e)+' '+log.slice(-4).join(' '))}
  finally{new Uint8Array(instance.exports.memory.buffer).fill(0);files.get('root').data.fill(0)}
}
