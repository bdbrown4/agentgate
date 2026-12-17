import test from 'node:test';
import assert from 'node:assert/strict';
import { getPublicHttps, isPublicAddress, publicLookup } from '../src/public-https.ts';

test('only globally routable addresses are public', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(address), true, `${address} is public`);
  }
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1',
    '192.168.1.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2002:7f00:1::1', '64:ff9b::a00:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
    '192.88.99.0', '192.88.99.255', '::ffff:192.88.99.1',
    'fec0::', 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '2001::', '2001:0:ffff:ffff:ffff:ffff:ffff:ffff',
  ]) {
    assert.equal(isPublicAddress(address), false, `${address} is not public`);
  }
  assert.equal(isPublicAddress('not-an-address'), false);
});

test('mapped IPv4 representations agree with the native IPv4 decision', () => {
  for (const [address, hex] of [['8.8.8.8', '808:808'], ['192.0.2.1', 'c000:201']]) {
    for (const suffix of [address, hex]) {
      assert.equal(isPublicAddress('::ffff:' + suffix), isPublicAddress(address));
      assert.equal(isPublicAddress('0:0:0:0:0:ffff:' + suffix), isPublicAddress(address));
    }
  }
});

test('translation ranges are distinct from mapped IPv4 and include the full local-use prefix', () => {
  for (const address of [
    '::ffff:0:0:0', '::ffff:0:8.8.8.8', '0:0:0:0:ffff:0:ffff:ffff',
    '64:ff9b:1::', '64:ff9b:1:abcd::1', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff',
  ]) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress('::ffff:8.8.8.8'), true);
});

test('the resolver refuses a host that resolves to loopback', async () => {
  const error = await new Promise<Error | null>((resolve) => {
    publicLookup('localhost', {}, (err) => resolve(err as Error | null));
  });
  assert.ok(error, 'localhost resolves to a non-public address and must be refused');
  assert.match(error!.message, /non-public/);
});

test('the default transport never connects to a non-public address', async () => {
  await assert.rejects(
    getPublicHttps('https://localhost:1/oauth-client.json', AbortSignal.timeout(2_000)),
    /non-public/,
  );
});
