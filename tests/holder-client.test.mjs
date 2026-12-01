import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { creationProfile, holderClient, holderEndpoint } from '../independent-exit/holder-client.mjs';

const safeStorage = { isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a),
  decryptString: value => Buffer.from(value).map(byte => byte ^ 0x5a).toString() };
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-holder-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, safeStorage, owner: 'synthetic-owner', endpoint: 'http://127.0.0.1:1/holder/' };
}
test('release holder endpoint ignores renderer inputs; tests require loopback', () => {
  assert.equal(holderEndpoint('https://elsewhere.example/'), 'https://vault.parano1d.me/app/native-mainnet/holder/');
  assert.equal(holderEndpoint('http://127.0.0.1:12/holder', true), 'http://127.0.0.1:12/holder/');
  for (const url of ['https://127.0.0.1/', 'http://example.com/', 'http://user@127.0.0.1/', 'http://127.0.0.1/?x=1']) assert.throws(() => holderEndpoint(url, true));
});
test('holder cookie stays protected, persists across restart and never goes to another wallet', async t => {
  const options = await fixture(t), cookie = 'ab'.repeat(32), calls = [];
  const fetch = async (url, request) => {
    calls.push({ url: String(url), ...request });
    return new Response(JSON.stringify({ allowed: false, linked: false }), { headers: { 'set-cookie': `__Host-noid-holder=${cookie}; Path=/; HttpOnly; Secure` } });
  };
  const call = holderClient({ ...options, fetch });
  await call('create'); await call('deposit');
  assert.equal(calls[0].headers.Cookie, undefined);
  assert.equal(calls[1].headers.Cookie, `__Host-noid-holder=${cookie}`);
  assert.equal(calls[0].redirect, 'error');
  assert.equal((await fs.readFile(path.join(options.dir, 'holder-session.bin'))).includes(cookie), false);
  await holderClient({ ...options, fetch })('pending');
  assert.equal(calls[2].headers.Cookie, `__Host-noid-holder=${cookie}`);
  await holderClient({ ...options, fetch, owner: 'different-owner' })('pending');
  assert.equal(calls[3].headers.Cookie, undefined);
});
test('holder refuses unknown action, malformed cookie and service failure', async t => {
  const options = await fixture(t);
  let calls = 0;
  const call = holderClient({ ...options, fetch: async () => { calls++; return new Response('{}', { headers: { 'set-cookie': 'another=value' } }); } });
  await assert.rejects(call('native-submit', {}), /Invalid holder/); assert.equal(calls, 0);
  await assert.rejects(call('pending'), /Invalid holder session response/);
  await assert.rejects(holderClient({ ...options, fetch: async () => new Response(' '.repeat(16385)) })('pending'), /too large/);
  await assert.rejects(holderClient({ ...options, fetch: async () => new Response('{"error":"No match"}', { status: 400 }) })('verify', { txid: '00'.repeat(32) }), /No match/);
});
test('new-profile marker is owner-bound; existing restores have no new gate', async t => {
  const options = await fixture(t), profile = creationProfile(options);
  assert.equal(await profile.read(options.owner), false);
  await profile.create(options.owner);
  assert.equal(await creationProfile(options).read(options.owner), true);
  await assert.rejects(profile.read('another-owner'), /creation record/);
  await profile.clear(); assert.equal(await profile.read(options.owner), false);
});
test('unreadable protected profile and holder session fail closed', async t => {
  const options = await fixture(t);
  await fs.writeFile(path.join(options.dir, 'wallet-profile.bin'), 'broken');
  await fs.writeFile(path.join(options.dir, 'holder-session.bin'), 'broken');
  await assert.rejects(creationProfile(options).read(options.owner), /creation record/);
  await assert.rejects(holderClient({ ...options, fetch: () => { throw Error('must not fetch'); } })('pending'), /session could not be read/);
});
