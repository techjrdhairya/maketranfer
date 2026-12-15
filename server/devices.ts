// Device IDs, relay inbox and WebRTC signalling for "send to a device".
//
// - Every browser can register a device and gets a short ID (e.g. K7M-4QP) plus a secret key (only its hash is stored).
// - Direct mode: both devices are online -> signalling messages (WebRTC offer/answer/ICE) are relayed over
//   Server-Sent Events and the file travels device-to-device.
// - Relay mode: the receiver is offline (or direct failed) -> the file is uploaded and an entry appears in the receiver's
//   inbox for 24 hours. Nothing can be downloaded before the receiver accepts. Files can be end-to-end encrypted: the
//   server only stores ciphertext plus public metadata (see src/lib/e2ee.ts and server/enc.ts).
// - Optional Cloudflare R2 storage (presigned URLs) lifts the 50 MB Firestore cap.
// Pairing, nearby, rooms, "My devices" and history live in deviceExtras.ts and use the DeviceCore exported here.
import crypto from 'crypto';
import path from 'path';
import type { Express, Request, Response } from 'express';
import { mirrorDelete, mirrorLoad, mirrorSet } from './mirror.js';
import { blobStore, storage } from './storage.js';
import type { StoredDocument } from './storage.js';
import { cipherSize, ENC_CHUNK } from './enc.js';
import { ReceiveRules, addDaily, checkCategory, checkDailyCap, mergeRules, sweepDaily } from './rules.js';
import { hasBadChars, skeleton, stripBadChars } from './text.js';
import { Verdict, lookupHash, sha256File, virusScanEnabled } from './virustotal.js';
import { HistoryEntry, addHistory, moveHistory } from './history.js';
import { registerExtraRoutes } from './deviceExtras.js';
import { pushPublicKey, sendPush } from './push.js';

const ID_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RENAME_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_TRUSTED = 200;
const MAX_BLOCKED = 500;
const COL_DEVICES = 'mtDevices';
const COL_TRANSFERS = 'mtTransfers';
const B64U = /^[A-Za-z0-9_-]+$/;

export interface EncMeta {
  v: 1;
  salt: string;
  iv: string;
  chunk: number;
  size: number; // plaintext size
  spub: string; // sender public key
  rpub: string; // receiver public key
}

export interface Device {
  id: string;
  keyHash: string;
  name: string;
  createdAt: string;
  allowAnyone: boolean;
  trusted: string[];
  blocked: string[];
  pubKey?: string; // ECDH P-256 public key (base64url, 65 bytes). The private key never leaves the browser.
  peerNames?: Record<string, string>; // names of trusted / blocked devices when they were added (anti-impersonation)
  rules?: ReceiveRules;
  renamedAt?: number;
  ownerUid?: string; // linked Google account
  revoked?: boolean;
  lastSeen?: number;
  historyOptIn?: boolean;
  push?: string[]; // encrypted Web Push subscriptions (see push.ts)
}

export type TransferStatus = 'pending' | 'accepted' | 'downloaded' | 'declined' | 'removed' | 'cancelled';

export interface Transfer {
  id: string;
  fromId: string;
  fromName: string;
  toId: string; // '' for room files
  storage?: 'doc' | 'r2';
  slug?: string; // doc storage
  mgmt?: string; // never stored or sent: the document's own management token is read when needed
  objectKey?: string; // r2 storage
  filename: string;
  size: number; // bytes the receiver ends up with (plaintext size)
  isFolder?: boolean;
  totalFiles?: number;
  note?: string;
  createdAt: string;
  expiresAt: string;
  status: TransferStatus;
  flagged?: boolean;
  roomCode?: string;
  enc?: EncMeta;
  lookalike?: { name: string; blocked: boolean }; // the sender's name matches a trusted / blocked device with a different ID
  scan?: Verdict;
}

export type CheckErr = { status: number; error: string; code?: string };
export type NameResult = { ok: true } | { ok: false; status: number; error: string; code?: string };

export interface DeviceCore {
  devices: Map<string, Device>;
  transfers: Map<string, Transfer>;
  fail(res: Response, status: number, error: string, code?: string): Response;
  rateLimit(key: string, limit: number, windowMs: number): boolean;
  clientIp(req: Request): string;
  ipHash(req: Request): string;
  hmac(data: string): string;
  hashKey(key: string): string;
  newToken(bytes?: number): string;
  normalizeId(raw: any): string | null;
  authDevice(body: any): Device | null;
  sessionDevice(sid: any): Device | null;
  liveDevice(id: string): Device | undefined;
  pushEvent(deviceId: string, event: string, data: any): boolean;
  isOnline(id: string): boolean;
  canSend(from: Device, to: Device): boolean;
  saveDevice(d: Device): void;
  saveTransfer(t: Transfer): void;
  publicTransfer(t: Transfer): Record<string, any>;
  makeTransfer(o: Partial<Transfer> & { fromId: string; fromName: string; filename: string; size: number }): Transfer;
  discardTransferFile(t: Transfer): Promise<void>;
  serveTransferDownload(req: Request, res: Response, t: Transfer): Promise<void>;
  setName(d: Device, raw: unknown): NameResult;
  endDeviceSessions(id: string): void;
  // set by deviceExtras (rooms)
  roomUploadCheck?: (from: Device, code: unknown, filename: string, size: number) => CheckErr | null;
  roomAddFile?: (from: Device, code: unknown, o: { objectKey: string; filename: string; size: number }) => CheckErr | { ok: true };
  onDeviceRotated?: (oldId: string, newId: string) => void;
}

const devices = new Map<string, Device>();
const transfers = new Map<string, Transfer>();
const sessions = new Map<string, { deviceId: string; expiresAt: number }>();
const connections = new Map<string, Set<Response>>();
const buckets = new Map<string, { count: number; resetAt: number }>();
const lastSavedSeen = new Map<string, number>();

// Server secret used to key hashes of IP addresses and pairing codes (memory only, so a random one per start is fine)
const SERVER_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// ---------- helpers ----------
function normalizeId(raw: any): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length !== 6) return null;
  for (const ch of clean) if (!ID_ALPHABET.includes(ch)) return null;
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

function genId(): string {
  for (let attempt = 0; attempt < 50; attempt++) {
    const bytes = crypto.randomBytes(6);
    let raw = '';
    for (let i = 0; i < 6; i++) raw += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
    const id = `${raw.slice(0, 3)}-${raw.slice(3)}`;
    if (!devices.has(id)) return id;
  }
  throw new Error('Could not allocate a device ID');
}

const hashKey = (key: string) => crypto.createHash('sha256').update(String(key)).digest('hex');
const newToken = (bytes = 18) => crypto.randomBytes(bytes).toString('hex');
const hmac = (data: string) => crypto.createHmac('sha256', SERVER_SECRET).update(data).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** A P-256 public key as sent by the browser: 65 raw bytes (0x04 + X + Y), base64url, and a real point on the curve. */
export function validPubKey(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 87 || !B64U.test(s)) return false;
  try {
    const buf = Buffer.from(s, 'base64url');
    if (buf.length !== 65 || buf[0] !== 0x04) return false;
    crypto.ECDH.convertKey(buf, 'prime256v1', undefined, undefined, 'compressed'); // throws when the point is not on the curve
    return true;
  } catch {
    return false;
  }
}

function parseEnc(raw: any, from: Device, to: Device, storedSize: number): EncMeta | CheckErr {
  const bad = (msg: string): CheckErr => ({ status: 400, error: msg, code: 'BAD_ENC' });
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return bad('Bad encryption details.');
  const { salt, iv, chunk, size, spub, rpub } = raw;
  if (typeof salt !== 'string' || !B64U.test(salt) || Buffer.from(salt, 'base64url').length !== 16) return bad('Bad encryption details.');
  if (typeof iv !== 'string' || !B64U.test(iv) || Buffer.from(iv, 'base64url').length !== 4) return bad('Bad encryption details.');
  if (chunk !== ENC_CHUNK) return bad('Bad encryption details.');
  if (!Number.isSafeInteger(size) || size < 0) return bad('Bad encryption details.');
  if (!to.pubKey) return { status: 409, error: 'The other device has no encryption key yet. Send without encryption or try again later.', code: 'NO_RECEIVER_KEY' };
  if (!from.pubKey || spub !== from.pubKey || rpub !== to.pubKey) {
    return { status: 409, error: 'An encryption key changed. Please try again.', code: 'KEY_CHANGED' };
  }
  if (cipherSize(size) !== storedSize) return bad('The encrypted file does not match its details.');
  return { v: 1, salt, iv, chunk: ENC_CHUNK, size, spub, rpub };
}

const nameKey = (s: string) => skeleton(String(s || ''));

/** If `from` uses the same name as a trusted or blocked device of `to` (with a different ID), returns that usual name. */
function lookalikeOf(to: Device, from: Device): { name: string; blocked: boolean } | undefined {
  const key = nameKey(from.name);
  if (!key) return undefined;
  for (const id of [...to.trusted, ...to.blocked]) {
    if (id === from.id) continue;
    for (const cand of [devices.get(id)?.name, to.peerNames?.[id]]) {
      if (cand && nameKey(cand) === key) return { name: cand, blocked: to.blocked.includes(id) };
    }
  }
  return undefined;
}

function clientIp(req: Request): string {
  // Render (and most hosts) append the real client address to X-Forwarded-For, so the left-most entries can be forged.
  // TRUST_PROXY_HOPS = number of proxy entries the platform adds on the right (default 3: client, edge, load balancer).
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const hopsRaw = Number(process.env.TRUST_PROXY_HOPS);
  const hops = Number.isFinite(hopsRaw) && process.env.TRUST_PROXY_HOPS ? Math.max(0, Math.min(10, Math.floor(hopsRaw))) : 3;
  if (fwd.length && hops > 0) return fwd[Math.max(0, fwd.length - hops)].slice(0, 64);
  return (req.socket.remoteAddress || 'unknown').slice(0, 64);
}
const ipHash = (req: Request) => hmac(`ip:${clientIp(req)}`);

function rateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  b.count++;
  return b.count <= limit;
}

const isOnline = (id: string) => (connections.get(id)?.size || 0) > 0;

function pushEvent(deviceId: string, event: string, data: any): boolean {
  const set = connections.get(deviceId);
  if (!set || set.size === 0) return false;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) {
    try {
      res.write(payload);
    } catch {}
  }
  return true;
}

// Receiver has no open tab: send a Web Push (if they turned it on). No file names in the text.
function notifyOffline(to: Device, fromName: string, needsAnswer: boolean) {
  if (!to.push?.length || !pushPublicKey()) return;
  if (!rateLimit(`pushto:${to.id}`, 20, 60 * 60 * 1000)) return;
  const subs = to.push;
  void sendPush(subs, {
    title: `${fromName} sent you a file`,
    body: needsAnswer ? 'Open MakeTransfer to accept or decline.' : 'Ready to download.',
    tag: 'mt-inbox',
    url: '/devices?tab=inbox',
  }).then((keep) => {
    if (keep.length !== subs.length && to.push === subs) { to.push = keep; saveDevice(to); }
  }).catch(() => {});
}

// May `from` send to `to`? (blocked list + "only trusted devices" setting)
function canSend(from: Device, to: Device): boolean {
  if (to.blocked.includes(from.id)) return false;
  if (!to.allowAnyone && !to.trusted.includes(from.id)) return false;
  return true;
}

function authDevice(body: any): Device | null {
  const id = normalizeId(body?.deviceId);
  const key = body?.deviceKey;
  if (!id || typeof key !== 'string' || key.length < 16 || key.length > 200) return null;
  const dev = devices.get(id);
  if (!dev || dev.revoked || !safeEqual(dev.keyHash, hashKey(key))) return null;
  return dev;
}

function sessionDevice(sid: any): Device | null {
  if (typeof sid !== 'string') return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (s.expiresAt < Date.now()) {
    sessions.delete(sid);
    return null;
  }
  const d = devices.get(s.deviceId);
  return d && !d.revoked ? d : null;
}

const liveDevice = (id: string) => {
  const d = devices.get(id);
  return d && !d.revoked ? d : undefined;
};

function endDeviceSessions(id: string) {
  for (const [sid, s] of Array.from(sessions.entries())) if (s.deviceId === id) sessions.delete(sid);
  const set = connections.get(id);
  if (set) {
    for (const r of set) {
      try {
        r.end();
      } catch {}
    }
    connections.delete(id);
  }
}

function setName(d: Device, raw: unknown): NameResult {
  if (typeof raw !== 'string') return { ok: false, status: 400, error: 'Enter a name.', code: 'BAD_NAME' };
  if (hasBadChars(raw)) return { ok: false, status: 400, error: 'Names cannot contain control or invisible characters.', code: 'BAD_NAME' };
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) return { ok: false, status: 400, error: 'Enter a name.', code: 'BAD_NAME' };
  if (name.length > 40) return { ok: false, status: 400, error: 'Names can have up to 40 characters.', code: 'BAD_NAME' };
  if (name === d.name) return { ok: true };
  const wait = (d.renamedAt || 0) + RENAME_COOLDOWN_MS - Date.now();
  if (wait > 0) {
    return { ok: false, status: 429, error: `You can rename this device once an hour. Try again in ${Math.ceil(wait / 60000)} min.`, code: 'NAME_COOLDOWN' };
  }
  d.name = name;
  d.renamedAt = Date.now();
  return { ok: true };
}

// ---------- public shapes ----------
function peerList(d: Device): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of [...d.trusted, ...d.blocked]) {
    const n = devices.get(id)?.name || d.peerNames?.[id];
    if (n) out[id] = n;
  }
  return out;
}

const publicDevice = (d: Device) => ({
  deviceId: d.id,
  name: d.name,
  allowAnyone: d.allowAnyone,
  trusted: d.trusted,
  blocked: d.blocked,
  peers: peerList(d),
  rules: mergeRules(d.rules, null),
  pubKey: d.pubKey || null,
  historyOptIn: !!d.historyOptIn,
  linked: !!d.ownerUid,
  nextRenameAt: d.renamedAt ? d.renamedAt + RENAME_COOLDOWN_MS : 0,
});

const publicTransfer = (t: Transfer) => ({
  id: t.id,
  fromId: t.fromId,
  fromName: t.fromName,
  toId: t.toId,
  filename: t.filename,
  size: t.size,
  isFolder: t.isFolder,
  totalFiles: t.totalFiles,
  note: t.note,
  createdAt: t.createdAt,
  expiresAt: t.expiresAt,
  status: t.status,
  flagged: t.flagged,
  enc: t.enc,
  viaR2: t.storage === 'r2' ? true : undefined,
  lookalike: t.lookalike,
  scan: t.scan,
});

const configInfo = () => ({ r2: blobStore.kind === 'r2', maxServerFileBytes: blobStore.maxFileBytes, push: pushPublicKey() });

// ---------- Firestore mirror (best effort; memory is the source of truth while running) ----------
const saveDevice = (d: Device) => void mirrorSet(COL_DEVICES, d.id, d);
const saveTransfer = (t: Transfer) => {
  const { mgmt: _drop, ...rest } = t; // plaintext tokens are never written to Firestore
  void mirrorSet(COL_TRANSFERS, t.id, rest);
};

async function loadFromCloud() {
  const devs = await mirrorLoad(COL_DEVICES);
  for (const d of devs) if (d?.id && !devices.has(d.id)) devices.set(d.id, d as Device);
  const trs = await mirrorLoad(COL_TRANSFERS);
  for (const t of trs) {
    if (!t?.id || transfers.has(t.id)) continue;
    delete t.mgmt;
    transfers.set(t.id, t as Transfer);
  }
  if (devs.length || trs.length) console.log(`[devices] restored ${devs.length} devices, ${trs.length} transfers`);
}

async function discardTransferFile(t: Transfer) {
  try {
    if (t.storage === 'r2') {
      if (blobStore.kind === 'r2' && t.objectKey) await blobStore.remove(t.objectKey);
    } else if (t.slug) {
      await storage.forceDeleteDocument(t.slug);
    }
  } catch (e) {
    console.warn('[devices] could not delete transfer file', t.slug || t.objectKey, e);
  }
}

const isActive = (t: Transfer) => t.status === 'pending' || t.status === 'accepted' || t.status === 'downloaded';

// ---------- incoming checks shared by the send route, pre-checks, R2 uploads and direct requests ----------
function checkIncoming(from: Device, to: Device, files: Array<{ name: string; size: number }>): CheckErr | null {
  if (!canSend(from, to)) return { status: 403, error: 'This device is not accepting transfers from you.', code: 'NOT_ALLOWED' };
  for (const f of files) {
    const msg = checkCategory(to.rules, f.name);
    if (msg) return { status: 403, error: msg, code: 'RULES' };
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  const cap = checkDailyCap(to.rules, to.id, from.id, total);
  if (cap) return { status: 403, error: cap, code: 'DAILY_CAP' };
  return null;
}

const cleanName = (raw: unknown, fallback = 'file') => {
  const s = typeof raw === 'string' ? stripBadChars(raw).replace(/[\\/]+/g, '_').trim().slice(0, 255) : '';
  return s || fallback;
};
const cleanSize = (raw: unknown) => {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(1e13, Math.floor(n))) : 0;
};

// ---------- routes ----------
export function registerDeviceRoutes(app: Express) {
  void loadFromCloud();

  const fail = (res: Response, status: number, error: string, code?: string) => res.status(status).json({ error, code });
  const failErr = (res: Response, e: CheckErr) => fail(res, e.status, e.error, e.code);
  const ipLimit = (req: Request, name: string, limit: number, windowMs: number) => rateLimit(`${name}:ip:${clientIp(req)}`, limit, windowMs);

  // pending uploads to R2 (init -> browser PUT -> complete) and pending direct requests (for the daily cap)
  interface PendingUpload {
    fromId: string;
    toId?: string;
    roomCode?: string;
    objectKey: string;
    filename: string;
    size: number;
    storedSize: number;
    note?: string;
    enc?: EncMeta;
    sha256?: string;
    at: number;
  }
  const pendingUploads = new Map<string, PendingUpload>();
  const directPending = new Map<string, { fromId: string; toId: string; bytes: number; at: number }>();

  const logHistory = (dev: Device | undefined, e: Omit<HistoryEntry, 'at'>) => {
    if (dev?.historyOptIn) void addHistory(dev.id, { ...e, at: Date.now() });
  };

  // Pending encrypted items cannot be opened with a different key: drop them and tell the senders
  const purgeEncryptedFor = async (dev: Device, keepPub?: string) => {
    for (const t of Array.from(transfers.values())) {
      if (t.toId !== dev.id || !t.enc || !isActive(t) || (keepPub && t.enc.rpub === keepPub)) continue;
      await discardTransferFile(t);
      t.status = 'removed';
      saveTransfer(t);
      pushEvent(t.fromId, 'transfer-update', publicTransfer(t));
    }
  };

  const setPubKey = (dev: Device, pub: string) => {
    if (dev.pubKey === pub) return;
    dev.pubKey = pub;
    saveDevice(dev);
    void purgeEncryptedFor(dev, pub);
  };

  const rememberPeer = (dev: Device, id: string) => {
    const p = devices.get(id);
    if (!p) return;
    const names = { ...(dev.peerNames || {}) };
    if (Object.keys(names).length >= MAX_TRUSTED + MAX_BLOCKED && !names[id]) return;
    names[id] = p.name;
    dev.peerNames = names;
  };

  const makeTransfer: DeviceCore['makeTransfer'] = (o) => {
    const t: Transfer = {
      id: newToken(9),
      toId: '',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + TRANSFER_TTL_MS).toISOString(),
      status: 'pending',
      ...o,
    };
    // A sender the receiver already trusts (paired or "always accept") is accepted on arrival; anyone else waits
    // in the inbox until the receiver accepts or declines.
    const receiver = devices.get(t.toId);
    if (t.status === 'pending' && receiver && receiver.trusted.includes(t.fromId)) t.status = 'accepted';
    transfers.set(t.id, t);
    saveTransfer(t);
    return t;
  };

  const serveTransferDownload = async (req: Request, res: Response, t: Transfer) => {
    if (t.storage === 'r2') {
      if (blobStore.kind !== 'r2' || !blobStore.presignGet || !t.objectKey) {
        res.status(404).send('File is no longer available');
        return;
      }
      const url = blobStore.presignGet(t.objectKey, t.enc ? 'download' : t.filename, 600);
      if (req.query.json === '1') {
        res.json({ url });
        return;
      }
      res.redirect(302, url);
      return;
    }
    const doc = t.slug ? await storage.getBySlugAsync(t.slug) : undefined;
    if (!doc) {
      res.status(404).send('File is no longer available');
      return;
    }
    // Reuse the normal download route: it streams files and builds ZIPs for folders
    req.url = `/api/files/${t.slug}/download`;
    req.headers['x-management-token'] = doc.managementToken;
    (app as any).handle(req, res, () => res.status(500).end());
  };

  const core: DeviceCore = {
    devices,
    transfers,
    fail,
    rateLimit,
    clientIp,
    ipHash,
    hmac,
    hashKey,
    newToken,
    normalizeId,
    authDevice,
    sessionDevice,
    liveDevice,
    pushEvent,
    isOnline,
    canSend,
    saveDevice,
    saveTransfer,
    publicTransfer,
    makeTransfer,
    discardTransferFile,
    serveTransferDownload,
    setName,
    endDeviceSessions,
  };

  // ---------- housekeeping ----------
  async function sweepExpired() {
    const now = Date.now();
    for (const t of Array.from(transfers.values())) {
      if (new Date(t.expiresAt).getTime() > now) continue;
      if (isActive(t)) await discardTransferFile(t);
      transfers.delete(t.id);
      void mirrorDelete(COL_TRANSFERS, t.id);
      pushEvent(t.toId, 'transfer-update', { id: t.id, status: 'expired' });
      pushEvent(t.fromId, 'transfer-update', { id: t.id, status: 'expired' });
    }
    for (const [sid, s] of Array.from(sessions.entries())) if (s.expiresAt < now) sessions.delete(sid);
    for (const [k, b] of Array.from(buckets.entries())) if (b.resetAt < now) buckets.delete(k);
    for (const [k, p] of Array.from(pendingUploads.entries())) {
      if (p.at < now - 2 * 60 * 60 * 1000) {
        pendingUploads.delete(k);
        if (blobStore.kind === 'r2') void blobStore.remove(p.objectKey).catch(() => {});
      }
    }
    for (const [k, p] of Array.from(directPending.entries())) if (p.at < now - 10 * 60 * 1000) directPending.delete(k);
    sweepDaily();
  }
  const sweeper = setInterval(() => void sweepExpired(), 10 * 60 * 1000);
  (sweeper as any).unref?.();

  // ---------- virus-scan hook (off unless VIRUSTOTAL_API_KEY is set; only for senders the receiver does not trust) ----------
  async function scanIncoming(from: Device, to: Device, o: { doc?: StoredDocument; encrypted: boolean; sha256?: unknown }): Promise<{ verdict: Verdict; block: boolean }> {
    const none = { verdict: 'unknown' as Verdict, block: false };
    if (!virusScanEnabled() || to.trusted.includes(from.id)) return none;
    let hash = '';
    // Plain files: hash what the server really stores. Encrypted files: the server only has ciphertext, so it uses the
    // plaintext hash the sender declares (the receiver's browser verifies it after decrypting).
    if (!o.encrypted && o.doc && !o.doc.isFolder) {
      try {
        if (await storage.ensureFileOnDisk(o.doc)) hash = await sha256File(path.join(process.cwd(), 'uploads', o.doc.storedFilename));
      } catch {}
    }
    if (!hash && typeof o.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(o.sha256)) hash = o.sha256.toLowerCase();
    if (!hash) return none;
    const r = await lookupHash(hash);
    return { verdict: r.verdict, block: r.block };
  }

  interface DeliverInput {
    filename: string;
    size: number;
    storage: 'doc' | 'r2';
    slug?: string;
    objectKey?: string;
    isFolder?: boolean;
    totalFiles?: number;
    note?: unknown;
    enc?: EncMeta;
    flagged?: boolean;
    doc?: StoredDocument;
    sha256?: unknown;
  }

  // Creates the inbox entry once all checks passed. On a CheckErr the caller discards the stored bytes.
  async function deliver(from: Device, to: Device, o: DeliverInput): Promise<{ transfer: Transfer } | CheckErr> {
    const again = checkIncoming(from, to, [{ name: o.filename, size: o.size }]);
    if (again) return again;
    const scan = await scanIncoming(from, to, { doc: o.doc, encrypted: !!o.enc, sha256: o.sha256 });
    if (scan.block) return { status: 403, error: 'Blocked: this file was reported as malicious by VirusTotal.', code: 'MALWARE' };

    let slug = o.slug;
    if (o.storage === 'doc' && slug) {
      if (!storage.transferOwnership(slug)) return { status: 500, error: 'Could not hand over the file.' };
    }
    const t = makeTransfer({
      fromId: from.id,
      fromName: from.name,
      toId: to.id,
      storage: o.storage,
      slug,
      objectKey: o.objectKey,
      filename: o.filename,
      size: o.size,
      isFolder: o.isFolder || false,
      totalFiles: o.totalFiles,
      note: typeof o.note === 'string' ? stripBadChars(o.note).slice(0, 200) : undefined,
      enc: o.enc,
      flagged: !!o.flagged || scan.verdict === 'suspicious',
      lookalike: lookalikeOf(to, from),
      scan: scan.verdict === 'unknown' ? undefined : scan.verdict,
    });
    addDaily(to.id, from.id, o.size);
    if (!pushEvent(to.id, 'transfer', publicTransfer(t))) notifyOffline(to, from.name, t.status === 'pending');
    logHistory(from, { id: `s:${t.id}`, dir: 'sent', name: t.filename, size: t.size, peerId: to.id, peerName: to.name, mode: 'server', enc: !!t.enc });
    return { transfer: t };
  }

  // ---------- register / session / events ----------
  // Register (or restore) a device. Without credentials a new ID + key is created.
  app.post('/api/devices/register', (req, res) => {
    if (!ipLimit(req, 'reg', 30, 60 * 60 * 1000)) return fail(res, 429, 'Too many requests. Try again later.');
    const body = req.body || {};
    const name = typeof body.name === 'string' ? stripBadChars(body.name).trim().replace(/\s+/g, ' ').slice(0, 40) : '';
    const id = normalizeId(body.deviceId);
    const key = body.deviceKey;
    const pub = validPubKey(body.pubKey) ? body.pubKey : undefined;

    if (id && typeof key === 'string' && key.length >= 16 && key.length <= 200) {
      const existing = devices.get(id);
      if (existing) {
        if (existing.revoked || !safeEqual(existing.keyHash, hashKey(key))) return fail(res, 409, 'This device ID is already taken.', 'ID_TAKEN');
        if (pub) setPubKey(existing, pub);
        return res.json({ device: publicDevice(existing), config: configInfo() });
      }
      // Server forgot this device (restart): restore it with the same ID and key
      const restored: Device = {
        id,
        keyHash: hashKey(key),
        name: name || `Device ${id}`,
        createdAt: new Date().toISOString(),
        allowAnyone: true,
        trusted: [],
        blocked: [],
        pubKey: pub,
      };
      devices.set(id, restored);
      saveDevice(restored);
      return res.json({ device: publicDevice(restored), config: configInfo() });
    }

    const newId = genId();
    const newKey = newToken(24);
    const dev: Device = {
      id: newId,
      keyHash: hashKey(newKey),
      name: name || `Device ${newId}`,
      createdAt: new Date().toISOString(),
      allowAnyone: true,
      trusted: [],
      blocked: [],
      pubKey: pub,
    };
    devices.set(newId, dev);
    saveDevice(dev);
    return res.json({ device: publicDevice(dev), deviceKey: newKey, config: configInfo() });
  });

  // Public key for end-to-end encryption (the private key never leaves the browser)
  app.post('/api/devices/key', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`key:${dev.id}`, 20, 60 * 60 * 1000)) return fail(res, 429, 'Too many requests.');
    if (!validPubKey(req.body?.pubKey)) return fail(res, 400, 'Bad key.', 'BAD_KEY');
    setPubKey(dev, req.body.pubKey);
    return res.json({ ok: true });
  });

  // Short-lived session used for the live connection and for downloads (the real key never goes in a URL)
  app.post('/api/devices/session', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`sess:${dev.id}`, 120, 60 * 60 * 1000)) return fail(res, 429, 'Too many requests.');
    const sid = newToken(18);
    sessions.set(sid, { deviceId: dev.id, expiresAt: Date.now() + SESSION_TTL_MS });
    return res.json({ sid, expiresIn: SESSION_TTL_MS / 1000 });
  });

  // Live connection (Server-Sent Events): presence + signalling + inbox notifications
  app.get('/api/devices/events', (req, res) => {
    const dev = sessionDevice(req.query.sid);
    if (!dev) return fail(res, 401, 'Session expired', 'BAD_SESSION');

    req.socket.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: hello\ndata: ${JSON.stringify({ deviceId: dev.id })}\n\n`);

    let set = connections.get(dev.id);
    if (!set) {
      set = new Set();
      connections.set(dev.id, set);
    }
    set.add(res);
    dev.lastSeen = Date.now();

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {}
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      const s = connections.get(dev.id);
      if (s) {
        s.delete(res);
        if (s.size === 0) connections.delete(dev.id);
      }
      dev.lastSeen = Date.now();
      // "last seen" is written at most every 10 minutes per device (free-tier friendly)
      if (dev.ownerUid && Date.now() - (lastSavedSeen.get(dev.id) || 0) > 10 * 60 * 1000) {
        lastSavedSeen.set(dev.id, Date.now());
        saveDevice(dev);
      }
    });
  });

  // Look up a device by ID (name, whether it is online, and its public encryption key)
  app.get('/api/devices/lookup/:id', (req, res) => {
    if (!ipLimit(req, 'look', 60, 60 * 1000)) return fail(res, 429, 'Too many lookups. Slow down.');
    const id = normalizeId(req.params.id);
    const dev = id ? liveDevice(id) : undefined;
    if (!id || !dev) return res.json({ exists: false });
    return res.json({ exists: true, deviceId: dev.id, name: dev.name, online: isOnline(dev.id), pubKey: dev.pubKey || undefined });
  });

  // Inbox + recent outgoing transfers
  app.post('/api/devices/inbox', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    const list = Array.from(transfers.values()).filter((t) => !t.roomCode);
    const incoming = list
      .filter((t) => t.toId === dev.id && ['pending', 'accepted', 'downloaded'].includes(t.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(publicTransfer);
    const outgoing = list
      .filter((t) => t.fromId === dev.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 20)
      .map(publicTransfer);
    return res.json({ device: publicDevice(dev), incoming, outgoing, config: configInfo() });
  });

  // Ask before uploading: would this device accept these files from me? (rules, daily cap, blocked, size)
  app.post('/api/devices/precheck', (req, res) => {
    const from = authDevice(req.body);
    if (!from) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`check:${from.id}`, 120, 60 * 60 * 1000) || !ipLimit(req, 'check', 300, 60 * 60 * 1000)) return fail(res, 429, 'Too many requests. Try again later.');
    const toId = normalizeId(req.body?.toDeviceId);
    const to = toId ? liveDevice(toId) : undefined;
    if (!to) return fail(res, 404, 'That device ID does not exist.');
    const raw: any[] = Array.isArray(req.body?.files) ? req.body.files.slice(0, 200) : [];
    const files = raw.map((f) => ({ name: cleanName(f?.name), size: cleanSize(f?.size) }));
    if (files.length === 0) return fail(res, 400, 'No files.');
    if (req.body?.mode === 'server') {
      const big = files.find((f) => f.size > blobStore.maxFileBytes);
      if (big) return fail(res, 413, `"${big.name}" is too large to send through the server (limit ${Math.round(blobStore.maxFileBytes / 1048576)} MB).`, 'TOO_BIG');
    }
    const err = checkIncoming(from, to, files);
    if (err) return failErr(res, err);
    return res.json({ ok: true });
  });

  // Relay: hand an uploaded (draft) document to another device's inbox
  app.post('/api/devices/send', async (req, res) => {
    const from = authDevice(req.body);
    if (!from) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`send:${from.id}`, 40, 60 * 60 * 1000) || !ipLimit(req, 'send', 200, 60 * 60 * 1000)) {
      return fail(res, 429, 'You are sending too fast. Try again in a while.');
    }

    const toId = normalizeId(req.body?.toDeviceId);
    const to = toId ? liveDevice(toId) : undefined;
    if (!to) return fail(res, 404, 'That device ID does not exist.');
    if (to.id === from.id) return fail(res, 400, 'That is your own device ID.');

    const slug = String(req.body?.slug || '').slice(0, 200).trim();
    const token = String(req.body?.managementToken || '').slice(0, 200);
    const doc = await storage.getBySlugAsync(slug);
    if (!doc || !token || doc.managementToken !== token) return fail(res, 400, 'Upload not found or not yours.');
    if (doc.status !== 'draft') return fail(res, 400, 'Only fresh uploads can be sent to a device.');

    const discard = () => storage.forceDeleteDocument(doc.slug).catch(() => {});
    const reject = async (e: CheckErr) => {
      await discard();
      return failErr(res, e);
    };

    if (doc.size > blobStore.maxFileBytes) return reject({ status: 413, error: `That file is too large (limit ${Math.round(blobStore.maxFileBytes / 1048576)} MB).`, code: 'TOO_BIG' });

    let enc: EncMeta | undefined;
    let filename = doc.folderName || doc.originalFilename;
    let plainSize = doc.size;
    if (req.body?.enc) {
      if (doc.isFolder) return reject({ status: 400, error: 'Bad encryption details.', code: 'BAD_ENC' });
      const parsed = parseEnc(req.body.enc, from, to, doc.size);
      if ('status' in parsed) return reject(parsed);
      enc = parsed;
      const declared = req.body?.filename;
      if (typeof declared !== 'string' || !declared.trim() || declared.length > 255 || /[\\/]/.test(declared) || hasBadChars(declared)) return reject({ status: 400, error: 'Bad file name.', code: 'BAD_NAME' });
      filename = declared;
      plainSize = enc.size;
    }

    const r = await deliver(from, to, {
      filename,
      size: plainSize,
      storage: 'doc',
      slug: doc.slug,
      isFolder: doc.isFolder || false,
      totalFiles: doc.items ? doc.items.length : undefined,
      note: req.body?.note,
      enc,
      flagged: doc.scanStatus === 'flagged',
      doc,
      sha256: req.body?.sha256,
    });
    if ('status' in r) return reject(r);
    return res.json({ transfer: publicTransfer(r.transfer) });
  });

  // ---------- Cloudflare R2: presigned upload (init -> browser PUT -> complete). Only when R2 is configured. ----------
  app.post('/api/devices/r2/init', (req, res) => {
    if (blobStore.kind !== 'r2' || !blobStore.presignPut) return fail(res, 400, 'Large file storage is not turned on.', 'NO_R2');
    const from = authDevice(req.body);
    if (!from) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`binit:${from.id}`, 60, 60 * 60 * 1000) || !ipLimit(req, 'binit', 300, 60 * 60 * 1000)) return fail(res, 429, 'You are sending too fast. Try again in a while.');
    if (pendingUploads.size > 5000) return fail(res, 503, 'The server is busy. Try again in a few minutes.');

    const filename = cleanName(req.body?.filename);
    const bodySize = cleanSize(req.body?.size); // bytes that will be uploaded
    let size = bodySize; // bytes the receiver ends up with
    const roomCode = typeof req.body?.roomCode === 'string' ? req.body.roomCode : undefined;
    let to: Device | undefined;
    let enc: EncMeta | undefined;
    const storedSize = bodySize;

    if (roomCode) {
      if (req.body?.enc) return fail(res, 400, 'Room files are not end-to-end encrypted.', 'BAD_ENC');
      const err = core.roomUploadCheck?.(from, roomCode, filename, size);
      if (err) return failErr(res, err);
    } else {
      const toId = normalizeId(req.body?.toDeviceId);
      to = toId ? liveDevice(toId) : undefined;
      if (!to) return fail(res, 404, 'That device ID does not exist.');
      if (to.id === from.id) return fail(res, 400, 'That is your own device ID.');
      if (req.body?.enc) {
        const parsed = parseEnc(req.body.enc, from, to, storedSize);
        if ('status' in parsed) return failErr(res, parsed);
        enc = parsed;
        size = parsed.size;
      }
      const err = checkIncoming(from, to, [{ name: filename, size }]);
      if (err) return failErr(res, err);
    }
    if (size <= 0 && !enc) return fail(res, 400, 'That file is empty.');
    if (storedSize > blobStore.maxFileBytes) return fail(res, 413, `That file is too large (limit ${Math.round(blobStore.maxFileBytes / 1048576)} MB).`, 'TOO_BIG');

    const objectKey = `inbox/${newToken(16)}`;
    const uploadToken = newToken(18);
    pendingUploads.set(uploadToken, {
      fromId: from.id,
      toId: to?.id,
      roomCode,
      objectKey,
      filename,
      size,
      storedSize,
      note: typeof req.body?.note === 'string' ? req.body.note.slice(0, 200) : undefined,
      enc,
      sha256: typeof req.body?.sha256 === 'string' ? req.body.sha256.slice(0, 64) : undefined,
      at: Date.now(),
    });
    return res.json({ url: blobStore.presignPut(objectKey, 3600), uploadId: uploadToken, storedSize, expiresIn: 3600 });
  });

  app.post('/api/devices/r2/complete', async (req, res) => {
    if (blobStore.kind !== 'r2' || !blobStore.head) return fail(res, 400, 'Large file storage is not turned on.', 'NO_R2');
    const from = authDevice(req.body);
    if (!from) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`bdone:${from.id}`, 120, 60 * 60 * 1000)) return fail(res, 429, 'Too many requests.');
    const token = String(req.body?.uploadId || '').slice(0, 100);
    const p = pendingUploads.get(token);
    if (!p || p.fromId !== from.id) return fail(res, 404, 'This upload expired. Please send the file again.', 'NO_UPLOAD');

    let stored: number | null = null;
    try {
      stored = await blobStore.head(p.objectKey);
    } catch {
      return fail(res, 502, 'Could not check the upload. Try again.');
    }
    if (stored === null) return fail(res, 400, 'The upload did not finish. Please send the file again.', 'NOT_UPLOADED');
    pendingUploads.delete(token);
    const drop = () => blobStore.remove(p.objectKey).catch(() => {});
    if (stored !== p.storedSize) {
      await drop();
      return fail(res, 400, 'The uploaded file does not match its size.', 'SIZE_MISMATCH');
    }

    if (p.roomCode) {
      const r = core.roomAddFile?.(from, p.roomCode, { objectKey: p.objectKey, filename: p.filename, size: p.size });
      if (!r || 'status' in r) {
        await drop();
        return failErr(res, r && 'status' in r ? r : { status: 404, error: 'That room does not exist or has closed.', code: 'NO_ROOM' });
      }
      return res.json({ ok: true });
    }

    const to = p.toId ? liveDevice(p.toId) : undefined;
    if (!to) {
      await drop();
      return fail(res, 404, 'That device ID does not exist.');
    }
    const r = await deliver(from, to, { filename: p.filename, size: p.size, storage: 'r2', objectKey: p.objectKey, enc: p.enc, sha256: p.sha256, note: p.note });
    if ('status' in r) {
      await drop();
      return failErr(res, r);
    }
    return res.json({ transfer: publicTransfer(r.transfer) });
  });

  // Receiver-side virus check: after decrypting, the browser sends the SHA-256 of what it got (never the file).
  // Only for senders the receiver does not trust, and only when VIRUSTOTAL_API_KEY is set.
  app.post('/api/devices/scan', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!virusScanEnabled()) return res.json({ enabled: false });
    if (!rateLimit(`scan:${dev.id}`, 30, 60 * 60 * 1000)) return fail(res, 429, 'Too many checks. Try again later.');
    const t = transfers.get(String(req.body?.tid || ''));
    const hash = String(req.body?.sha256 || '');
    if (!t || t.toId !== dev.id || !/^[a-fA-F0-9]{64}$/.test(hash)) return fail(res, 404, 'Transfer not found.');
    if (dev.trusted.includes(t.fromId)) return res.json({ enabled: true, verdict: 'unknown', block: false, skipped: 'trusted' });
    const r = await lookupHash(hash.toLowerCase());
    if (r.verdict === 'suspicious' || r.verdict === 'malicious') {
      t.flagged = true;
      t.scan = r.verdict;
      saveTransfer(t);
    }
    return res.json({ enabled: true, verdict: r.verdict, block: r.block });
  });

  // ---------- receiver actions ----------
  app.post('/api/devices/transfers/:tid/respond', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    const t = transfers.get(req.params.tid);
    if (!t || t.toId !== dev.id) return fail(res, 404, 'Transfer not found.');
    if (t.status !== 'pending') return fail(res, 400, 'This transfer was already answered.');

    const action = req.body?.action;
    if (action === 'accept') {
      t.status = 'accepted';
      if (req.body?.trust && !dev.trusted.includes(t.fromId) && dev.trusted.length < MAX_TRUSTED) {
        dev.trusted.push(t.fromId);
        rememberPeer(dev, t.fromId);
        saveDevice(dev);
      }
    } else if (action === 'decline') {
      t.status = 'declined';
      await discardTransferFile(t);
    } else {
      return fail(res, 400, 'Unknown action.');
    }
    saveTransfer(t);
    pushEvent(t.fromId, 'transfer-update', publicTransfer(t));
    return res.json({ transfer: publicTransfer(t) });
  });

  // Receiver downloads an accepted transfer (session id in the URL, never the device key).
  // For R2 files, add ?json=1 to get { url } instead of a redirect (the browser fetches and decrypts it itself).
  app.get('/api/devices/transfers/:tid/download', async (req, res) => {
    const dev = sessionDevice(req.query.sid);
    if (!dev) return res.status(401).send('Session expired. Reload the page and try again.');
    const t = transfers.get(req.params.tid);
    if (!t || t.toId !== dev.id) return res.status(404).send('Transfer not found');
    if (t.status === 'pending') return res.status(403).send('Accept the transfer first');
    if (t.status !== 'accepted' && t.status !== 'downloaded') return res.status(404).send('Transfer is no longer available');
    if (new Date(t.expiresAt).getTime() < Date.now()) return res.status(410).send('Transfer expired');

    if (t.status === 'accepted') {
      t.status = 'downloaded';
      saveTransfer(t);
      pushEvent(t.fromId, 'transfer-update', publicTransfer(t));
      logHistory(dev, { id: `r:${t.id}`, dir: 'received', name: t.filename, size: t.size, peerId: t.fromId, peerName: t.fromName, mode: 'server', enc: !!t.enc });
    }
    await serveTransferDownload(req, res, t);
  });

  // Remove an inbox item (receiver) or cancel a pending one (sender)
  app.post('/api/devices/transfers/:tid/remove', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    const t = transfers.get(req.params.tid);
    if (!t) return res.json({ success: true });
    const isReceiver = t.toId === dev.id;
    const isSender = t.fromId === dev.id;
    if (!isReceiver && !isSender) return fail(res, 404, 'Transfer not found.');
    if (isSender && !isReceiver && t.status !== 'pending') return fail(res, 400, 'Only pending transfers can be cancelled.');

    if (isActive(t)) await discardTransferFile(t);
    t.status = isReceiver ? 'removed' : 'cancelled';
    saveTransfer(t);
    pushEvent(isReceiver ? t.fromId : t.toId, 'transfer-update', publicTransfer(t));
    return res.json({ success: true });
  });

  // Rename, privacy, receiving rules, trusted / blocked devices
  app.post('/api/devices/settings', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`settings:${dev.id}`, 120, 60 * 60 * 1000)) return fail(res, 429, 'Too many changes. Try again later.');
    const b = req.body || {};
    if (b.name !== undefined) {
      const r = setName(dev, b.name);
      if (r.ok === false) return fail(res, r.status, r.error, r.code);
    }
    if (typeof b.allowAnyone === 'boolean') dev.allowAnyone = b.allowAnyone;
    if (b.rules && typeof b.rules === 'object') dev.rules = mergeRules(dev.rules, b.rules);
    const add = (list: string[], raw: any, max: number) => {
      const id = normalizeId(raw);
      if (id && id !== dev.id && !list.includes(id) && list.length < max) {
        list.push(id);
        rememberPeer(dev, id);
      }
    };
    const drop = (list: string[], raw: any) => {
      const id = normalizeId(raw);
      return id ? list.filter((x) => x !== id) : list;
    };
    if (b.trust) add(dev.trusted, b.trust, MAX_TRUSTED);
    if (b.untrust) dev.trusted = drop(dev.trusted, b.untrust);
    if (b.block) {
      add(dev.blocked, b.block, MAX_BLOCKED);
      dev.trusted = drop(dev.trusted, b.block);
    }
    if (b.unblock) dev.blocked = drop(dev.blocked, b.unblock);
    saveDevice(dev);
    return res.json({ device: publicDevice(dev) });
  });

  // New ID + key (e.g. the old ID leaked). Pending items move to the new ID; the encryption key pair is replaced too.
  app.post('/api/devices/rotate', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`rot:${dev.id}`, 5, 60 * 60 * 1000) || !ipLimit(req, 'rot', 20, 60 * 60 * 1000)) return fail(res, 429, 'Too many requests. Try again later.');
    const newId = genId();
    const newKey = newToken(24);
    // The old key pair is gone for good: encrypted items waiting for it can never be opened, so they are dropped
    await purgeEncryptedFor(dev);
    const moved: Device = { ...dev, id: newId, keyHash: hashKey(newKey), pubKey: validPubKey(req.body?.pubKey) ? req.body.pubKey : undefined };
    devices.delete(dev.id);
    void mirrorDelete(COL_DEVICES, dev.id);
    devices.set(newId, moved);
    saveDevice(moved);
    for (const t of transfers.values()) {
      if (t.toId === dev.id) t.toId = newId;
      if (t.fromId === dev.id) t.fromId = newId;
      saveTransfer(t);
    }
    endDeviceSessions(dev.id);
    core.onDeviceRotated?.(dev.id, newId);
    if (dev.historyOptIn) void moveHistory(dev.id, newId);
    return res.json({ device: publicDevice(moved), deviceKey: newKey, config: configInfo() });
  });

  // WebRTC signalling relay (direct transfers)
  const SIGNAL_TYPES = new Set(['request', 'accept', 'decline', 'cancel', 'offer', 'answer', 'ice']);
  app.post('/api/devices/signal', (req, res) => {
    const from = sessionDevice(req.body?.sid);
    if (!from) return fail(res, 401, 'Session expired', 'BAD_SESSION');
    if (!rateLimit(`sig:${from.id}`, 600, 60 * 1000)) return fail(res, 429, 'Too many signals.');

    const toId = normalizeId(req.body?.toDeviceId);
    const to = toId ? liveDevice(toId) : undefined;
    const type = String(req.body?.type || '');
    const tid = String(req.body?.tid || '').slice(0, 64);
    if (!to || !SIGNAL_TYPES.has(type)) return fail(res, 400, 'Bad signal.');
    let payload: any = req.body?.payload ?? null;
    try {
      if (payload !== null && JSON.stringify(payload).length > 32_000) return fail(res, 413, 'Signal too large.');
    } catch {
      return fail(res, 400, 'Bad signal.');
    }

    if (type === 'request') {
      if (!rateLimit(`req:${from.id}`, 30, 60 * 60 * 1000)) return fail(res, 429, 'You are sending too fast.');
      const raw: any[] = Array.isArray(payload?.files) ? payload.files : [];
      if (raw.length === 0 || raw.length > 500) return fail(res, 400, 'Bad request.');
      if (raw.some((f) => typeof f?.name !== 'string' || !f.name || f.name.length > 255 || hasBadChars(f.name))) return fail(res, 400, 'Bad file name.', 'BAD_NAME');
      const files = raw.map((f) => ({ name: String(f.name), size: cleanSize(f?.size), type: typeof f?.type === 'string' ? stripBadChars(f.type).slice(0, 100) : '' }));
      const err = checkIncoming(from, to, files);
      if (err) return failErr(res, err);
      // The receiver sees the server's verified name, never one the sender typed into the request
      payload = { files, fromName: from.name, lookalike: lookalikeOf(to, from) };
      if (directPending.size < 5000) directPending.set(tid, { fromId: from.id, toId: to.id, bytes: files.reduce((n, f) => n + f.size, 0), at: Date.now() });
    } else if (type === 'accept') {
      const p = directPending.get(tid);
      if (p && p.toId === from.id && p.fromId === to.id) {
        directPending.delete(tid);
        addDaily(p.toId, p.fromId, p.bytes);
      }
    }

    const delivered = pushEvent(to.id, 'signal', { from: { id: from.id, name: from.name }, type, tid, payload });
    if (!delivered) return fail(res, 409, 'That device went offline.', 'OFFLINE');
    return res.json({ ok: true });
  });

  registerExtraRoutes(app, core);
}
