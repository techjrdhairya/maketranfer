// Run: npx tsx tests/e2ee.test.ts
import assert from 'node:assert/strict';
import { ENC_CHUNK, blobSink, cipherSize, decryptStream, encryptFile, generateLocalKeys, safetyCode, DecryptError } from '../src/lib/e2ee';
import { cipherSize as serverCipherSize, ENC_CHUNK as SERVER_CHUNK } from '../server/enc';

const streamOf = (bytes: Uint8Array, piece = 70_000) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += piece) c.enqueue(bytes.slice(i, i + piece));
      c.close();
    },
  });

async function roundTrip(size: number) {
  const alice = await generateLocalKeys();
  const bob = await generateLocalKeys();
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(size, i + 65536)));
  const { blob, enc } = await encryptFile(new Blob([data]), 'a.bin', alice, bob.pub);
  assert.equal(blob.size, cipherSize(size));
  assert.equal(blob.size, serverCipherSize(size), 'client and server agree on stored size');
  const stored = new Uint8Array(await blob.arrayBuffer());
  const sink = blobSink();
  await decryptStream(streamOf(stored), enc, 'a.bin', bob, sink);
  const out = new Uint8Array(await sink.finish().arrayBuffer());
  assert.equal(out.length, size);
  assert.ok(Buffer.compare(Buffer.from(out), Buffer.from(data)) === 0, `plaintext matches (${size})`);
  return { alice, bob, enc, stored, data };
}

async function expectFail(label: string, fn: () => Promise<void>) {
  await assert.rejects(fn, DecryptError, label);
}

(async () => {
  assert.equal(ENC_CHUNK, SERVER_CHUNK);
  for (const size of [0, 1, 1000, ENC_CHUNK - 1, ENC_CHUNK, ENC_CHUNK + 1, 3 * ENC_CHUNK + 17]) await roundTrip(size);
  console.log('ok  round trips (0 B .. 3 MiB)');

  const { alice, bob, enc, stored } = await roundTrip(2 * ENC_CHUNK + 5);
  const dec = (bytes: Uint8Array, info = enc, name = 'a.bin', who = bob) => decryptStream(streamOf(bytes), info, name, who, blobSink());

  await expectFail('flipped bit', async () => { const b = stored.slice(); b[100] ^= 1; await dec(b); });
  await expectFail('renamed file', async () => { await dec(stored, enc, 'b.bin'); });
  await expectFail('truncated at a chunk boundary', async () => { await dec(stored.slice(0, ENC_CHUNK + 16)); });
  await expectFail('truncated mid chunk', async () => { await dec(stored.slice(0, stored.length - 3)); });
  await expectFail('extra bytes appended', async () => { const b = new Uint8Array(stored.length + 1); b.set(stored); await dec(b); });
  await expectFail('chunks swapped', async () => {
    const c = ENC_CHUNK + 16;
    const b = stored.slice();
    b.set(stored.slice(c, 2 * c), 0);
    b.set(stored.slice(0, c), c);
    await dec(b);
  });
  await expectFail('wrong receiver key', async () => { await dec(stored, enc, 'a.bin', await generateLocalKeys()); });
  await expectFail('different salt', async () => { await dec(stored, { ...enc, salt: 'AAAAAAAAAAAAAAAAAAAAAA' }); });
  await expectFail('lied about size', async () => { await dec(stored, { ...enc, size: enc.size - 1 }); });
  console.log('ok  tamper checks (bit flip, rename, truncate, extend, reorder, wrong key, salt, size)');

  // two transfers of the same file use different keys/ivs
  const a = await encryptFile(new Blob(['same']), 'x', alice, bob.pub);
  const b = await encryptFile(new Blob(['same']), 'x', alice, bob.pub);
  assert.notEqual(a.enc.salt, b.enc.salt);
  assert.notDeepEqual(new Uint8Array(await a.blob.arrayBuffer()), new Uint8Array(await b.blob.arrayBuffer()));
  assert.equal(await safetyCode(alice.pub, bob.pub), await safetyCode(bob.pub, alice.pub));
  // the private key must not be extractable
  await assert.rejects(crypto.subtle.exportKey('pkcs8', alice.priv));
  console.log('ok  per-transfer uniqueness, symmetric safety code, private key non-extractable');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
