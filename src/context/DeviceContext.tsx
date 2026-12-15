import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  DeviceApiError,
  DeviceIdentity,
  DeviceSettings,
  LookupResult,
  ReceiveRules,
  ServerConfig,
  pushSubscribeApi,
  TransferInfo,
  precheckSend,
  putToUrl,
  r2Complete,
  r2Init,
  scanHash,
  historyLog,
  createSession,
  eventsUrl,
  fetchInbox,
  formatDeviceId,
  lookupDevice,
  postSignal,
  readIdentity,
  registerDevice,
  removeTransferApi,
  respondToTransfer,
  rotateDevice,
  sendTransferViaServer,
  transferDownloadUrl,
  updateDeviceSettings,
  writeIdentity,
} from '../lib/devices';
import {
  FileWriter,
  P2PError,
  P2PFileMeta,
  SignalListener,
  SignalRegistry,
  isP2PSupported,
  receiveFilesP2P,
  sendFilesP2P,
} from '../lib/p2p';
import { removeMyUpload, uploadFile } from '../lib/api';
import { DecryptError, EncInfo, blobSink, cipherSize, decryptStream, encryptFile, getKeys, sha256Hex } from '../lib/e2ee';
import { alertIncoming, refreshPush } from '../lib/alerts';
import { ActivityItem, logActivity } from '../lib/activity';

const SCAN_MAX_BYTES = 64 * 1024 * 1024; // larger files are not hashed in the browser for the virus check

/** Smoothed transfer speed + time left, from bytes sent so far. */
function speedTracker() {
  let lastT = 0;
  let lastBytes = 0;
  let ema = 0;
  return (sent: number, total: number): { speed?: number; eta?: number } => {
    const now = Date.now();
    if (!lastT) { lastT = now; lastBytes = sent; }
    if (now - lastT >= 500) {
      const inst = (sent - lastBytes) / ((now - lastT) / 1000);
      ema = ema ? ema * 0.7 + inst * 0.3 : inst;
      lastT = now;
      lastBytes = sent;
    }
    return ema > 0 ? { speed: ema, eta: Math.max(0, Math.round((total - sent) / ema)) } : {};
  };
}

export type ConnectionState = 'idle' | 'connecting' | 'online' | 'offline';

export interface DirectRequest {
  id: string; // transfer id (tid)
  fromId: string;
  fromName: string;
  files: P2PFileMeta[];
  totalSize: number;
  receivedAt: number;
  lookalike?: { name: string; blocked: boolean }; // sender's name matches a trusted/blocked device with another ID
}

export interface ReceivedFile {
  id: string;
  name: string;
  size: number;
  type: string;
  fromName: string;
  blobUrl?: string;
  savedToDisk?: boolean;
  receivedAt: number;
}

export interface DirectReceive {
  tid: string;
  fromName: string;
  percent: number;
  status: 'receiving' | 'done' | 'error';
  error?: string;
  notice?: string; // e.g. "Connection lost. Reconnecting…"
  kind?: 'direct' | 'download'; // download = decrypting a file from the server inbox
  name?: string;
}

export interface SendJob {
  id: string;
  toId: string;
  toName?: string;
  fileName: string;
  size: number;
  mode: 'direct' | 'server';
  status: 'queued' | 'waiting' | 'connecting' | 'sending' | 'done' | 'error' | 'declined';
  progress: number;
  group: string; // jobs sent together share a group (cancel applies to the group)
  speed?: number; // bytes per second
  eta?: number; // seconds left
  error?: string;
  encrypted?: boolean; // server path: end-to-end encrypted
  notice?: string; // shown under the progress bar (reconnecting, not encrypted, ...)
}

interface DeviceContextValue {
  identity: DeviceIdentity | null;
  settings: DeviceSettings;
  config: ServerConfig;
  connection: ConnectionState;
  connectionError: string | null;
  incoming: TransferInfo[];
  outgoing: TransferInfo[];
  requests: DirectRequest[];
  receives: DirectReceive[];
  received: ReceivedFile[];
  sends: SendJob[];
  pendingCount: number;
  enable: () => void;
  refreshInbox: () => Promise<void>;
  lookup: (id: string) => Promise<LookupResult>;
  sendFiles: (toId: string, files: File[]) => Promise<void>;
  respond: (tid: string, action: 'accept' | 'decline', trust?: boolean) => Promise<void>;
  removeTransfer: (tid: string) => Promise<void>;
  downloadTransfer: (tid: string) => Promise<void>;
  updateSettings: (patch: { name?: string; allowAnyone?: boolean; trust?: string; untrust?: string; block?: string; unblock?: string; rules?: Partial<ReceiveRules> }) => Promise<void>;
  getSid: () => Promise<string>;
  rotateId: () => Promise<void>;
  acceptRequest: (tid: string) => Promise<void>;
  declineRequest: (tid: string) => Promise<void>;
  dismissReceived: (id: string) => void;
  clearFinishedSends: () => void;
  cancelSend: (jobId: string) => void;
}

const DEFAULT_SETTINGS: DeviceSettings = { allowAnyone: true, trusted: [], blocked: [], peers: {}, rules: DEFAULT_RULES, historyOptIn: false, linked: false, nextRenameAt: 0, pubKey: null };
const FALLBACK_MAX_BYTES = 50 * 1024 * 1024; // the server (Firestore) upload cap
const BIG_FILE_BYTES = 150 * 1024 * 1024;

const DeviceContext = createContext<DeviceContextValue | null>(null);

export const useDevices = (): DeviceContextValue => {
  const ctx = useContext(DeviceContext);
  if (!ctx) throw new Error('useDevices must be used inside DeviceProvider');
  return ctx;
};

const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export const DeviceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [enabled, setEnabled] = useState<boolean>(() => !!readIdentity());
  const [identity, setIdentity] = useState<DeviceIdentity | null>(() => readIdentity());
  const [settings, setSettings] = useState<DeviceSettings>(DEFAULT_SETTINGS);
  const [config, setConfig] = useState<ServerConfig>(DEFAULT_CONFIG);
  const configRef = useRef<ServerConfig>(DEFAULT_CONFIG);
  configRef.current = config;
  const settingsRef = useRef<DeviceSettings>(DEFAULT_SETTINGS);
  settingsRef.current = settings;
  const acceptRef = useRef<((tid: string) => Promise<void>) | null>(null);
  const [connection, setConnection] = useState<ConnectionState>('idle');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<TransferInfo[]>([]);
  const [outgoing, setOutgoing] = useState<TransferInfo[]>([]);
  const [requests, setRequests] = useState<DirectRequest[]>([]);
  const [receives, setReceives] = useState<DirectReceive[]>([]);
  const [received, setReceived] = useState<ReceivedFile[]>([]);
  const [sends, setSends] = useState<SendJob[]>([]);
  const incomingRef = useRef<TransferInfo[]>([]);
  incomingRef.current = incoming;
  const sendsRef = useRef<SendJob[]>([]);
  sendsRef.current = sends;
  const cancelledGroups = useRef<Set<string>>(new Set());
  const alertedRef = useRef<Set<string>>(new Set());

  const identityRef = useRef<DeviceIdentity | null>(identity);
  const sidRef = useRef<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const retryRef = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectingRef = useRef(false);
  const listeners = useRef(new Map<string, SignalListener>());
  const requestsRef = useRef<DirectRequest[]>([]);
  requestsRef.current = requests;

  const registry = useRef<SignalRegistry>({
    on: (tid, l) => {
      listeners.current.set(tid, l);
    },
    off: (tid) => {
      listeners.current.delete(tid);
    },
  }).current;

  // Local activity log + (only when the person opted in) server-side history for direct transfers, which the server never sees
  const histQueue = useRef<ActivityItem[]>([]);
  const histTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordActivity = useCallback((item: Omit<ActivityItem, 'id' | 'at'>) => {
    const entry = logActivity(item);
    if (item.mode === 'direct' && settingsRef.current.historyOptIn) {
      histQueue.current.push(entry);
      if (!histTimer.current) {
        histTimer.current = setTimeout(() => {
          histTimer.current = null;
          const id = identityRef.current;
          const batch = histQueue.current.splice(0, 20);
          if (id && batch.length) historyLog(id, batch.map((b) => ({ id: b.id, dir: b.dir, name: b.name, size: b.size, peerId: b.peerId, peerName: b.peerName, mode: b.mode, at: b.at }))).catch(() => {});
        }, 3000);
      }
    }
  }, []);

  // ---------- inbox ----------
  const refreshInbox = useCallback(async () => {
    const id = identityRef.current;
    if (!id) return;
    try {
      const data = await fetchInbox(id);
      setIncoming(data.incoming);
      setOutgoing(data.outgoing);
      setSettings(data.settings);
      if (data.name !== id.name) {
        const next = { ...id, name: data.name };
        identityRef.current = next;
        setIdentity(next);
        writeIdentity(next);
      }
    } catch (err) {
      if (err instanceof DeviceApiError && err.code === 'BAD_DEVICE') {
        // server lost us: reconnect (re-registers with the same ID)
        void connect();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- live connection ----------
  const handleSignal = useCallback((data: any) => {
    const { from, type, tid, payload } = data || {};
    if (!tid || !from) return;
    const listener = listeners.current.get(tid);
    if (listener) {
      listener(type, payload);
      return;
    }
    if (type === 'request') {
      const files: P2PFileMeta[] = Array.isArray(payload?.files) ? payload.files : [];
      if (!isP2PSupported()) {
        const sid = sidRef.current;
        if (sid) postSignal(sid, from.id, 'decline', tid).catch(() => {});
        return;
      }
      if (requestsRef.current.some((r) => r.id === tid)) return;
      const req: DirectRequest = {
        id: tid,
        fromId: from.id,
        fromName: payload?.fromName || from.name || from.id,
        files,
        totalSize: files.reduce((n, f) => n + (f.size || 0), 0),
        receivedAt: Date.now(),
        lookalike: payload?.lookalike || undefined,
      };
      setRequests((prev) => [...prev, req]);
      // Trusted and paired devices are accepted without asking, except when the name looks like someone else's
      // or one huge file needs the "save as" dialog (browsers only allow that after a tap).
      const single = files.length === 1 ? files[0].size : 0;
      if (settingsRef.current.trusted.includes(from.id) && !req.lookalike && !(single > BIG_FILE_BYTES)) {
        window.setTimeout(() => void acceptRef.current?.(tid), 60);
      }
    } else if (type === 'cancel') {
      setRequests((prev) => prev.filter((r) => r.id !== tid));
    }
  }, []);

  const scheduleRetry = useCallback(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    const delay = Math.min(30000, 3000 * Math.pow(2, retryRef.current));
    retryRef.current += 1;
    retryTimer.current = setTimeout(() => {
      void connect();
    }, delay);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openEvents = useCallback(
    (sid: string) => {
      esRef.current?.close();
      const es = new EventSource(eventsUrl(sid));
      esRef.current = es;
      es.addEventListener('hello', () => {
        retryRef.current = 0;
        setConnection('online');
      });
      es.addEventListener('transfer', () => void refreshInbox());
      es.addEventListener('transfer-update', () => void refreshInbox());
      es.addEventListener('settings-update', () => void refreshInbox());
      // nearby / rooms: the panels listen for this browser event (no polling)
      for (const name of ['nearby-update', 'room-update', 'room-closed']) {
        es.addEventListener(name, (e: MessageEvent) => {
          let data: any = null;
          try { data = JSON.parse(e.data); } catch {}
          window.dispatchEvent(new CustomEvent('mt:event', { detail: { name, data } }));
        });
      }
      es.addEventListener('signal', (e: MessageEvent) => {
        try {
          handleSignal(JSON.parse(e.data));
        } catch {}
      });
      es.onerror = () => {
        // Session may be gone (server restart): close and reconnect with a fresh one
        es.close();
        if (esRef.current === es) esRef.current = null;
        setConnection('offline');
        scheduleRetry();
      };
    },
    [handleSignal, refreshInbox, scheduleRetry]
  );

  const connect = useCallback(async () => {
    if (connectingRef.current) return;
    connectingRef.current = true;
    setConnection('connecting');
    try {
      const { identity: id, settings: s, config: cfg } = await registerDevice();
      setConfig(cfg);
      setConnectionError(null);
      identityRef.current = id;
      setIdentity(id);
      setSettings(s);
      const sid = await createSession(id);
      sidRef.current = sid;
      openEvents(sid);
      if (cfg.push) void refreshPush(cfg.push, (sub) => pushSubscribeApi(id, sub));
      await refreshInbox();
    } catch (err) {
      console.warn('Device connection failed:', err);
      setConnectionError((err as any)?.message || 'Could not connect.');
      setConnection('offline');
      scheduleRetry();
    } finally {
      connectingRef.current = false;
    }
  }, [openEvents, refreshInbox, scheduleRetry]);

  useEffect(() => {
    if (!enabled) return;
    void connect();
    return () => {
      esRef.current?.close();
      esRef.current = null;
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, [enabled, connect]);

  // Reconnect when the tab comes back; refresh the inbox once in a while
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      if (!esRef.current) void connect();
      else void refreshInbox();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden' && esRef.current) void refreshInbox();
    }, 60000);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      clearInterval(timer);
    };
  }, [enabled, connect, refreshInbox]);

  const enable = useCallback(() => setEnabled(true), []);

  // ---------- lookup / send ----------
  const lookup = useCallback((id: string) => lookupDevice(id), []);

  const sendFiles = useCallback(
    async (toRaw: string, files: File[]) => {
      const me = identityRef.current;
      if (!me) throw new Error('This device is not connected yet. Please wait a moment and try again.');
      if (files.length === 0) return;
      const toId = formatDeviceId(toRaw);
      if (toId === me.deviceId) throw new Error('That is your own device ID.');
      const info = await lookupDevice(toId);
      if (!info.exists) throw new Error('No device found with that ID.');

      const direct = !!info.online && isP2PSupported() && !!sidRef.current;
      const group = rid();
      const jobs: SendJob[] = files.map((f) => ({
        id: rid(),
        group,
        toId,
        toName: info.name,
        fileName: f.name,
        size: f.size,
        mode: direct ? 'direct' : 'server',
        status: 'queued',
        progress: 0,
      }));
      setSends((prev) => [...jobs, ...prev]);
      const update = (jobId: string, patch: Partial<SendJob>) =>
        setSends((prev) => prev.map((j) => (j.id === jobId ? { ...j, ...patch } : j)));
      const updateAll = (patch: Partial<SendJob>) => jobs.forEach((j) => update(j.id, patch));

      // 1) Both online: send directly device-to-device
      let startIndex = 0; // files before this were already delivered directly
      if (direct) {
        let reachedSending = false;
        let lastIdx = 0;
        const track = speedTracker();
        const tid = rid();
        try {
          await sendFilesP2P({
            files,
            fromName: me.name,
            tid,
            registry,
            signal: async (type, payload) => {
              await postSignal(sidRef.current!, toId, type, tid, payload);
            },
            onStatus: (s) => {
              if (s === 'sending') reachedSending = true;
              updateAll({ status: s });
            },
            onProgress: (idx, pct) => {
              lastIdx = idx;
              const total = files.reduce((n, f) => n + f.size, 0);
              const sent = files.reduce((n, f, i) => n + (i < idx ? f.size : i === idx ? (f.size * pct) / 100 : 0), 0);
              const stats = track(sent, total);
              jobs.forEach((j, i) => update(j.id, { progress: i < idx ? 100 : i === idx ? pct : 0, ...stats }));
            },
            isAborted: () => cancelledGroups.current.has(group),
            onReconnecting: ({ secondsLeft }) => updateAll({ notice: `Connection lost. Reconnecting… (${secondsLeft}s)` }),
            onResumed: () => updateAll({ notice: undefined }),
          });
          updateAll({ status: 'done', progress: 100, speed: undefined, eta: undefined, notice: undefined });
          files.forEach((f) => recordActivity({ dir: 'sent', name: f.name, size: f.size, peerName: info.name || toId, peerId: toId, mode: 'direct' }));
          return;
        } catch (err: any) {
          if (err instanceof P2PError && err.code === 'DECLINED') {
            updateAll({ status: 'declined', error: `${info.name || toId} declined the transfer.` });
            return;
          }
          if (err instanceof P2PError && err.code === 'ABORTED') {
            updateAll({ status: 'error', error: 'Cancelled.', speed: undefined, eta: undefined });
            return;
          }
          if (err instanceof DeviceApiError && (err.status === 403 || err.status === 429)) {
            updateAll({ status: 'error', error: err.message, notice: undefined });
            return;
          }
          if (reachedSending) {
            // The connection dropped part-way: finish the remaining files through the server inbox when they fit
            const rest = files.slice(lastIdx);
            if (rest.length > 0 && rest.every((f) => f.size <= configRef.current.maxServerFileBytes - 1024 * 64)) {
              jobs.forEach((j, i) => {
                if (i < lastIdx) {
                  update(j.id, { status: 'done', progress: 100, speed: undefined, eta: undefined });
                  recordActivity({ dir: 'sent', name: files[i].name, size: files[i].size, peerName: info.name || toId, peerId: toId, mode: 'direct' });
                } else {
                  update(j.id, { mode: 'server', status: 'queued', progress: 0, error: undefined, speed: undefined, eta: undefined, notice: undefined });
                }
              });
              startIndex = lastIdx;
            } else {
              updateAll({ status: 'error', error: err?.message || 'The direct transfer was interrupted.', speed: undefined, eta: undefined, notice: undefined });
              return;
            }
          } else {
            // Direct connection could not be set up: fall back to the server inbox
            updateAll({ mode: 'server', status: 'queued', progress: 0, error: undefined, notice: undefined });
          }
        }
      }

      // 2) Receiver offline (or direct failed): upload and deliver to their inbox
      const cfg = configRef.current;
      const keys = info.pubKey ? await getKeys().catch(() => null) : null;
      const useEnc = !!(keys && info.pubKey);
      const plainNotice = !info.pubKey
        ? 'Not end-to-end encrypted: the other device has not set up encryption yet.'
        : !keys
          ? 'Not end-to-end encrypted: this browser cannot keep encryption keys.'
          : undefined;
      const remaining = files.slice(startIndex);
      const tooBig = remaining.find((f) => (useEnc ? cipherSize(f.size) : f.size) > cfg.maxServerFileBytes);
      let refusal: string | null = null;
      if (tooBig) {
        refusal = `“${tooBig.name}” is too large for the server inbox (limit ${Math.round(cfg.maxServerFileBytes / 1048576)} MB) and ${info.name || toId} is offline. Try again when they are online: direct transfers have no limit.`;
      } else {
        try {
          // Ask first, so nothing is uploaded that the receiver's rules would refuse
          await precheckSend(me, toId, remaining, 'server');
        } catch (err: any) {
          refusal = err?.message || 'This device cannot receive these files.';
        }
      }
      if (refusal) {
        jobs.forEach((j, i) => { if (i >= startIndex) update(j.id, { status: 'error', error: refusal!, notice: undefined }); });
        return;
      }

      for (let i = startIndex; i < files.length; i++) {
        const job = jobs[i];
        if (cancelledGroups.current.has(group)) {
          update(job.id, { status: 'error', error: 'Cancelled.' });
          continue;
        }
        try {
          update(job.id, { status: 'sending', mode: 'server', progress: 0, encrypted: useEnc, notice: plainNotice });
          const trackUpload = speedTracker();
          let blob: Blob = files[i];
          let enc: EncInfo | undefined;
          if (useEnc) {
            const r = await encryptFile(files[i], files[i].name, keys!, info.pubKey!, (fr) => update(job.id, { progress: Math.round(fr * 30) }));
            blob = r.blob;
            enc = r.enc;
          }
          const base = useEnc ? 30 : 0;
          const onPct = (pct: number) =>
            update(job.id, { progress: base + Math.round((pct * (90 - base)) / 100), ...trackUpload((blob.size * pct) / 100, blob.size) });
          const viaServer = async () => {
            const toUpload = enc ? new File([blob], 'encrypted.bin', { type: 'application/octet-stream' }) : files[i];
            const up = await uploadFile(toUpload, undefined, onPct);
            await sendTransferViaServer(me, toId, up.document.slug, up.managementToken, { filename: enc ? files[i].name : undefined, enc });
            removeMyUpload(up.document.slug); // now owned by the receiver
          };
          if (cfg.r2) {
            try {
              const init = await r2Init(me, { toDeviceId: toId, filename: files[i].name, size: blob.size, enc });
              await putToUrl(init.url, blob, onPct, () => cancelledGroups.current.has(group));
              await r2Complete(me, init.uploadId);
            } catch (err: any) {
              // Big-file storage can be misconfigured (CORS, keys) or down. Rules and limit refusals still stop here;
              // technical failures fall back to the normal server upload when the file is small enough.
              const technical = err?.code === 'NETWORK' || err?.code === 'R2_PUT' || err?.status === 0 || err?.status >= 500 || /^R2_/.test(String(err?.code || ''));
              if (!technical || err?.code === 'ABORTED' || cancelledGroups.current.has(group) || blob.size > FALLBACK_MAX_BYTES) throw err;
              console.warn('Big-file storage failed, using the server upload instead:', err);
              update(job.id, { progress: base, notice: 'Sent through the server: big-file storage is unavailable.' });
              await viaServer();
            }
          } else {
            await viaServer();
          }
          update(job.id, { status: 'done', progress: 100, speed: undefined, eta: undefined });
          logActivity({ dir: 'sent', name: files[i].name, size: files[i].size, peerName: info.name || toId, peerId: toId, mode: 'server', enc: useEnc });
        } catch (err: any) {
          update(job.id, { status: 'error', error: err?.message || 'Could not send this file.', speed: undefined, eta: undefined });
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [registry]
  );
  // ---------- inbox actions ----------
  const respond = useCallback(
    async (tid: string, action: 'accept' | 'decline', trust = false) => {
      const id = identityRef.current;
      if (!id) return;
      await respondToTransfer(id, tid, action, trust);
      await refreshInbox();
    },
    [refreshInbox]
  );

  const removeTransfer = useCallback(
    async (tid: string) => {
      const id = identityRef.current;
      if (!id) return;
      await removeTransferApi(id, tid);
      setIncoming((prev) => prev.filter((t) => t.id !== tid));
      await refreshInbox();
    },
    [refreshInbox]
  );

  // Encrypted files: fetch the ciphertext, decrypt it in the browser chunk by chunk, then save it under its real name.
  const downloadEncrypted = useCallback(async (t: TransferInfo, sid: string) => {
    const id = identityRef.current;
    const key = `dl:${t.id}`;
    const upd = (patch: Partial<DirectReceive>) => setReceives((prev) => prev.map((r) => (r.tid === key ? { ...r, ...patch } : r)));
    setReceives((prev) => [...prev.filter((r) => r.tid !== key), { tid: key, fromName: t.fromName, percent: 0, status: 'receiving', kind: 'download', name: t.filename }]);
    let writable: any = null;
    try {
      const keys = await getKeys();
      if (!keys) throw new DecryptError('This browser cannot open encrypted files (no key storage).');
      let res = await fetch(transferDownloadUrl(t.id, sid) + '&json=1');
      if (!res.ok) throw new Error((await res.text().catch(() => '')) || `Download failed (HTTP ${res.status}).`);
      if ((res.headers.get('content-type') || '').includes('application/json')) {
        const { url } = await res.json();
        res = await fetch(url); // presigned R2 URL
        if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
      }
      if (!res.body) throw new Error('This browser cannot stream downloads.');

      const picker = (window as any).showSaveFilePicker;
      let sink: { write(c: Uint8Array): Promise<void>; finish?: () => Blob };
      let toBlob: (() => Blob) | null = null;
      if (t.size > BIG_FILE_BYTES && typeof picker === 'function') {
        const handle = await picker({ suggestedName: t.filename });
        writable = await handle.createWritable();
        sink = { write: (c) => writable.write(c) };
      } else {
        const b = blobSink();
        sink = b;
        toBlob = b.finish;
      }
      await decryptStream(res.body, t.enc as EncInfo, t.filename, keys, sink, (n) => upd({ percent: Math.min(99, Math.round((n / Math.max(1, t.size)) * 100)) }));
      if (writable) {
        await writable.close();
        writable = null;
      } else if (toBlob) {
        const blob = toBlob();
        // Optional virus check: only a hash leaves this browser, and only when the server has VirusTotal turned on
        let notice: string | undefined;
        if (id && blob.size <= SCAN_MAX_BYTES) {
          try {
            const r = await scanHash(id, t.id, await sha256Hex(blob));
            if (r.enabled && r.block) throw new Error('Blocked: this file was reported as malicious by VirusTotal, so it was not saved.');
            if (r.enabled && r.verdict === 'suspicious') notice = 'Some scanners flag this file. Open it with care.';
          } catch (e: any) {
            if (/Blocked:/.test(e?.message || '')) throw e;
          }
        }
        const safe = t.filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'download';
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = safe;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        if (notice) upd({ notice });
      }
      upd({ status: 'done', percent: 100 });
      setTimeout(() => setReceives((prev) => prev.filter((r) => r.tid !== key)), 8000);
    } catch (err: any) {
      try { await writable?.abort?.(); } catch {}
      upd({ status: 'error', error: err?.message || 'Could not open this file.' });
      setTimeout(() => setReceives((prev) => prev.filter((r) => r.tid !== key)), 12000);
      throw err;
    }
  }, []);

  const getSid = useCallback(async () => {
    const id = identityRef.current;
    if (!id) throw new Error('This device is not connected yet.');
    if (!sidRef.current) sidRef.current = await createSession(id);
    return sidRef.current;
  }, []);

  const downloadTransfer = useCallback(async (tid: string) => {
    const id = identityRef.current;
    if (!id) return;
    const sid = await getSid();
    const t = incomingRef.current.find((x) => x.id === tid);
    if (t) logActivity({ dir: 'received', name: t.filename, size: t.size, peerName: t.fromName, peerId: t.fromId, mode: 'server', enc: !!t.enc });
    if (t?.enc) {
      await downloadEncrypted(t, sid);
      setTimeout(() => void refreshInbox(), 1500);
      return;
    }
    const a = document.createElement('a');
    a.href = transferDownloadUrl(tid, sid);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => void refreshInbox(), 1500);
  }, [refreshInbox, downloadEncrypted, getSid]);

  const updateSettings = useCallback(
    async (patch: { name?: string; allowAnyone?: boolean; trust?: string; untrust?: string; block?: string; unblock?: string; rules?: Partial<ReceiveRules> }) => {
      const id = identityRef.current;
      if (!id) return;
      const res = await updateDeviceSettings(id, patch);
      setSettings(res.settings);
      if (res.name !== id.name) {
        const next = { ...id, name: res.name };
        identityRef.current = next;
        setIdentity(next);
        writeIdentity(next);
      }
    },
    []
  );

  const rotateId = useCallback(async () => {
    const id = identityRef.current;
    if (!id) return;
    const res = await rotateDevice(id);
    identityRef.current = res.identity;
    setIdentity(res.identity);
    setSettings(res.settings);
    esRef.current?.close();
    esRef.current = null;
    await connect();
  }, [connect]);

  // ---------- direct receive ----------
  const acceptRequest = useCallback(
    async (tid: string) => {
      const req = requestsRef.current.find((r) => r.id === tid);
      const sid = sidRef.current;
      if (!req || !sid) return;

      // One very large file: stream straight to disk when the browser supports it
      let writer: FileWriter | null = null;
      const picker = (window as any).showSaveFilePicker;
      if (req.files.length === 1 && req.files[0].size > BIG_FILE_BYTES && typeof picker === 'function') {
        try {
          const handle = await picker({ suggestedName: req.files[0].name });
          writer = (await handle.createWritable()) as FileWriter;
        } catch {
          return; // the person cancelled the "save as" dialog: keep the request open
        }
      }

      setRequests((prev) => prev.filter((r) => r.id !== tid));
      setReceives((prev) => [...prev, { tid, fromName: req.fromName, percent: 0, status: 'receiving' }]);
      const updateReceive = (patch: Partial<DirectReceive>) =>
        setReceives((prev) => prev.map((r) => (r.tid === tid ? { ...r, ...patch } : r)));

      receiveFilesP2P({
        tid,
        files: req.files,
        registry,
        writer,
        signal: async (type, payload) => {
          await postSignal(sid, req.fromId, type, tid, payload);
        },
        onProgress: (percent) => updateReceive({ percent, notice: undefined }),
        onReconnecting: () => updateReceive({ notice: 'Connection lost. Waiting for the sender to reconnect…' }),
        onResumed: () => updateReceive({ notice: undefined }),
        onFile: (f) => {
          const entry: ReceivedFile = {
            id: rid(),
            name: f.name,
            size: f.size,
            type: f.type,
            fromName: req.fromName,
            blobUrl: f.blob ? URL.createObjectURL(f.blob) : undefined,
            savedToDisk: f.savedToDisk,
            receivedAt: Date.now(),
          };
          setReceived((prev) => [entry, ...prev]);
          recordActivity({ dir: 'received', name: f.name, size: f.size, peerName: req.fromName, peerId: req.fromId, mode: 'direct' });
        },
        onDone: () => {
          updateReceive({ status: 'done', percent: 100 });
          setTimeout(() => setReceives((prev) => prev.filter((r) => r.tid !== tid)), 8000);
        },
        onError: (err) => {
          updateReceive({ status: 'error', error: err.message });
          setTimeout(() => setReceives((prev) => prev.filter((r) => r.tid !== tid)), 10000);
        },
      });

      try {
        await postSignal(sid, req.fromId, 'accept', tid);
      } catch (err: any) {
        registry.off(tid);
        updateReceive({ status: 'error', error: err?.message || 'The sender is no longer online.' });
      }
    },
    [registry]
  );

  acceptRef.current = acceptRequest;

  const declineRequest = useCallback(async (tid: string) => {
    const req = requestsRef.current.find((r) => r.id === tid);
    setRequests((prev) => prev.filter((r) => r.id !== tid));
    const sid = sidRef.current;
    if (req && sid) await postSignal(sid, req.fromId, 'decline', tid).catch(() => {});
  }, []);

  const dismissReceived = useCallback((id: string) => {
    setReceived((prev) => {
      const item = prev.find((r) => r.id === id);
      if (item?.blobUrl) URL.revokeObjectURL(item.blobUrl);
      return prev.filter((r) => r.id !== id);
    });
  }, []);

  // Stops a direct transfer immediately; for server uploads it stops after the file being uploaded.
  const cancelSend = useCallback((jobId: string) => {
    const job = sendsRef.current.find((j) => j.id === jobId);
    if (!job) return;
    cancelledGroups.current.add(job.group);
    setSends((prev) => prev.map((j) => (j.group === job.group && j.status === 'queued' ? { ...j, status: 'error', error: 'Cancelled.' } : j)));
  }, []);

  // Sound / vibration / notification when something arrives
  useEffect(() => {
    for (const r of requests) {
      const key = `req:${r.id}`;
      if (alertedRef.current.has(key)) continue;
      alertedRef.current.add(key);
      const n = r.files.length;
      alertIncoming(`${r.fromName} wants to send you ${n === 1 ? r.files[0]?.name || 'a file' : `${n} files`}`, 'Open MakeTransfer to accept or decline.', key);
    }
  }, [requests]);

  useEffect(() => {
    for (const t of incoming) {
      if (t.status !== 'pending' && t.status !== 'accepted') continue;
      const key = `tr:${t.id}`;
      if (alertedRef.current.has(key)) continue;
      alertedRef.current.add(key);
      if (Date.now() - Date.parse(t.createdAt) > 2 * 60 * 1000) continue; // already waiting when the page opened
      alertIncoming(`${t.fromName} sent you ${t.filename}`, t.status === 'pending' ? 'Open MakeTransfer to accept or decline.' : 'Ready to download.', key);
    }
  }, [incoming]);

  const clearFinishedSends = useCallback(() => {
    setSends((prev) => prev.filter((j) => j.status === 'queued' || j.status === 'waiting' || j.status === 'connecting' || j.status === 'sending'));
  }, []);

  const pendingCount = incoming.filter((t) => t.status === 'pending').length + requests.length;

  const value = useMemo<DeviceContextValue>(
    () => ({
      identity,
      settings,
      config,
      connection,
      connectionError,
      incoming,
      outgoing,
      requests,
      receives,
      received,
      sends,
      pendingCount,
      enable,
      refreshInbox,
      lookup,
      sendFiles,
      respond,
      removeTransfer,
      downloadTransfer,
      updateSettings,
      rotateId,
      acceptRequest,
      declineRequest,
      dismissReceived,
      clearFinishedSends,
      cancelSend,
      getSid,
    }),
    [identity, settings, config, getSid, connection, connectionError, incoming, outgoing, requests, receives, received, sends, pendingCount, enable, refreshInbox, lookup, sendFiles, respond, removeTransfer, downloadTransfer, updateSettings, rotateId, acceptRequest, declineRequest, dismissReceived, clearFinishedSends, cancelSend]
  );

  return <DeviceContext.Provider value={value}>{children}</DeviceContext.Provider>;
};
