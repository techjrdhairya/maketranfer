// Run: npx tsx tests/virustotal.test.ts   (fetch is stubbed: nothing leaves the machine)
import assert from 'node:assert/strict';
import { lookupHash, virusScanEnabled } from '../server/virustotal';

const h = (c: string) => c.repeat(64);
let calls = 0;
let reply: () => Response | Promise<Response> = () => new Response('{}', { status: 404 });
(globalThis as any).fetch = async (url: string, init: any) => {
  calls++;
  assert.match(url, /^https:\/\/www\.virustotal\.com\/api\/v3\/files\/[a-f0-9]{64}$/, 'only a hash is looked up');
  assert.equal(init.method, undefined, 'a GET: no file is uploaded');
  assert.equal(init.body, undefined);
  return reply();
};
const stats = (malicious: number, suspicious = 0) => () => new Response(JSON.stringify({ data: { attributes: { last_analysis_stats: { malicious, suspicious } } } }));

(async () => {
  delete process.env.VIRUSTOTAL_API_KEY;
  assert.equal(virusScanEnabled(), false);
  assert.deepEqual(await lookupHash(h('a')), { verdict: 'unknown', malicious: 0, block: false });
  assert.equal(calls, 0, 'no key: no request at all');

  process.env.VIRUSTOTAL_API_KEY = 'test';
  assert.equal(virusScanEnabled(), true);
  reply = stats(12);
  assert.deepEqual(await lookupHash(h('b')), { verdict: 'malicious', malicious: 12, block: true });
  const n = calls;
  assert.equal((await lookupHash(h('b'))).verdict, 'malicious');
  assert.equal(calls, n, 'verdicts are cached by hash');

  reply = stats(1);
  assert.deepEqual(await lookupHash(h('c')), { verdict: 'suspicious', malicious: 1, block: false });
  reply = stats(0);
  assert.equal((await lookupHash(h('d'))).verdict, 'clean');
  reply = () => new Response('{}', { status: 404 });
  assert.equal((await lookupHash(h('e'))).verdict, 'unknown'); // never seen by VirusTotal: skipped, not blocked
  reply = () => new Response('oops', { status: 500 });
  assert.equal((await lookupHash(h('f'))).block, false);
  reply = () => { throw new Error('network down'); };
  assert.equal((await lookupHash('1'.repeat(64))).verdict, 'unknown'); // errors never block a transfer
  assert.equal((await lookupHash('not-a-hash')).verdict, 'unknown');
  console.log('ok  virus scan hook: off without key, hash-only GET, cached, flags/blocks, fails open');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
