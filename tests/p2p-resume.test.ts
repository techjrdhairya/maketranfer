// Run: npx tsx tests/p2p-resume.test.ts
// Bundles src/lib/p2p.ts with esbuild, loads it in headless Chromium (playwright) and runs a sender and a receiver
// in the same page over an in-memory signalling relay. RTCPeerConnection is wrapped so the tests can force-close
// connections (simulated drops). The resume window is shortened through the `resumeWindowMs` option.
import assert from 'node:assert/strict';
import http from 'node:http';
import { build } from 'esbuild';
// @ts-ignore - playwright is preinstalled, not a declared dependency
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const HARNESS = String.raw`
window.__pcs = [];
const OrigPC = window.RTCPeerConnection;
const state = { cfg: null };
class TrackedPC extends OrigPC {
  constructor(c) {
    super(c);
    this.__dcs = [];
    window.__pcs.push(this);
    this.addEventListener('datachannel', (e) => this.__dcs.push(e.channel));
  }
  createDataChannel(...a) { const dc = super.createDataChannel(...a); this.__dcs.push(dc); return dc; }
}
window.RTCPeerConnection = TrackedPC;
function killAll() {
  for (const pc of window.__pcs) {
    if (pc.signalingState === 'closed') continue;
    const dcs = pc.__dcs.slice();
    pc.close();
    for (const dc of dcs) { try { dc.dispatchEvent(new Event('close')); } catch {} }
  }
}
const origSend = RTCDataChannel.prototype.send;
RTCDataChannel.prototype.send = function (d) {
  const cfg = state.cfg;
  if (this.__blocked) return;
  if (cfg && typeof d === 'string') {
    let m = null; try { m = JSON.parse(d); } catch {}
    if (m) {
      if (m.t === 'ackoff') { cfg.acks.push(m.n); if (cfg.writerObj && m.n > cfg.writerObj.written) cfg.violations.push('ackoff ' + m.n + ' > written ' + cfg.writerObj.written); }
      if (m.t === 'resume') cfg.resumeMsgs.push({ i: m.i, off: m.off });
      for (const h of cfg.dropOn) {
        if (!h.fired && cfg.resumed === h.afterResumes && m.t === h.t && (h.i === undefined || m.i === h.i)) {
          h.fired = true; // message is swallowed: lost with the connection; wait until all earlier data reached the receiver
          const dc = this; dc.__blocked = true; (async () => { while (dc.bufferedAmount > 0) await sleep(5); await sleep(150); killAll(); })(); return;
        }
      }
    }
  }
  return origSend.call(this, d);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (data) => hex(await crypto.subtle.digest('SHA-256', data));
function rnd(n) { const u = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(u.subarray(i, Math.min(n, i + 65536))); return u; }

window.runTransfer = async function (c) {
  const cfg = state.cfg = Object.assign({ sizes: [1000], mode: 'mem', windowMs: 8000, drops: [], dropOn: [], offlineAfterDrop: false, slowWriteMs: 0,
    abort: null, requestError: null }, c);
  cfg.acks = []; cfg.violations = []; cfg.resumeMsgs = []; cfg.resumed = 0; cfg.reconnecting = 0; cfg.offline = false;
  cfg.dropOn = cfg.dropOn.map((h) => Object.assign({ afterResumes: 0, fired: false }, h));
  window.__pcs.length = 0;
  const datas = cfg.sizes.map(rnd);
  const files = datas.map((d, i) => new File([d], 'f' + i + '.bin', { type: 'application/octet-stream' }));
  const expected = await Promise.all(datas.map(sha));
  const P = window.P2P, tid = 't' + Math.random();
  let sendL = null, recvL = null;
  const deliver = (l, type, payload) => setTimeout(() => { const f = l(); if (f) f(type, payload === undefined || payload === null ? payload : JSON.parse(JSON.stringify(payload))); }, 0);
  const sendReg = { on: (_t, l) => { sendL = l; }, off: () => { sendL = null; } };
  const recvReg = { on: (_t, l) => { recvL = l; }, off: () => { recvL = null; } };
  const recvSignal = async (type, p) => { deliver(() => sendL, type, p); };
  const recv = { files: [], done: false, err: null, reconnecting: 0, resumed: 0, hashes: [], onFileCalls: 0, diskBytes: [], progress: [] };
  let receiver = null;
  const recvDone = new Promise((res) => { recv.fin = res; });
  const writerObj = cfg.mode === 'disk' ? { written: 0, chunks: [], closed: 0, aborted: 0,
    async write(b) { if (cfg.slowWriteMs) await sleep(cfg.slowWriteMs); this.chunks.push(b.slice(0)); this.written += b.byteLength; },
    async close() { this.closed++; }, async abort() { this.aborted++; } } : null;
  cfg.writerObj = writerObj;
  const senderProgress = [];
  const sendSignal = async (type, p) => {
    if (type === 'request') {
      if (cfg.requestError) throw (cfg.requestErrObj = Object.assign(new Error(cfg.requestError.message), { status: cfg.requestError.status }));
      receiver = P.receiveFilesP2P({ tid, files: p.files, signal: recvSignal, registry: recvReg, writer: writerObj, resumeWindowMs: cfg.windowMs,
        onProgress: (pc) => recv.progress.push(pc),
        onFile: (f) => { recv.onFileCalls++; recv.files.push(f); },
        onDone: () => { recv.done = true; recv.fin(); },
        onError: (e) => { recv.err = e.code; recv.fin(); },
        onReconnecting: () => { recv.reconnecting++; }, onResumed: () => { recv.resumed++; } });
      deliver(() => sendL, 'accept');
      return;
    }
    if (cfg.offline) throw Object.assign(new Error('receiver offline'), { status: 409 });
    deliver(() => recvL, type, p);
  };
  let nextDrop = 0;
  const t0 = performance.now();
  let sendErr = null, sendErrObj = null;
  const p = P.sendFilesP2P({ files, fromName: 'x', signal: sendSignal, registry: sendReg, tid, resumeWindowMs: cfg.windowMs,
    onStatus: () => {},
    onProgress: (i, pct) => {
      const last = senderProgress[senderProgress.length - 1];
      senderProgress.push(pct);
      if (nextDrop < cfg.drops.length && cfg.resumed === nextDrop && pct >= cfg.drops[nextDrop]) { nextDrop++; killAll(); if (cfg.offlineAfterDrop) cfg.offline = true; }
    },
    isAborted: () => cfg.abortNow === true,
    onReconnecting: (info) => { cfg.reconnecting++; if (cfg.abort && cfg.reconnecting === 1) setTimeout(() => { if (cfg.abort === 'flag') cfg.abortNow = true; else if (cfg.abort === 'receiver') receiver.cancel(); }, 300); },
    onResumed: () => { cfg.resumed++; } });
  try { await p; } catch (e) { sendErr = e.code || 'RAW'; sendErrObj = e; }
  const elapsed = performance.now() - t0;
  if (!sendErr) await Promise.race([recvDone, sleep(3000)]);
  else if (receiver) await Promise.race([recvDone, sleep(cfg.windowMs + 1500)]);
  // verify
  const got = [];
  for (const f of recv.files) { got.push(f.blob ? await sha(await f.blob.arrayBuffer()) : null); }
  let diskHash = null, diskLen = 0;
  if (writerObj) { const all = new Uint8Array(writerObj.written); let o = 0; for (const b of writerObj.chunks) { all.set(new Uint8Array(b), o); o += b.byteLength; } diskHash = await sha(all); diskLen = all.length; }
  const mono = senderProgress.every((v, i) => i === 0 || v >= senderProgress[i - 1]) && recv.progress.every((v, i) => i === 0 || v >= recv.progress[i - 1]);
  return { expected, got, diskHash, diskLen, sendErr, sendErrSame: !!cfg.requestErrObj && sendErrObj === cfg.requestErrObj, sendErrMsg: sendErrObj && sendErrObj.message, elapsed,
    recvDone: recv.done, recvErr: recv.err, onFileCalls: recv.onFileCalls, names: recv.files.map((f) => f.name), savedToDisk: recv.files.map((f) => !!f.savedToDisk),
    sendReconnecting: cfg.reconnecting, sendResumed: cfg.resumed, recvReconnecting: recv.reconnecting, recvResumed: recv.resumed,
    resumeMsgs: cfg.resumeMsgs.filter((m, i, a) => i === 0 || m.i !== a[i - 1].i || m.off !== a[i - 1].off), acks: cfg.acks, violations: cfg.violations, mono, pcs: window.__pcs.length, closed: writerObj && writerObj.closed, aborted: writerObj && writerObj.aborted };
};
`;

const MiB = 1024 * 1024;

async function main() {
  const bundle = await build({ entryPoints: ['src/lib/p2p.ts'], bundle: true, write: false, format: 'iife', globalName: 'P2P', platform: 'browser', logLevel: 'silent' });
  const server = http.createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><title>t</title>'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  const page = await browser.newPage();
  page.on('pageerror', (e: any) => console.log('pageerror', e.message));
  await page.goto(`http://localhost:${port}/`);
  await page.addScriptTag({ content: bundle.outputFiles[0].text + '\nwindow.P2P = P2P;' });
  await page.addScriptTag({ content: HARNESS });
  const run = (cfg: any): Promise<any> => page.evaluate((c: any) => (window as any).runTransfer(c), cfg);
  let failed = 0;
  const t = async (name: string, fn: () => Promise<void>) => {
    const s = Date.now();
    try { await fn(); console.log(`PASS ${name} (${Date.now() - s} ms)`); } catch (e: any) { failed++; console.log(`FAIL ${name}\n  ${e.stack || e}`); }
  };
  const okMem = (r: any, n: number) => {
    assert.equal(r.sendErr, null); assert.equal(r.recvErr, null); assert.ok(r.recvDone);
    assert.equal(r.onFileCalls, n, 'onFile exactly once per file');
    assert.deepEqual(r.got, r.expected, 'bytes identical');
    assert.ok(r.mono, 'progress monotonic'); assert.deepEqual(r.violations, []);
  };

  await t('(a) multi-file transfer, no drop', async () => {
    const r = await run({ sizes: [3 * MiB + 17, 0, 1, 2 * MiB] });
    okMem(r, 4); assert.equal(r.sendReconnecting, 0); assert.deepEqual(r.resumeMsgs, [{ i: 0, off: 0 }]);
  });
  for (let k = 0; k < 3; k++) await t('(b) drop mid large file, in-memory', async () => {
    const r = await run({ sizes: [24 * MiB], drops: [40] });
    okMem(r, 1); assert.equal(r.sendResumed, 1); assert.equal(r.recvResumed, 1); assert.ok(r.sendReconnecting >= 1 && r.recvReconnecting === 1);
    assert.equal(r.resumeMsgs.length, 2); assert.ok(r.resumeMsgs[1].off > 0 && r.resumeMsgs[1].off < 24 * MiB, 'resumed from the middle: ' + JSON.stringify(r.resumeMsgs));
  });
  await t('(c) drop mid file, stream-to-disk with slow writes', async () => {
    const r = await run({ sizes: [24 * MiB], mode: 'disk', slowWriteMs: 8, drops: [40] });
    assert.equal(r.sendErr, null); assert.equal(r.recvErr, null); assert.ok(r.recvDone);
    assert.equal(r.diskLen, 24 * MiB); assert.equal(r.diskHash, r.expected[0]);
    assert.equal(r.onFileCalls, 1); assert.deepEqual(r.savedToDisk, [true]); assert.equal(r.closed, 1); assert.equal(r.aborted, 0);
    assert.deepEqual(r.violations, []); assert.ok(r.acks.length > 0, 'ackoff messages were sent'); assert.ok(r.mono);
    assert.equal(r.sendResumed, 1); assert.ok(r.resumeMsgs[1].off > 0);
  });
  await t('(d) two drops in a row', async () => {
    const r = await run({ sizes: [24 * MiB], drops: [25, 70] });
    okMem(r, 1); assert.equal(r.sendResumed, 2); assert.equal(r.resumeMsgs.length, 3);
    assert.ok(r.resumeMsgs[2].off > r.resumeMsgs[1].off);
  });
  await t('(e1) drop between two files', async () => {
    const r = await run({ sizes: [3 * MiB, 3 * MiB], dropOn: [{ t: 'file', i: 1 }] });
    okMem(r, 2); assert.ok(r.sendResumed >= 1); // in-flight data may be lost too, so the exact resume point (end of file 0 or slightly before) varies
  });
  await t('(e2) drop after last byte, before done', async () => {
    const r = await run({ sizes: [2 * MiB, 5 * MiB + 3], dropOn: [{ t: 'done' }] });
    okMem(r, 2); assert.ok(r.sendResumed >= 1);
  });
  await t('(e3) drop after last byte before end (disk mode)', async () => {
    const r = await run({ sizes: [4 * MiB], mode: 'disk', slowWriteMs: 2, dropOn: [{ t: 'end', i: 0 }] });
    assert.equal(r.sendErr, null); assert.ok(r.recvDone); assert.equal(r.onFileCalls, 1); assert.equal(r.diskHash, r.expected[0]); assert.equal(r.closed, 1);
    assert.ok(r.sendResumed >= 1);
  });
  await t('(f) receiver offline for the whole window -> CONNECT', async () => {
    const r = await run({ sizes: [12 * MiB], drops: [30], offlineAfterDrop: true, windowMs: 4000 });
    assert.equal(r.sendErr, 'CONNECT'); assert.ok(r.elapsed >= 3900 && r.elapsed < 8000, 'elapsed ' + r.elapsed);
    assert.equal(r.recvErr, 'TIMEOUT'); assert.ok(r.sendReconnecting >= 2, 'several attempts: ' + r.sendReconnecting);
  });
  await t('(g1) cancel during reconnect via isAborted', async () => {
    const r = await run({ sizes: [12 * MiB], drops: [30], offlineAfterDrop: true, windowMs: 6000, abort: 'flag' });
    assert.equal(r.sendErr, 'ABORTED'); assert.ok(r.elapsed < 8000, 'elapsed ' + r.elapsed);
  });
  await t('(g2) receiver cancels during reconnect', async () => {
    const r = await run({ sizes: [12 * MiB], drops: [30], offlineAfterDrop: true, windowMs: 6000, abort: 'receiver' });
    assert.equal(r.sendErr, 'ABORTED'); assert.equal(r.recvErr, 'ABORTED'); assert.ok(r.elapsed < 8000, 'elapsed ' + r.elapsed);
  });
  await t('(h) 403 from signal(request) propagates unchanged', async () => {
    const r = await run({ sizes: [1000], requestError: { status: 403, message: 'This device is not accepting transfers from you.' } });
    assert.equal(r.sendErr, 'RAW'); assert.ok(r.sendErrSame, 'same error object'); assert.equal(r.sendErrMsg, 'This device is not accepting transfers from you.');
  });

  await browser.close(); server.close();
  if (failed) { console.log(`${failed} test(s) failed`); process.exit(1); }
  console.log('All p2p-resume tests passed');
}
main().catch((e) => { console.error(e); process.exit(1); });
