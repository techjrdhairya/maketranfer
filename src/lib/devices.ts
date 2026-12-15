// Client helpers for device IDs, the relay inbox and signalling.
import { apiUrl, API_BASE } from './apiBase';
import type { EncInfo } from './e2ee';
import { getKeys, rotateKeys } from './e2ee';

export interface DeviceIdentity {
  deviceId: string;
  deviceKey: string;
  name: string;
}

export interface ReceiveRules {
  images: boolean;
  documents: boolean;
  archives: boolean;
  executables: boolean;
  other: boolean;
  dailyCapMB: number; // per sender per day, 0 = no cap
}

export const DEFAULT_RULES: ReceiveRules = { images: true, documents: true, archives: true, executables: false, other: true, dailyCapMB: 0 };

export interface ServerConfig {
  r2: boolean;
  maxServerFileBytes: number;
  push: string | null; // VAPID public key when Web Push is set up on the server
}
export const DEFAULT_CONFIG: ServerConfig = { r2: false, maxServerFileBytes: 50 * 1024 * 1024, push: null };

export interface DeviceSettings {
  allowAnyone: boolean;
  trusted: string[];
  blocked: string[];
  peers: Record<string, string>; // names of trusted / blocked devices
  rules: ReceiveRules;
  historyOptIn: boolean;
  linked: boolean;
  nextRenameAt: number; // epoch ms, 0 = can rename now
  pubKey: string | null;
}

export type TransferStatus =
  | 'pending'
  | 'accepted'
  | 'downloaded'
  | 'declined'
  | 'removed'
  | 'cancelled'
  | 'expired';

export interface TransferInfo {
  id: string;
  fromId: string;
  fromName: string;
  toId: string;
  filename: string;
  size: number;
  isFolder?: boolean;
  totalFiles?: number;
  note?: string;
  createdAt: string;
  expiresAt: string;
  status: TransferStatus;
  flagged?: boolean;
  enc?: EncInfo; // present when the file is end-to-end encrypted
  viaR2?: boolean;
  lookalike?: { name: string; blocked: boolean };
  scan?: 'clean' | 'suspicious' | 'malicious' | 'unknown';
}

export interface LookupResult {
  exists: boolean;
  deviceId?: string;
  name?: string;
  online?: boolean;
  pubKey?: string; // receiver's public encryption key (absent: cannot receive encrypted files yet)
}

const STORAGE_KEY = 'maketransfer_device_v1';

export function readIdentity(): DeviceIdentity | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.deviceId && parsed?.deviceKey) return parsed as DeviceIdentity;
  } catch {}
  return null;
}

export function writeIdentity(identity: DeviceIdentity) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(identity));
  } catch {}
}

export function clearIdentity() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

// "k7m4qp" -> "K7M-4QP" (as the user types)
export function formatDeviceId(raw: string): string {
  const clean = (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  return clean.length > 3 ? `${clean.slice(0, 3)}-${clean.slice(3)}` : clean;
}

export function isCompleteDeviceId(raw: string): boolean {
  return formatDeviceId(raw).replace('-', '').length === 6;
}

export function guessDeviceName(): string {
  const ua = navigator.userAgent || '';
  let os = 'Device';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/Windows/i.test(ua)) os = 'Windows PC';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
  else if (/CrOS/i.test(ua)) os = 'Chromebook';
  else if (/Linux/i.test(ua)) os = 'Linux PC';
  let browser = '';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  return browser ? `${os} (${browser})` : os;
}

export class DeviceApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 75000); // a sleeping server needs up to a minute
  const host = API_BASE || window.location.origin;
  try {
    const res = await fetch(apiUrl(path), { ...init, signal: controller.signal });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = null; }

    if (data === null) {
      // Not JSON: usually the static site answered instead of the API (API URL missing from this build)
      throw new DeviceApiError(
        res.ok
          ? `${host} answered with a web page instead of the API. This build probably has no backend URL (VITE_API_BASE_URL).`
          : `The server at ${host} returned an error (HTTP ${res.status}).`,
        res.status,
        'BAD_RESPONSE'
      );
    }
    if (!res.ok) {
      if (res.status === 404 && path.startsWith('/api/devices') && /not found/i.test(String(data?.error || '')) && !data?.code) {
        throw new DeviceApiError(`The backend at ${host} does not have the Devices feature yet. It needs to be redeployed with the latest code.`, 404, 'OLD_BACKEND');
      }
      throw new DeviceApiError(data?.error || `Request failed (${res.status})`, res.status, data?.code);
    }
    return data;
  } catch (err: any) {
    if (err instanceof DeviceApiError) throw err;
    throw new DeviceApiError(
      err?.name === 'AbortError' ? `The server at ${host} took too long to respond.` : `Could not reach ${host}. If it is a free Render server it may be waking up.`,
      0,
      'NETWORK'
    );
  } finally {
    clearTimeout(timer);
  }
}

const post = (path: string, body: any, timeoutMs?: number) =>
  request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs });

const auth = (id: DeviceIdentity) => ({ deviceId: id.deviceId, deviceKey: id.deviceKey });

// Register this browser (or restore it after a server restart). Creates a new identity when none is stored.
export async function registerDevice(): Promise<{ identity: DeviceIdentity; settings: DeviceSettings; config: ServerConfig }> {
  const stored = readIdentity();
  const keys = await getKeys().catch(() => null);
  try {
    const data = await post('/api/devices/register', {
      deviceId: stored?.deviceId,
      deviceKey: stored?.deviceKey,
      name: stored?.name || guessDeviceName(),
      pubKey: keys?.pub,
    });
    const identity: DeviceIdentity = {
      deviceId: data.device.deviceId,
      deviceKey: data.deviceKey || stored!.deviceKey,
      name: data.device.name,
    };
    writeIdentity(identity);
    return { identity, settings: toSettings(data.device), config: toConfig(data.config) };
  } catch (err) {
    // Our stored ID was claimed by someone else: start over with a fresh one
    if (err instanceof DeviceApiError && err.code === 'ID_TAKEN') {
      clearIdentity();
      return registerDevice();
    }
    throw err;
  }
}

export const toSettings = (d: any): DeviceSettings => ({
  allowAnyone: d?.allowAnyone !== false,
  trusted: d?.trusted || [],
  blocked: d?.blocked || [],
  peers: d?.peers || {},
  rules: { ...DEFAULT_RULES, ...(d?.rules || {}) },
  historyOptIn: !!d?.historyOptIn,
  linked: !!d?.linked,
  nextRenameAt: Number(d?.nextRenameAt) || 0,
  pubKey: d?.pubKey || null,
});

export const toConfig = (c: any): ServerConfig => ({
  r2: !!c?.r2,
  maxServerFileBytes: Number(c?.maxServerFileBytes) > 0 ? Number(c.maxServerFileBytes) : DEFAULT_CONFIG.maxServerFileBytes,
  push: typeof c?.push === 'string' && c.push ? c.push : null,
});

export async function createSession(identity: DeviceIdentity): Promise<string> {
  const data = await post('/api/devices/session', auth(identity));
  return data.sid as string;
}

export async function lookupDevice(rawId: string): Promise<LookupResult> {
  return request(`/api/devices/lookup/${encodeURIComponent(formatDeviceId(rawId))}`, { timeoutMs: 75000 });
}

export async function fetchInbox(identity: DeviceIdentity): Promise<{ settings: DeviceSettings; name: string; incoming: TransferInfo[]; outgoing: TransferInfo[] }> {
  const data = await post('/api/devices/inbox', auth(identity));
  return { settings: toSettings(data.device), name: data.device.name, incoming: data.incoming || [], outgoing: data.outgoing || [] };
}

export async function respondToTransfer(identity: DeviceIdentity, tid: string, action: 'accept' | 'decline', trust = false) {
  return post(`/api/devices/transfers/${encodeURIComponent(tid)}/respond`, { ...auth(identity), action, trust });
}

export async function removeTransferApi(identity: DeviceIdentity, tid: string) {
  return post(`/api/devices/transfers/${encodeURIComponent(tid)}/remove`, auth(identity));
}

export async function updateDeviceSettings(
  identity: DeviceIdentity,
  patch: { name?: string; allowAnyone?: boolean; trust?: string; untrust?: string; block?: string; unblock?: string; rules?: Partial<ReceiveRules> }
): Promise<{ name: string; settings: DeviceSettings }> {
  const data = await post('/api/devices/settings', { ...auth(identity), ...patch });
  return { name: data.device.name, settings: toSettings(data.device) };
}

export async function rotateDevice(identity: DeviceIdentity): Promise<{ identity: DeviceIdentity; settings: DeviceSettings }> {
  const keys = await rotateKeys(); // a new ID always comes with a new key pair
  const data = await post('/api/devices/rotate', { ...auth(identity), pubKey: keys?.pub });
  const next: DeviceIdentity = { deviceId: data.device.deviceId, deviceKey: data.deviceKey, name: data.device.name };
  writeIdentity(next);
  return { identity: next, settings: toSettings(data.device) };
}

export async function sendTransferViaServer(
  identity: DeviceIdentity,
  toDeviceId: string,
  slug: string,
  managementToken: string,
  extra: { note?: string; filename?: string; enc?: EncInfo } = {}
) {
  return post('/api/devices/send', { ...auth(identity), toDeviceId: formatDeviceId(toDeviceId), slug, managementToken, ...extra }, 120000);
}

/** Ask before uploading: would the receiver accept these files from me? Throws a DeviceApiError(403/413) with a clear message. */
export async function precheckSend(identity: DeviceIdentity, toDeviceId: string, files: Array<{ name: string; size: number }>, mode: 'server' | 'direct') {
  return post('/api/devices/precheck', { ...auth(identity), toDeviceId: formatDeviceId(toDeviceId), files: files.map((f) => ({ name: f.name, size: f.size })), mode }, 30000);
}

// ---------- Cloudflare R2 (only when the server reports config.r2) ----------
export async function r2Init(identity: DeviceIdentity, body: { toDeviceId?: string; roomCode?: string; filename: string; size: number; enc?: EncInfo }): Promise<{ url: string; uploadId: string }> {
  return post('/api/devices/r2/init', { ...auth(identity), ...body, toDeviceId: body.toDeviceId ? formatDeviceId(body.toDeviceId) : undefined });
}
export async function r2Complete(identity: DeviceIdentity, uploadId: string) {
  return post('/api/devices/r2/complete', { ...auth(identity), uploadId }, 60000);
}
/** PUT a blob to a presigned URL with progress. */
export function putToUrl(url: string, blob: Blob, onProgress?: (pct: number) => void, isAborted?: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100));
      if (isAborted?.()) xhr.abort();
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new DeviceApiError(`Upload failed (HTTP ${xhr.status}).`, xhr.status, 'R2_PUT')));
    xhr.onerror = () => reject(new DeviceApiError('The upload was interrupted. Check your connection and try again.', 0, 'NETWORK'));
    xhr.onabort = () => reject(new DeviceApiError('Cancelled.', 0, 'ABORTED'));
    xhr.send(blob);
  });
}

// ---------- virus check (receiver sends only a hash) ----------
export async function scanHash(identity: DeviceIdentity, tid: string, sha256: string): Promise<{ enabled: boolean; verdict?: string; block?: boolean }> {
  return post('/api/devices/scan', { ...auth(identity), tid, sha256 }, 20000);
}

// ---------- background notifications (Web Push) ----------
export const pushSubscribeApi = (id: DeviceIdentity, subscription: unknown) => post('/api/devices/push/subscribe', { ...auth(id), subscription });
export const pushUnsubscribeApi = (id: DeviceIdentity, endpoint?: string) => post('/api/devices/push/unsubscribe', { ...auth(id), endpoint });

// ---------- pairing ----------
export const createPairCode = (id: DeviceIdentity): Promise<{ code: string; expiresAt: number }> => post('/api/devices/pair/create', auth(id));
export const redeemPairCode = (id: DeviceIdentity, code: string): Promise<{ peer: { id: string; name: string } }> => post('/api/devices/pair/redeem', { ...auth(id), code });

// ---------- nearby ----------
export interface NearbyDevice { deviceId: string; name: string; online: boolean }
export const nearbyBeat = (id: DeviceIdentity, enabled: boolean) => post('/api/devices/nearby/beat', { ...auth(id), enabled }, 20000);
export const nearbyList = (id: DeviceIdentity): Promise<{ enabled: boolean; devices: NearbyDevice[] }> => post('/api/devices/nearby/list', auth(id), 20000);

// ---------- rooms ----------
export interface RoomFile { id: string; fromId: string; fromName: string; filename: string; size: number; createdAt: string; expiresAt: string; flagged: boolean }
export interface RoomState {
  code: string;
  isCreator: boolean;
  createdAt: string;
  expiresAt: string;
  maxMembers: number;
  maxFiles: number;
  members: Array<{ deviceId: string; name: string; online: boolean; isCreator: boolean }>;
  files: RoomFile[];
}
export const roomCreate = (id: DeviceIdentity): Promise<{ room: RoomState }> => post('/api/rooms/create', auth(id));
export const roomJoin = (id: DeviceIdentity, code: string): Promise<{ room: RoomState }> => post('/api/rooms/join', { ...auth(id), code });
export const roomState = (id: DeviceIdentity, code: string): Promise<{ room: RoomState }> => post('/api/rooms/state', { ...auth(id), code });
export const roomsMine = (id: DeviceIdentity): Promise<{ rooms: Array<{ code: string; isCreator: boolean; members: number; files: number; expiresAt: string }> }> => post('/api/rooms/mine', auth(id));
export const roomAdd = (id: DeviceIdentity, code: string, slug: string, managementToken: string): Promise<{ room: RoomState }> => post('/api/rooms/add', { ...auth(id), code, slug, managementToken }, 120000);
export const roomRemoveFile = (id: DeviceIdentity, code: string, fileId: string) => post('/api/rooms/remove-file', { ...auth(id), code, fileId });
export const roomLeave = (id: DeviceIdentity, code: string) => post('/api/rooms/leave', { ...auth(id), code });
export const roomClose = (id: DeviceIdentity, code: string) => post('/api/rooms/close', { ...auth(id), code });
export const roomFileUrl = (code: string, fileId: string, sid: string) => apiUrl(`/api/rooms/${encodeURIComponent(code)}/files/${encodeURIComponent(fileId)}/download?sid=${encodeURIComponent(sid)}`);
export const roomShortLink = (code: string) => `${window.location.origin}/room/${code}`;

// ---------- account ("My devices") ----------
export interface LinkedDevice { deviceId: string; name: string; online: boolean; lastSeen: number | null; createdAt: string }
export const accountLink = (id: DeviceIdentity, idToken: string) => post('/api/account/link', { ...auth(id), idToken });
export const accountUnlink = (id: DeviceIdentity) => post('/api/account/unlink', auth(id));
export const accountDevices = (idToken: string): Promise<{ devices: LinkedDevice[] }> => post('/api/account/devices', { idToken });
export const accountRename = (idToken: string, deviceId: string, name: string) => post('/api/account/rename', { idToken, deviceId, name });
export const accountRevoke = (idToken: string, deviceId: string) => post('/api/account/revoke', { idToken, deviceId });

// ---------- server-side history (opt-in, 30 days, metadata only) ----------
export interface ServerHistoryItem { id: string; dir: 'sent' | 'received'; name: string; size: number; peerId?: string; peerName: string; mode: 'direct' | 'server'; enc?: boolean; at: number }
export const historyGet = (id: DeviceIdentity, optIn?: boolean): Promise<{ optIn: boolean; items: ServerHistoryItem[] }> => post('/api/devices/history', { ...auth(id), optIn });
export const historyLog = (id: DeviceIdentity, entries: Array<Omit<ServerHistoryItem, 'enc'>>) => post('/api/devices/history/log', { ...auth(id), entries }, 20000);
export const historyClear = (id: DeviceIdentity) => post('/api/devices/history/clear', auth(id));

export async function postSignal(sid: string, toDeviceId: string, type: string, tid: string, payload?: any) {
  return post('/api/devices/signal', { sid, toDeviceId, type, tid, payload }, 20000);
}

export function eventsUrl(sid: string): string {
  return apiUrl(`/api/devices/events?sid=${encodeURIComponent(sid)}`);
}

export function transferDownloadUrl(tid: string, sid: string): string {
  return apiUrl(`/api/devices/transfers/${encodeURIComponent(tid)}/download?sid=${encodeURIComponent(sid)}`);
}
