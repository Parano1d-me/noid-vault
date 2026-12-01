import {WASI, File, OpenFile} from '@bjorn3/browser_wasi_shim';
self.onmessage = async ({data: {method, args, root}}) => {
  let instance, input;
  try {
    const report = stage => { if (method === 'buildTransaction') self.postMessage({stage}); };
    report('Preparing proof inputs');
    if (root) {
      const material = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits']);
      const secret = new Uint8Array(await crypto.subtle.deriveBits({
        name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('NOID Reserve'),
        info: new TextEncoder().encode('native NOID mainnet wallet v1'),
      }, material, 256));
      args.secretHex = Array.from(secret, x => x.toString(16).padStart(2,'0')).join('');
      secret.fill(0);
    }
    input = new File(new TextEncoder().encode(JSON.stringify(args)));
    const output = new File([]);
    const wasi = new WASI(['reserve-native', method], [], [
      new OpenFile(input), new OpenFile(output), new OpenFile(new File([])),
    ], {debug:false});
    wasi.wasiImport.random_get = (ptr, count) => {
      const view = new Uint8Array(instance.exports.memory.buffer, ptr, count);
      for (let i=0; i<count; i+=65536) crypto.getRandomValues(view.subarray(i, i+65536));
      return 0;
    };
    const imports = {wasi_snapshot_preview1:wasi.wasiImport};
    const supportsSimd = WebAssembly.validate(Uint8Array.from([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,10,9,1,7,0,65,0,253,15,26,11]));
    let loaded;
    if (supportsSimd) {
      report('Loading the optimized proof engine');
      try {
        const response = await fetch('reserve-native-simd.wasm');
        if (!response.ok) throw Error('Optimized proof engine unavailable');
        loaded = await WebAssembly.instantiateStreaming(response, imports);
      } catch { /* Fall back to the original engine on unsupported or failed loads. */ }
    }
    if (!loaded) {
      report('Loading the proof engine');
      loaded = await WebAssembly.instantiateStreaming(fetch('reserve-native.wasm'), imports);
    }
    instance = loaded.instance;
    report('Creating the proof on this device');
    if (wasi.start(instance)) throw Error('Native NOID wallet operation failed.');
    report('Preparing the proof for verification');
    const reply = JSON.parse(new TextDecoder().decode(output.data));
    if (reply.error) throw Error(reply.error.message);
    self.postMessage({ok:reply.ok});
  } catch (error) { self.postMessage({error:error.message}); }
  finally { root?.fill(0); input?.data.fill(0); if (instance) new Uint8Array(instance.exports.memory.buffer).fill(0); self.close(); }
};
