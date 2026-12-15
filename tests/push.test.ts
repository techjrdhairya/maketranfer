// Web Push test: real server + fake HTTPS push service. Run: PUSH_CERT_DIR=<dir with k.pem,c.pem> npx tsx tests/push.test.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const webpush = createRequire(import.meta.url)('web-push');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const certDir = process.env.PUSH_CERT_DIR!;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-push-'));
fs.symlinkSync(path.join(ROOT, 'dist'), path.join(work, 'dist'));
fs.copyFileSync(path.join(ROOT, 'firebase-applet-config.json'), path.join(work, 'firebase-applet-config.json'));

const hits: Array<{ path: string; headers: any; len: number }> = [];
let status = 201;
const fake = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: fs.readFileSync(path.join(certDir, 'c.pem')) }, (req, res) => {
  const parts: Buffer[] = [];
  req.on('data', (d) => parts.push(d));
  req.on('end', () => { hits.push({ path: req.url!, headers: req.headers, len: Buffer.concat(parts).length }); res.writeHead(status).end(); });
});
const vapid = webpush.generateVAPIDKeys();
const PORT = 3177;
const BASE = `http://127.0.0.1:${PORT}`;
let n = 0;
const post = async (p: string, body: any, ip = `9.9.9.${++n}`) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) as any };
};
const reg = async () => { const r = await post('/api/devices/register', { name: 'Dev' + n }); return { deviceId: r.json.device.deviceId, deviceKey: r.json.deviceKey, cfg: r.json.config }; };
const subFor = (p: string) => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return { endpoint: `https://127.0.0.1:${(fake.address() as any).port}/${p}`, keys: { p256dh: e.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } }; };
const wait = async (f: () => boolean) => { for (let i = 0; i < 40 && !f(); i++) await new Promise((r) => setTimeout(r, 100)); };

fake.listen(0, '127.0.0.1', async () => {
  const srv = spawn('node', [path.join(ROOT, 'dist/server.cjs')], { cwd: work, env: { ...process.env, PORT: String(PORT), NODE_ENV: 'production', DISABLE_FIRESTORE: '1', SESSION_SECRET: 't', VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:t@example.com', NODE_TLS_REJECT_UNAUTHORIZED: '0' }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/health'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    const A = await reg(); const B = await reg();
    assert.equal(B.cfg.push, vapid.publicKey); console.log('ok  config exposes public key only');
    const auth = (d: any) => ({ deviceId: d.deviceId, deviceKey: d.deviceKey });
    assert.equal((await post('/api/devices/push/subscribe', { ...auth(B), subscription: { endpoint: 'http://x.test/a', keys: { p256dh: 'a', auth: 'b' } } })).status, 400);
    assert.equal((await post('/api/devices/push/subscribe', { ...auth(B), subscription: { endpoint: 'https://x.test/' + 'a'.repeat(700), keys: { p256dh: 'a', auth: 'b' } } })).status, 400);
    assert.equal((await post('/api/devices/push/subscribe', { deviceId: B.deviceId, deviceKey: 'nope', subscription: subFor('x') })).status, 401);
    console.log('ok  validation + auth');
    const sub = subFor('b1');
    let r = await post('/api/devices/push/subscribe', { ...auth(B), subscription: sub }); assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.json).includes(sub.endpoint)); console.log('ok  subscribe');
    // send A -> B (B offline); the receiver accepts anyone by default? make sure
    const fd = new FormData(); fd.append('file', new Blob(['hello']), 'secret-name.txt');
    const up = await fetch(BASE + '/api/upload', { method: 'POST', body: fd, headers: { 'x-forwarded-for': '8.8.8.8' } }).then((x) => x.json()) as any;
    r = await post('/api/devices/send', { ...auth(A), toDeviceId: B.deviceId, slug: up.slug, managementToken: up.managementToken });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await wait(() => hits.length > 0);
    assert.equal(hits.length, 1); const h = hits[0];
    assert.equal(h.path, '/b1'); assert.equal(h.headers['content-encoding'], 'aes128gcm'); assert.equal(h.headers.ttl, '86400');
    assert.match(h.headers.authorization, /^vapid t=.*, k=/); assert.ok(h.len > 20);
    console.log('ok  offline send -> encrypted VAPID push'); 
    // 410 removes the subscription
    status = 410; hits.length = 0;
    const up2 = await fetch(BASE + '/api/upload', { method: 'POST', body: fd, headers: { 'x-forwarded-for': '8.8.8.9' } }).then((x) => x.json()) as any;
    await post('/api/devices/send', { ...auth(A), toDeviceId: B.deviceId, slug: up2.slug, managementToken: up2.managementToken });
    await wait(() => hits.length > 0); await new Promise((r) => setTimeout(r, 300));
    hits.length = 0; status = 201;
    const up3 = await fetch(BASE + '/api/upload', { method: 'POST', body: fd, headers: { 'x-forwarded-for': '8.8.8.7' } }).then((x) => x.json()) as any;
    await post('/api/devices/send', { ...auth(A), toDeviceId: B.deviceId, slug: up3.slug, managementToken: up3.managementToken });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(hits.length, 0); console.log('ok  410 drops the subscription');
    // unsubscribe
    assert.equal((await post('/api/devices/push/unsubscribe', { ...auth(B) })).status, 200); console.log('ok  unsubscribe');
    console.log('PUSH TESTS PASSED');
  } catch (e) { console.error('FAIL', e); process.exitCode = 1; }
  srv.kill(); fake.close();
});
