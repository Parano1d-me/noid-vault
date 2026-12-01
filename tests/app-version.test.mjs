import test from 'node:test';
import assert from 'node:assert/strict';
import { versionInfo } from '../independent-exit/app-version.mjs';

test('release version identifies the exact compiled build', () => {
  assert.deepEqual(versionInfo('0.1.0', { version: '0.1.0', commit: 'a'.repeat(40) }, true), { version: '0.1.0', build: 'aaaaaaa' });
});
test('packaged releases refuse absent or contradictory version metadata', () => {
  for (const info of [null, {}, { version: '0.2.0', commit: 'a'.repeat(40) }, { version: '0.1.0', commit: 'unknown' }])
    assert.throws(() => versionInfo('0.1.0', info, true), /version information/);
});
test('development builds are labelled and versions are bounded to numeric triplets', () => {
  assert.deepEqual(versionInfo('0.1.0', null), { version: '0.1.0', build: 'development' });
  assert.throws(() => versionInfo('<bad>', null), /Invalid application version/);
});
