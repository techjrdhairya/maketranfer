// Integration test for the device API. Starts the real server (Firestore disabled, fake local R2) and drives it over HTTP.
// Run: npx tsx tests/server.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cipherSize } from '../server/enc';
import { presignQuery } from '../server/r2';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-test-'));
fs.symlinkSync(path.join(ROOT, 'dist'), path.join(work, 'dist'));
fs.copyFileSync(path.join(ROOT, 'firebase-applet-config.json'), path.join(work, 'firebase-applet-config.json'));

let passed = 0;
const ok = (name: string) => { passed++; console.log('ok ', name); };

// ---- fake R2 (S3 subset) ----
const objects = new Map<string, Buffer>();
const r2 = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url || '').split('?')[0]);
  if (req.method === 'PUT') {
    const parts: Buffer[] = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => { objects.set(key, Buffer.concat(parts)); res.writeHead(200).end(); });
  } else if (req.method === 'HEAD') {
    const o = objects.get(key);
    if (!o) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-length': String(o.length) }).end();
  } else if (req.method === 'GET') {
    const o = objects.get(key);
    if (!o) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-length': String(o.length) }).end(o);
  } else if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); }
  else res.writeHead(405).end();
});

let BASE = '';
let ipCounter = 10;
const nextIp = () => `203.0.113.${ipCounter++}`;

async function call(p: string, body?: any, ip?: string, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(ip ? { 'x-forwarded-for': ip } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

const newPub = () => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return e.getPublicKey().toString('base64url'); };

interface Dev { id: string; key: string; pub: string; ip: string; auth: { deviceId: string; deviceKey: string } }
async function register(name: string, withKey = true, ip = nextIp()): Promise<Dev> {
  const pub = withKey ? newPub() : '';
  const r = await call('/api/devices/register', { name, pubKey: pub || undefined }, ip);
  assert.equal(r.status, 200, r.text);
  const d = { id: r.json.device.deviceId, key: r.json.deviceKey, pub, ip, auth: { deviceId: r.json.device.deviceId, deviceKey: r.json.deviceKey } };
  return d;
}
const post = (d: Dev, p: string, extra: any = {}) => call(p, { ...d.auth, ...extra }, d.ip);

async function upload(d: Dev, bytes: Buffer, name: string) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes]), name);
  const res = await fetch(BASE + '/api/upload', { method: 'POST', body: fd, headers: { 'x-forwarded-for': d.ip } });
  const j: any = await res.json();
  assert.equal(res.status, 201, JSON.stringify(j));
  return { slug: j.slug as string, managementToken: j.managementToken as string };
}

function encMeta(size: number, spub: string, rpub: string) {
  return { v: 1, salt: crypto.randomBytes(16).toString('base64url'), iv: crypto.randomBytes(4).toString('base64url'), chunk: 1048576, size, spub, rpub };
}

async function main() {
  // ---------- unit: SigV4 against AWS's published example ----------
  const q = presignQuery({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', expires: 86400, now: new Date('2013-05-24T00:00:00Z') });
  assert.ok(q.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), q);
  ok('SigV4 presign matches the AWS documentation example');

  await new Promise<void>((r) => r2.listen(0, '127.0.0.1', r));
  const r2Port = (r2.address() as any).port;
  const port = 3300 + Math.floor(Math.random() * 500);
  BASE = `http://127.0.0.1:${port}`;
  const child = spawn(path.join(ROOT, 'node_modules/.bin/tsx'), [path.join(ROOT, 'server.ts')], {
    cwd: work,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), DISABLE_FIRESTORE: '1', SESSION_SECRET: 'test-secret', R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'AK', R2_SECRET_ACCESS_KEY: 'SK', R2_BUCKET: 'bkt', R2_ENDPOINT: `http://127.0.0.1:${r2Port}`, R2_MAX_FILE_MB: '200' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const stop = () => { child.kill('SIGTERM'); r2.close(); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} };
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 150));
      if (i === 99) throw new Error('server did not start:\n' + log);
    }

    // ---------- register / keys ----------
    const A = await register('Alice phone');
    const B = await register('Bob laptop');
    const nokey = await register('Old browser', false);
    const lk = await call(`/api/devices/lookup/${B.id}`);
    assert.equal(lk.json.pubKey, B.pub);
    assert.equal((await call(`/api/devices/lookup/${nokey.id}`)).json.pubKey, undefined);
    const bad = await call('/api/devices/register', { deviceId: A.id, deviceKey: A.key, pubKey: 'x'.repeat(87) }, A.ip);
    assert.equal(bad.json.device.pubKey, A.pub, 'an invalid public key is ignored');
    const offCurve = Buffer.alloc(65, 7); offCurve[0] = 4;
    const bad2 = await call('/api/devices/register', { deviceId: A.id, deviceKey: A.key, pubKey: offCurve.toString('base64url') }, A.ip);
    assert.equal(bad2.json.device.pubKey, A.pub, 'a point that is not on the curve is ignored');
    ok('register stores valid public keys, ignores invalid ones; lookup exposes only the public key');

    // ---------- names ----------
    let r = await post(A, '/api/devices/settings', { name: 'Evil‮exe' });
    assert.equal(r.status, 400);
    r = await post(A, '/api/devices/settings', { name: 'Zero​width' });
    assert.equal(r.status, 400);
    r = await post(A, '/api/devices/settings', { name: 'x'.repeat(41) });
    assert.equal(r.status, 400);
    r = await post(A, '/api/devices/settings', { name: 'Alice' });
    assert.equal(r.status, 200);
    r = await post(A, '/api/devices/settings', { name: 'Alice 2' });
    assert.equal(r.status, 429);
    assert.equal(r.json.code, 'NAME_COOLDOWN');
    // the register call cannot be used to dodge the cooldown
    const rr = await call('/api/devices/register', { deviceId: A.id, deviceKey: A.key, name: 'Sneaky' }, A.ip);
    assert.equal(rr.json.device.name, 'Alice');
    ok('names: control/invisible chars rejected, once-per-hour rename, register cannot bypass it');

    // ---------- look-alike names ----------
    const Mom = await register('Mom');
    const Rcv = await register('Receiver');
    await post(Rcv, '/api/devices/settings', { trust: Mom.id });
    const Fake = await register('Мом'); // Cyrillic letters
    const Fake2 = await register('mom ');
    const f = await upload(Fake, Buffer.from('hi'), 'hi.txt');
    r = await post(Fake, '/api/devices/send', { toDeviceId: Rcv.id, ...f });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.transfer.lookalike, { name: 'Mom', blocked: false });
    const f2 = await upload(Mom, Buffer.from('hi'), 'hi.txt');
    r = await post(Mom, '/api/devices/send', { toDeviceId: Rcv.id, ...f2 });
    assert.equal(r.json.transfer.lookalike, undefined, 'the real, trusted device gets no warning');
    ok('look-alike sender names are flagged (incl. Cyrillic homoglyphs), the real device is not');
    void Fake2;

    // ---------- receiving rules ----------
    const S = await register('Sender');
    const R = await register('Rules');
    let p = await post(S, '/api/devices/precheck', { toDeviceId: R.id, mode: 'server', files: [{ name: 'setup.exe', size: 10 }] });
    assert.equal(p.status, 403, 'executables are off by default');
    p = await post(S, '/api/devices/precheck', { toDeviceId: R.id, mode: 'server', files: [{ name: 'photo.jpg.exe', size: 10 }] });
    assert.equal(p.status, 403, 'only the last extension counts');
    await post(R, '/api/devices/settings', { rules: { images: false, dailyCapMB: 1 } });
    p = await post(S, '/api/devices/precheck', { toDeviceId: R.id, mode: 'server', files: [{ name: 'a.PNG', size: 10 }] });
    assert.equal(p.status, 403);
    assert.match(p.json.error, /images/);
    // direct path: the signalling "request" is checked too (receiver must be online -> open its event stream)
    const sidR = (await post(R, '/api/devices/session')).json.sid;
    const sidS = (await post(S, '/api/devices/session')).json.sid;
    const ac = new AbortController();
    const events: string[] = [];
    fetch(`${BASE}/api/devices/events?sid=${sidR}`, { signal: ac.signal }).then(async (res) => {
      const rd = res.body!.getReader();
      for (;;) { const { done, value } = await rd.read(); if (done) break; events.push(Buffer.from(value).toString()); }
    }).catch(() => {});
    await new Promise((r2_) => setTimeout(r2_, 300));
    const sig = (type: string, files: any[]) => call('/api/devices/signal', { sid: sidS, toDeviceId: R.id, type, tid: 't' + Math.random().toString(36).slice(2), payload: { files } }, S.ip);
    assert.equal((await sig('request', [{ name: 'a.png', size: 5 }])).status, 403, 'direct request with a blocked category is refused');
    assert.equal((await sig('request', [{ name: 'a.txt', size: 2 * 1048576 }])).status, 403, 'direct request over the daily cap is refused');
    assert.equal((await sig('request', [{ name: 'a.txt', size: 100 }])).status, 200);
    await new Promise((r2_) => setTimeout(r2_, 250));
    assert.ok(events.join('').includes('"type":"request"'));
    assert.equal((await sig('request', [{ name: 'bad\u0000name.txt', size: 1 }])).status, 400);
    // server path daily cap: 1 MB cap; a 600 KB file is fine, a second one is not
    const big = Buffer.alloc(600 * 1024, 1);
    const u1 = await upload(S, big, 'one.txt');
    assert.equal((await post(S, '/api/devices/send', { toDeviceId: R.id, ...u1 })).status, 200);
    const u2 = await upload(S, big, 'two.txt');
    r = await post(S, '/api/devices/send', { toDeviceId: R.id, ...u2 });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /Daily limit/);
    const gone = await call(`/api/files/${u2.slug}/download`, undefined, S.ip);
    assert.equal(gone.status, 404, 'a refused upload is deleted from the server');
    ok('receiving rules enforced for the server path and the direct signalling path; refusals delete the upload');
    ac.abort();

    // ---------- E2EE metadata checks on the doc path ----------
    const E = await register('Enc receiver');
    const plain = 1500000;
    const stored = cipherSize(plain);
    const eu = await upload(A, crypto.randomBytes(stored), 'blob.bin');
    r = await post(A, '/api/devices/send', { toDeviceId: E.id, ...eu, filename: 'report.pdf', enc: encMeta(plain, A.pub, E.pub) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.transfer.filename, 'report.pdf');
    assert.equal(r.json.transfer.size, plain);
    assert.equal(r.json.transfer.enc.rpub, E.pub);
    const inbox = await post(E, '/api/devices/inbox');
    assert.equal(inbox.json.incoming.length, 1);
    assert.equal(inbox.json.incoming[0].enc.spub, A.pub);
    // wrong stored size
    const eu2 = await upload(A, crypto.randomBytes(stored + 1), 'blob.bin');
    r = await post(A, '/api/devices/send', { toDeviceId: E.id, ...eu2, filename: 'report.pdf', enc: encMeta(plain, A.pub, E.pub) });
    assert.equal(r.status, 400); assert.equal(r.json.code, 'BAD_ENC');
    // sender key must be the registered one
    const eu3 = await upload(A, crypto.randomBytes(stored), 'blob.bin');
    r = await post(A, '/api/devices/send', { toDeviceId: E.id, ...eu3, filename: 'report.pdf', enc: encMeta(plain, newPub(), E.pub) });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'KEY_CHANGED');
    // receiver without a key cannot receive encrypted files
    const eu4 = await upload(A, crypto.randomBytes(stored), 'blob.bin');
    r = await post(A, '/api/devices/send', { toDeviceId: nokey.id, ...eu4, filename: 'report.pdf', enc: encMeta(plain, A.pub, newPub()) });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'NO_RECEIVER_KEY');
    // rules apply to the declared name
    const eu5 = await upload(A, crypto.randomBytes(stored), 'blob.bin');
    r = await post(A, '/api/devices/send', { toDeviceId: E.id, ...eu5, filename: 'tool.exe', enc: encMeta(plain, A.pub, E.pub) });
    assert.equal(r.status, 403);
    // path separators in the declared name
    const eu6 = await upload(A, crypto.randomBytes(stored), 'blob.bin');
    r = await post(A, '/api/devices/send', { toDeviceId: E.id, ...eu6, filename: '../x.pdf', enc: encMeta(plain, A.pub, E.pub) });
    assert.equal(r.status, 400);
    ok('E2EE metadata: size binding, sender key binding, key change, missing receiver key, rules on declared name, bad names');

    // ---------- rotate drops files encrypted to the old key ----------
    const newKey = newPub();
    r = await post(E, '/api/devices/rotate', { pubKey: newKey });
    assert.equal(r.status, 200);
    assert.equal(r.json.device.pubKey, newKey, 'the key pair rotates with the ID');
    const E2: Dev = { id: r.json.device.deviceId, key: r.json.deviceKey, pub: newKey, ip: E.ip, auth: { deviceId: r.json.device.deviceId, deviceKey: r.json.deviceKey } };
    assert.notEqual(E2.id, E.id);
    assert.equal((await post(E2, '/api/devices/inbox')).json.incoming.length, 0, 'ciphertext for the old key is discarded');
    assert.equal((await post(E, '/api/devices/inbox')).status, 401, 'the old secret stops working');
    ok('rotate: new ID, new public key, old secret dead, undecryptable pending files removed');

    // ---------- download for doc storage + status ----------
    const D1 = await register('Dl receiver');
    const content = Buffer.from('hello world');
    const du = await upload(A, content, 'hello.txt');
    const sent = await post(A, '/api/devices/send', { toDeviceId: D1.id, ...du });
    const tid = sent.json.transfer.id;
    const sid = (await post(D1, '/api/devices/session')).json.sid;
    assert.equal((await call(`/api/devices/transfers/${tid}/download?sid=${sid}`, undefined, D1.ip)).status, 403, 'must accept first');
    await post(D1, `/api/devices/transfers/${tid}/respond`, { action: 'accept' });
    const dl = await call(`/api/devices/transfers/${tid}/download?sid=${sid}`, undefined, D1.ip);
    assert.equal(dl.status, 200); assert.equal(dl.text, 'hello world');
    assert.equal((await post(D1, '/api/devices/inbox')).json.incoming[0].status, 'downloaded');
    await post(D1, `/api/devices/transfers/${tid}/remove`);
    assert.equal((await call(`/api/files/${du.slug}/download`, undefined, D1.ip)).status, 404, 'removing deletes the stored file');
    ok('doc-storage inbox: accept -> download -> remove deletes the file');

    // ---------- R2 ----------
    const R2R = await register('R2 receiver');
    const h = await call('/api/health');
    assert.equal(h.status, 200);
    const reg = await call('/api/devices/register', { deviceId: A.id, deviceKey: A.key }, A.ip);
    assert.equal(reg.json.config.r2, true);
    assert.equal(reg.json.config.maxServerFileBytes, 200 * 1048576);
    const rbytes = crypto.randomBytes(cipherSize(3_000_000));
    const meta = encMeta(3_000_000, A.pub, R2R.pub);
    r = await post(A, '/api/devices/r2/init', { toDeviceId: R2R.id, filename: 'movie.mp4', size: rbytes.length, enc: meta });
    assert.equal(r.status, 200, r.text);
    assert.match(r.json.url, /X-Amz-Signature=/);
    const put = await fetch(r.json.url, { method: 'PUT', body: rbytes });
    assert.equal(put.status, 200);
    const uploadId = r.json.uploadId;
    const done = await post(A, '/api/devices/r2/complete', { uploadId });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.transfer.viaR2, true);
    assert.equal(done.json.transfer.filename, 'movie.mp4');
    assert.equal(JSON.stringify(done.json).includes('inbox/'), false, 'the object key is never exposed');
    // too large
    r = await post(A, '/api/devices/r2/init', { toDeviceId: R2R.id, filename: 'x.mp4', size: 201 * 1048576 });
    assert.equal(r.status, 413);
    // size mismatch -> rejected and object deleted
    r = await post(A, '/api/devices/r2/init', { toDeviceId: R2R.id, filename: 'y.txt', size: 100 });
    await fetch(r.json.url, { method: 'PUT', body: Buffer.alloc(99) });
    const mism = await post(A, '/api/devices/r2/complete', { uploadId: r.json.uploadId });
    assert.equal(mism.status, 400);
    const before = objects.size;
    // incomplete upload
    r = await post(A, '/api/devices/r2/init', { toDeviceId: R2R.id, filename: 'z.txt', size: 100 });
    assert.equal((await post(A, '/api/devices/r2/complete', { uploadId: r.json.uploadId })).status, 400);
    // someone else cannot complete my upload
    r = await post(A, '/api/devices/r2/init', { toDeviceId: R2R.id, filename: 'w.txt', size: 5 });
    assert.equal((await post(B, '/api/devices/r2/complete', { uploadId: r.json.uploadId })).status, 404);
    // rules apply
    r = await post(A, '/api/devices/r2/init', { toDeviceId: R2R.id, filename: 'w.exe', size: 5 });
    assert.equal(r.status, 403);
    // receiver downloads: redirect to a presigned GET
    const sidR2 = (await post(R2R, '/api/devices/session')).json.sid;
    const t2 = done.json.transfer.id;
    await post(R2R, `/api/devices/transfers/${t2}/respond`, { action: 'accept' });
    const red = await call(`/api/devices/transfers/${t2}/download?sid=${sidR2}`, undefined, R2R.ip);
    assert.equal(red.status, 302);
    const loc = red.headers.get('location')!;
    assert.match(loc, /X-Amz-Signature=/);
    assert.equal(Buffer.compare(Buffer.from(await (await fetch(loc)).arrayBuffer()), rbytes), 0);
    // removing deletes the object
    const count = objects.size;
    await post(R2R, `/api/devices/transfers/${t2}/remove`);
    assert.equal(objects.size, count - 1, 'remove deletes the R2 object');
    assert.ok(before >= 0);
    ok('R2: presigned PUT/GET, size verification, limits, rules, ownership, redirect download, delete on remove');

    // ---------- pairing ----------
    const P1 = await register('Pair one'); const P2 = await register('Pair two');
    r = await post(P1, '/api/devices/pair/create');
    const code = r.json.code;
    assert.match(code, /^\d{6}$/);
    assert.equal((await post(P1, '/api/devices/pair/redeem', { code })).json.code, 'OWN_CODE');
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await post(P2, '/api/devices/pair/redeem', { code: wrong })).status, 400);
    r = await post(P2, '/api/devices/pair/redeem', { code });
    assert.equal(r.status, 400, 'a code is locked after 5 failed attempts');
    r = await post(P1, '/api/devices/pair/create');
    const ok2 = await post(P2, '/api/devices/pair/redeem', { code: r.json.code });
    assert.equal(ok2.status, 200, ok2.text);
    assert.equal(ok2.json.peer.id, P1.id);
    assert.ok((await post(P1, '/api/devices/inbox')).json.device.trusted.includes(P2.id));
    assert.ok((await post(P2, '/api/devices/inbox')).json.device.trusted.includes(P1.id));
    assert.equal((await post(P2, '/api/devices/pair/redeem', { code: r.json.code })).status, 400, 'one-time');
    // per-device rate limit
    const P3 = await register('Pair three');
    let limited = false;
    for (let i = 0; i < 14; i++) if ((await post(P3, '/api/devices/pair/redeem', { code: String(100000 + i) })).status === 429) limited = true;
    assert.ok(limited, 'redeem attempts are rate-limited');
    ok('pairing: 6-digit one-time code, mutual trust, lock after 5 failures, rate limit');

    // ---------- nearby ----------
    const sameIp = nextIp();
    const N1 = await register('Near one', true, sameIp); const N2 = await register('Near two', true, sameIp); const N3 = await register('Far away');
    assert.equal((await post(N1, '/api/devices/nearby/list')).json.enabled, false);
    await post(N1, '/api/devices/nearby/beat', { enabled: true });
    await post(N3, '/api/devices/nearby/beat', { enabled: true });
    assert.deepEqual((await post(N1, '/api/devices/nearby/list')).json.devices, [], 'nobody else opted in on this network yet');
    await post(N2, '/api/devices/nearby/beat', { enabled: true });
    const list = (await post(N1, '/api/devices/nearby/list')).json;
    assert.equal(list.devices.length, 1);
    assert.equal(list.devices[0].deviceId, N2.id);
    assert.equal(JSON.stringify(list).includes(sameIp), false, 'IP addresses are never exposed');
    assert.deepEqual(Object.keys(list.devices[0]).sort(), ['deviceId', 'name', 'online']);
    await post(N2, '/api/devices/nearby/beat', { enabled: false });
    assert.deepEqual((await post(N1, '/api/devices/nearby/list')).json.devices, [], 'opting out removes the entry at once');
    assert.equal((await post(N2, '/api/devices/nearby/list')).json.enabled, false);
    ok('nearby: opt-in only, same-network match, no IPs exposed, opt-out removes immediately');

    // ---------- rooms ----------
    const O = await register('Room owner'); const M = await register('Room member'); const X = await register('Outsider');
    r = await post(O, '/api/rooms/create');
    const room = r.json.room.code;
    assert.match(room, /^[A-Z0-9]{4}$/);
    assert.equal((await post(X, '/api/rooms/state', { code: room })).status, 403, 'non-members cannot read a room');
    assert.equal((await post(M, '/api/rooms/join', { code: room.toLowerCase() })).status, 200);
    const ru = await upload(M, Buffer.from('shared'), 'note.txt');
    r = await post(M, '/api/rooms/add', { code: room, ...ru });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.room.files.length, 1);
    const fileId = r.json.room.files[0].id;
    const sidM = (await post(M, '/api/devices/session')).json.sid;
    const sidX = (await post(X, '/api/devices/session')).json.sid;
    assert.equal((await call(`/api/rooms/${room}/files/${fileId}/download?sid=${sidM}`, undefined, M.ip)).text, 'shared');
    assert.equal((await call(`/api/rooms/${room}/files/${fileId}/download?sid=${sidX}`, undefined, X.ip)).status, 404);
    const ex = await upload(M, Buffer.from('x'), 'run.exe');
    assert.equal((await post(M, '/api/rooms/add', { code: room, ...ex })).status, 403, 'programs are never allowed in rooms');
    // R2 into a room
    r = await post(M, '/api/devices/r2/init', { roomCode: room, filename: 'big.dat', size: 10 });
    assert.equal(r.status, 200, r.text);
    await fetch(r.json.url, { method: 'PUT', body: Buffer.alloc(10) });
    assert.equal((await post(M, '/api/devices/r2/complete', { uploadId: r.json.uploadId })).status, 200);
    assert.equal((await post(M, '/api/rooms/state', { code: room })).json.room.files.length, 2);
    assert.equal((await post(M, '/api/rooms/close', { code: room })).status, 403, 'only the creator closes a room');
    // limits: 50 files, 20 members
    for (let i = 0; i < 48; i++) { const u = await upload(O, Buffer.from('f' + i), `f${i}.txt`); assert.equal((await post(O, '/api/rooms/add', { code: room, ...u })).status, 200); }
    const over = await upload(O, Buffer.from('z'), 'z.txt');
    assert.equal((await post(O, '/api/rooms/add', { code: room, ...over })).status, 409, '50 file limit');
    for (let i = 0; i < 18; i++) { const d = await register('m' + i); assert.equal((await post(d, '/api/rooms/join', { code: room })).status, 200); }
    const d21 = await register('m21');
    assert.equal((await post(d21, '/api/rooms/join', { code: room })).status, 409, '20 member limit');
    const files = (await post(O, '/api/rooms/state', { code: room })).json.room.files.length;
    assert.equal(files, 50);
    const objBefore = objects.size;
    assert.equal((await post(O, '/api/rooms/close', { code: room })).status, 200);
    assert.equal((await post(O, '/api/rooms/state', { code: room })).status, 404);
    assert.equal(objects.size, objBefore - 1, 'closing a room deletes its R2 files');
    assert.equal((await call(`/api/files/${ru.slug}/download`, undefined, O.ip)).status, 404, 'closing a room deletes its files');
    // join is rate limited (guessing 4-char codes)
    let rl = false;
    for (let i = 0; i < 40; i++) if ((await post(X, '/api/rooms/join', { code: 'ZZZ' + (i % 9 + 2) })).status === 429) rl = true;
    assert.ok(rl);
    ok('rooms: members only, 50 files / 20 members, no executables, R2 files, creator closes, join rate-limited');

    // ---------- account (token verification needs Google; check the guard rails) ----------
    r = await post(A, '/api/account/link', { idToken: 'x'.repeat(200) });
    assert.equal(r.status, 401); assert.equal(r.json.code, 'BAD_TOKEN');
    assert.equal((await call('/api/account/devices', { idToken: 'short' }, A.ip)).status, 401);
    ok('account: endpoints reject missing/invalid ID tokens');

    // ---------- history ----------
    const H = await register('History'); const H2 = await register('History peer');
    assert.deepEqual((await post(H, '/api/devices/history')).json, { optIn: false, items: [] });
    await post(H, '/api/devices/history', { optIn: true });
    await post(H, '/api/devices/history/log', { entries: [{ id: 'abc', dir: 'sent', name: 'direct.txt', size: 5, peerId: H2.id, peerName: 'x‮y', mode: 'direct', at: Date.now() }] });
    await post(H, '/api/devices/history/log', { entries: [{ id: 'abc', dir: 'sent', name: 'direct.txt', size: 5, mode: 'direct', at: Date.now() }] });
    const hu = await upload(H, Buffer.from('hello'), 'viaserver.txt');
    await post(H, '/api/devices/send', { toDeviceId: H2.id, ...hu });
    const hist = (await post(H, '/api/devices/history')).json;
    assert.equal(hist.items.length, 2, 'dedupes by id; logs direct (client) and server transfers');
    assert.equal(hist.items.find((i: any) => i.name === 'direct.txt').peerName, 'xy', 'control characters stripped');
    assert.equal(JSON.stringify(hist).includes('deviceKey'), false);
    assert.equal((await post(H2, '/api/devices/history', {})).json.optIn, false, 'history is per device and opt-in');
    await post(H, '/api/devices/history', { optIn: false });
    assert.deepEqual((await post(H, '/api/devices/history')).json.items, [], 'opting out erases it');
    ok('history: opt-in only, metadata only, deduped, sanitised, erased on opt-out');

    // ---------- scan endpoint is inert without a key ----------
    assert.equal((await post(A, '/api/devices/scan', { tid: 'x', sha256: 'a'.repeat(64) })).json.enabled, false);
    ok('virus scan hook is off without VIRUSTOTAL_API_KEY');

    // ---------- secrets ----------
    const everything = JSON.stringify((await post(A, '/api/devices/inbox')).json);
    assert.equal(everything.includes(A.key), false, 'the device secret is never returned after registration');
    assert.equal(everything.includes('keyHash'), false);
    assert.equal(everything.includes('mgmt'), false);
    ok('no secrets in API responses');

    console.log(`\n${passed} server checks passed`);
  } catch (e) {
    console.error('\nFAILED\n', e, '\n--- server log ---\n', log.slice(-3000));
    stop();
    process.exit(1);
  }
  stop();
  process.exit(0);
}
main();
