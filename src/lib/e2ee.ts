// End-to-end encryption for files that go through the server inbox / R2.
//
//  - Each device has an ECDH P-256 key pair. The private key is generated NON-EXTRACTABLE and lives in IndexedDB; only the
//    public key (65 bytes, base64url) is sent to the server.
//  - Per transfer: AES-256-GCM key = HKDF-SHA256(ECDH(senderPriv, receiverPub), salt = 16 random bytes,
//    info = "mt-e2ee-v1|senderPub|receiverPub"). The receiver derives the same key from its private key + the sender's public key.
//  - The file is cut into 1 MiB chunks; each chunk is encrypted separately (IV = 4 random bytes + 8-byte chunk counter).
//    The file name, plaintext size, chunk index and a "last chunk" flag are authenticated (GCM additional data), so a server
//    cannot rename, reorder or truncate a file without decryption failing.
//  - The server stores salt + IV prefix + both public keys as metadata. It never sees plaintext or private keys.
//
// Stored size = plaintext + 16 bytes per chunk (an empty file is one empty chunk). server/devices.ts checks the same formula.

export const ENC_CHUNK = 1024 * 1024;
const TAG = 16;
const enc8 = new TextEncoder();

export interface EncInfo {
  v: 1;
  salt: string;
  iv: string;
  chunk: number;
  size: number;
  spub: string;
  rpub: string;
}

export interface LocalKeys {
  priv: CryptoKey;
  pub: string; // base64url, uncompressed P-256 point
}

export class DecryptError extends Error {}

export const cipherSize = (plain: number) => plain + TAG * Math.max(1, Math.ceil(plain / ENC_CHUNK));

// ---------- base64url ----------
export function toB64u(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

export const e2eeSupported = () =>
  typeof crypto !== 'undefined' && !!crypto.subtle && typeof indexedDB !== 'undefined' && typeof TextEncoder !== 'undefined';

// ---------- key storage ----------
const DB_NAME = 'maketransfer_keys_v1';
const STORE = 'keys';
const REC = 'device';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

async function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const r = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(r.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Makes a brand-new key pair. The private key cannot be exported. */
export async function generateLocalKeys(): Promise<LocalKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { priv: pair.privateKey, pub: toB64u(raw) };
}

let cached: Promise<LocalKeys | null> | null = null;

/** This device's key pair (created on first use). Null when the browser cannot keep keys (private mode, old browser). */
export function getKeys(): Promise<LocalKeys | null> {
  if (!cached) {
    cached = (async () => {
      if (!e2eeSupported()) return null;
      try {
        const stored = (await idb('readonly', (s) => s.get(REC))) as LocalKeys | undefined;
        if (stored?.priv && typeof stored.pub === 'string') return stored;
        const keys = await generateLocalKeys();
        await idb('readwrite', (s) => s.put(keys, REC));
        return keys;
      } catch {
        return null;
      }
    })();
  }
  return cached;
}

/** Replace the key pair (used when the device ID is regenerated, so the old key can never be used again). */
export async function rotateKeys(): Promise<LocalKeys | null> {
  cached = null;
  if (!e2eeSupported()) return null;
  try {
    await idb('readwrite', (s) => s.delete(REC));
  } catch {}
  return getKeys();
}

// ---------- key derivation ----------
async function deriveAesKey(priv: CryptoKey, peerPub: string, salt: Uint8Array, spub: string, rpub: string, usage: 'encrypt' | 'decrypt') {
  const peer = await crypto.subtle.importKey('raw', fromB64u(peerPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256);
  const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc8.encode(`mt-e2ee-v1|${spub}|${rpub}`) },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
}

const ivFor = (prefix: Uint8Array, index: number) => {
  const iv = new Uint8Array(12);
  iv.set(prefix, 0);
  new DataView(iv.buffer).setBigUint64(4, BigInt(index));
  return iv;
};

const aadFor = (name: string, size: number, index: number, last: boolean) => enc8.encode(`mt1|${name}|${size}|${index}|${last ? 1 : 0}`);

// ---------- encrypt ----------
/** Encrypts a file into one Blob of concatenated encrypted chunks. Nothing is uploaded here. */
export async function encryptFile(
  file: Blob,
  name: string,
  me: LocalKeys,
  receiverPub: string,
  onProgress?: (fraction: number) => void
): Promise<{ blob: Blob; enc: EncInfo }> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ivPrefix = crypto.getRandomValues(new Uint8Array(4));
  const key = await deriveAesKey(me.priv, receiverPub, salt, me.pub, receiverPub, 'encrypt');
  const size = file.size;
  const n = Math.max(1, Math.ceil(size / ENC_CHUNK));
  let acc = new Blob([]);
  let batch: ArrayBuffer[] = [];
  for (let i = 0; i < n; i++) {
    const plain = await file.slice(i * ENC_CHUNK, Math.min(size, (i + 1) * ENC_CHUNK)).arrayBuffer();
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ivFor(ivPrefix, i), additionalData: aadFor(name, size, i, i === n - 1), tagLength: 128 }, key, plain);
    batch.push(ct);
    if (batch.length >= 16) {
      acc = new Blob([acc, ...batch]); // concatenating blobs is by reference: keeps memory flat for big files
      batch = [];
    }
    onProgress?.((i + 1) / n);
  }
  if (batch.length) acc = new Blob([acc, ...batch]);
  return { blob: acc, enc: { v: 1, salt: toB64u(salt), iv: toB64u(ivPrefix), chunk: ENC_CHUNK, size, spub: me.pub, rpub: receiverPub } };
}

// ---------- decrypt (streaming) ----------
export interface PlainSink {
  write(chunk: Uint8Array): Promise<void>;
}

/** Decrypts a stream of stored bytes chunk by chunk into `sink`. Throws DecryptError when anything was changed. */
export async function decryptStream(
  body: ReadableStream<Uint8Array>,
  info: EncInfo,
  name: string,
  me: LocalKeys,
  sink: PlainSink,
  onProgress?: (plainBytes: number) => void,
  isAborted?: () => boolean
): Promise<void> {
  if (info.v !== 1 || info.chunk !== ENC_CHUNK || info.rpub !== me.pub) throw new DecryptError('This file was encrypted for a different key.');
  const key = await deriveAesKey(me.priv, info.spub, fromB64u(info.salt), info.spub, info.rpub, 'decrypt');
  const prefix = fromB64u(info.iv);
  const n = Math.max(1, Math.ceil(info.size / ENC_CHUNK));
  const reader = body.getReader();
  let buf = new Uint8Array(0);
  let done = false;
  let written = 0;

  const fill = async (need: number) => {
    while (buf.length < need && !done) {
      const r = await reader.read();
      if (r.done) done = true;
      else if (r.value?.length) {
        const merged = new Uint8Array(buf.length + r.value.length);
        merged.set(buf, 0);
        merged.set(r.value, buf.length);
        buf = merged;
      }
    }
  };

  try {
    for (let i = 0; i < n; i++) {
      if (isAborted?.()) throw new DecryptError('Cancelled.');
      const plainLen = i < n - 1 ? ENC_CHUNK : info.size - ENC_CHUNK * (n - 1);
      const need = plainLen + TAG;
      await fill(need);
      if (buf.length < need) throw new DecryptError('The download was cut short.');
      const slice = buf.slice(0, need);
      buf = buf.subarray(need);
      let plain: ArrayBuffer;
      try {
        plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivFor(prefix, i), additionalData: aadFor(name, info.size, i, i === n - 1), tagLength: 128 }, key, slice);
      } catch {
        throw new DecryptError('This file could not be decrypted. It may have been changed or sent to a different key.');
      }
      await sink.write(new Uint8Array(plain));
      written += plain.byteLength;
      onProgress?.(written);
    }
    await fill(1);
    if (buf.length > 0) throw new DecryptError('The file is longer than expected.');
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
}

/** Collects decrypted chunks into a Blob (memory stays flat: blobs are concatenated by reference). */
export function blobSink(type = 'application/octet-stream') {
  let acc = new Blob([]);
  let batch: Uint8Array[] = [];
  return {
    write: async (c: Uint8Array) => {
      batch.push(c);
      if (batch.length >= 16) {
        acc = new Blob([acc, ...(batch as BlobPart[])]);
        batch = [];
      }
    },
    finish: () => {
      if (batch.length) acc = new Blob([acc, ...(batch as BlobPart[])]);
      batch = [];
      return type ? acc.slice(0, acc.size, type) : acc;
    },
  };
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Short comparable code for a pair of devices ("security code"): compare it out loud to detect a swapped key. */
export async function safetyCode(pubA: string, pubB: string): Promise<string> {
  const [a, b] = [pubA, pubB].sort();
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc8.encode(`mt-safety|${a}|${b}`)));
  const digits = Array.from(d.slice(0, 10), (x) => String(x % 10)).join('');
  return `${digits.slice(0, 5)} ${digits.slice(5, 10)}`;
}
