// Direct device-to-device file transfer over a WebRTC data channel.
// Signalling (offer / answer / ICE) is relayed by the MakeTransfer server; the file itself never touches it.

// Optional TURN relay for networks where a direct connection is impossible (strict NAT / firewalls).
// Set VITE_TURN_URL (comma separated, e.g. "turn:turn.example.com:3478,turns:turn.example.com:443"),
// VITE_TURN_USER and VITE_TURN_CREDENTIAL at build time. Without them only STUN is used.
const turnEnv = ((import.meta as any).env || {}) as Record<string, string | undefined>;
const turnUrls = String(turnEnv.VITE_TURN_URL || '').split(',').map((u) => u.trim()).filter(Boolean);

export const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  ...(turnUrls.length ? [{ urls: turnUrls, username: turnEnv.VITE_TURN_USER, credential: turnEnv.VITE_TURN_CREDENTIAL } as RTCIceServer] : []),
];

const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
const ACCEPT_TIMEOUT_MS = 90_000;
const CONNECT_TIMEOUT_MS = 25_000;

export type P2PErrorCode = 'DECLINED' | 'TIMEOUT' | 'CONNECT' | 'ABORTED' | 'FAILED';

export class P2PError extends Error {
  code: P2PErrorCode;
  constructor(code: P2PErrorCode, message?: string) {
    super(message || code);
    this.code = code;
  }
}

export interface P2PFileMeta {
  name: string;
  size: number;
  type: string;
}

export type SignalSender = (type: string, payload?: any) => Promise<void>;
export type SignalListener = (type: string, payload: any) => void;
export interface SignalRegistry {
  on(tid: string, listener: SignalListener): void;
  off(tid: string): void;
}

export const isP2PSupported = () => typeof RTCPeerConnection !== 'undefined';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(p: Promise<T>, ms: number, code: P2PErrorCode, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new P2PError(code, message)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function waitBufferLow(dc: RTCDataChannel): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new P2PError('CONNECT', 'Connection closed'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new P2PError('TIMEOUT', 'Transfer stalled'));
    }, 30_000);
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
  });
}

const descToJson = (d: RTCSessionDescription | RTCSessionDescriptionInit | null) => (d ? { type: d.type, sdp: d.sdp } : null);

// ---------------------------------------------------------------------------
// Resumable transfer protocol (data channel messages)
//   receiver -> sender : {t:'resume', i, off}   on every (re)open; the receiver is authoritative
//   sender -> receiver : {t:'file', i, name, size, type, resume}, binary chunks, {t:'end', i}, {t:'done'}
//   receiver -> sender : {t:'ackoff', n} every ~4 MiB of persisted data (global offset), {t:'ack'} at the very end
// Signalling payloads for offer/answer/ice are wrapped with an attempt counter so stale ones can be ignored.
// ---------------------------------------------------------------------------
export const RESUME_WINDOW_MS = 120_000;
const RECONNECT_OPEN_TIMEOUT_MS = 15_000;
const ACK_EVERY = 4 * 1024 * 1024;
const FATAL_STATUS = new Set([401, 403, 404, 429]);

const statusOf = (e: any): number | undefined => (e && !(e instanceof P2PError) && typeof e.status === 'number' ? e.status : undefined);
const isFatal = (e: any) => {
  if (e instanceof P2PError) return e.code === 'ABORTED' || e.code === 'DECLINED' || e.code === 'FAILED';
  const st = statusOf(e);
  return st !== undefined && FATAL_STATUS.has(st);
};

// ---------------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------------
export interface SendP2POptions {
  files: File[];
  fromName: string;
  signal: SignalSender;
  registry: SignalRegistry;
  tid: string;
  onStatus: (s: 'waiting' | 'connecting' | 'sending') => void;
  onProgress: (fileIndex: number, totalPercent: number) => void;
  isAborted: () => boolean;
  onReconnecting?: (info: { attempt: number; secondsLeft: number }) => void;
  onResumed?: () => void;
  resumeWindowMs?: number; // how long to keep trying to reconnect after a drop (default RESUME_WINDOW_MS)
}

interface SendSession {
  attempt: number;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  remoteSet: boolean;
  pendingIce: RTCIceCandidateInit[];
  opened: ReturnType<typeof deferred<void>>;
  resume: ReturnType<typeof deferred<{ i: number; off: number }>>;
  drop: ReturnType<typeof deferred<never>>;
  dead: boolean;
  live: boolean;
}

export async function sendFilesP2P(opts: SendP2POptions): Promise<void> {
  const { files, signal, registry, tid } = opts;
  const windowMs = opts.resumeWindowMs ?? RESUME_WINDOW_MS;
  const accept = deferred<void>();
  const ack = deferred<void>();
  const failure = deferred<never>();
  accept.promise.catch(() => {});
  ack.promise.catch(() => {});
  failure.promise.catch(() => {}); // avoid unhandled rejection noise
  let finished = false;
  let attempt = 0;
  let cur: SendSession | null = null;
  let confirmed = 0; // largest global offset the receiver confirmed as persisted
  let streaming = false;
  let deadline: number | null = null;
  let lastPct = 0;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const total = files.reduce((n, f) => n + f.size, 0) || 1;
  const startOf = (i: number) => files.slice(0, i).reduce((n, f) => n + f.size, 0);

  const destroy = (s: SendSession | null) => {
    if (!s) return;
    s.dead = true;
    try {
      if (s.dc) {
        s.dc.onopen = s.dc.onclose = s.dc.onerror = s.dc.onmessage = null;
        s.dc.close();
      }
    } catch {}
    try {
      s.pc.onicecandidate = null;
      s.pc.onconnectionstatechange = null;
      s.pc.close();
    } catch {}
  };

  const cleanup = () => {
    finished = true;
    if (pollTimer) clearInterval(pollTimer);
    registry.off(tid);
    destroy(cur);
  };

  registry.on(tid, async (type, payload) => {
    try {
      if (type === 'accept') accept.resolve();
      else if (type === 'decline') accept.reject(new P2PError('DECLINED', 'The other device declined the transfer.'));
      else if (type === 'cancel') failure.reject(new P2PError('ABORTED', 'The other device cancelled.'));
      else if (type === 'answer') {
        const s = cur;
        if (!s || s.dead || !payload || (payload.a ?? 0) < attempt) return;
        await s.pc.setRemoteDescription(payload.d);
        s.remoteSet = true;
        for (const c of s.pendingIce.splice(0)) await s.pc.addIceCandidate(c).catch(() => {});
      } else if (type === 'ice') {
        const s = cur;
        if (!s || s.dead || !payload || (payload.a ?? 0) < attempt) return;
        if (s.remoteSet) await s.pc.addIceCandidate(payload.c).catch(() => {});
        else s.pendingIce.push(payload.c);
      }
    } catch (e) {
      if (cur && !cur.dead) cur.drop.reject(new P2PError('CONNECT', 'Could not set up the connection.'));
    }
  });

  const report = (i: number, sent: number) => {
    const pct = Math.max(lastPct, Math.min(99, Math.round((sent / total) * 100)));
    lastPct = pct;
    opts.onProgress(i, pct);
  };

  const runSession = async (s: SendSession, openTimeout: number) => {
    const guard = <T,>(p: Promise<T>) => Promise.race([p, s.drop.promise, failure.promise]) as Promise<T>;
    const pc = s.pc;
    pc.onicecandidate = (e) => {
      if (e.candidate && !finished && !s.dead) signal('ice', { a: s.attempt, c: e.candidate.toJSON() }).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (!s.dead && (pc.connectionState === 'failed' || pc.connectionState === 'closed') && !finished) {
        s.drop.reject(new P2PError('CONNECT', 'The direct connection failed.'));
      }
    };
    const channel = pc.createDataChannel('file', { ordered: true });
    s.dc = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onopen = () => s.opened.resolve();
    channel.onerror = () => s.drop.reject(new P2PError('CONNECT', 'Data channel error.'));
    channel.onclose = () => {
      if (!finished && !s.dead) s.drop.reject(new P2PError('CONNECT', 'Connection closed.'));
    };
    channel.onmessage = (e) => {
      if (typeof e.data !== 'string' || s.dead) return;
      try {
        const msg = JSON.parse(e.data);
        if (msg.t === 'resume') s.resume.resolve({ i: Number(msg.i), off: Number(msg.off) });
        else if (msg.t === 'ackoff') confirmed = Math.max(confirmed, Number(msg.n) || 0);
        else if (msg.t === 'ack') ack.resolve();
        else if (msg.t === 'cancel') failure.reject(new P2PError('ABORTED', 'The other device cancelled.'));
      } catch {}
    };
    const send = (d: string | ArrayBuffer) => {
      try {
        channel.send(d as any);
      } catch {
        throw new P2PError('CONNECT', 'Connection closed.');
      }
    };

    const offer = await guard(pc.createOffer());
    await pc.setLocalDescription(offer);
    await guard(signal('offer', { a: s.attempt, d: descToJson(pc.localDescription) }));
    await guard(withTimeout(s.opened.promise, openTimeout, 'CONNECT', 'Could not open a direct connection.'));
    const r = await guard(withTimeout(s.resume.promise, openTimeout, 'CONNECT', 'The other device did not respond.'));

    // The receiver is authoritative about what it has
    const bad = !Number.isInteger(r.i) || !Number.isFinite(r.off) || r.i < 0 || r.i > files.length || r.off < 0 || (r.i < files.length ? r.off > files[r.i].size : r.off !== 0);
    if (bad) throw new P2PError('FAILED', 'The other device reported an invalid state.');
    const globalOff = startOf(r.i) + r.off;
    if (globalOff < confirmed) throw new P2PError('FAILED', 'The other device lost its progress.');
    confirmed = Math.max(confirmed, globalOff);
    s.live = true;
    deadline = null;
    let sent = globalOff;
    if (!streaming) {
      streaming = true;
      opts.onStatus('sending');
    } else {
      opts.onResumed?.();
    }
    report(Math.min(r.i, files.length - 1), sent);

    const sendAll = async () => {
      for (let i = r.i; i < files.length; i++) {
        const file = files[i];
        let offset = i === r.i ? r.off : 0;
        send(JSON.stringify({ t: 'file', i, name: file.name, size: file.size, type: file.type || 'application/octet-stream', resume: offset }));
        while (offset < file.size) {
          if (opts.isAborted()) throw new P2PError('ABORTED', 'Cancelled.');
          if (channel.readyState !== 'open') throw new P2PError('CONNECT', 'Connection closed.');
          let buf: ArrayBuffer;
          try {
            buf = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
          } catch {
            throw new P2PError('FAILED', 'Could not read the file.');
          }
          while (channel.bufferedAmount > HIGH_WATER) await waitBufferLow(channel);
          send(buf);
          offset += buf.byteLength;
          sent += buf.byteLength;
          report(i, sent);
        }
        send(JSON.stringify({ t: 'end', i }));
      }
      send(JSON.stringify({ t: 'done' }));
      // The receiver confirms once everything is saved; closing earlier would drop buffered data
      await withTimeout(ack.promise, 120_000, 'TIMEOUT', 'The other device did not confirm the transfer.');
    };
    await guard(sendAll());
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      failure.promise.catch(() => {
        clearTimeout(t);
        resolve();
      });
    });

  let requestErr: any = null;
  try {
    const meta: P2PFileMeta[] = files.map((f) => ({ name: f.name, size: f.size, type: f.type || 'application/octet-stream' }));
    opts.onStatus('waiting');
    try {
      await signal('request', { files: meta, fromName: opts.fromName });
    } catch (e) {
      if (statusOf(e) !== undefined) requestErr = e;
      throw e;
    }

    // Wait until the other person accepts
    await Promise.race([
      withTimeout(accept.promise, ACCEPT_TIMEOUT_MS, 'TIMEOUT', 'The other device did not respond.'),
      failure.promise,
    ]);

    opts.onStatus('connecting');
    pollTimer = setInterval(() => {
      if (streaming && !finished && opts.isAborted()) failure.reject(new P2PError('ABORTED', 'Cancelled.'));
    }, 200);

    let fails = 0;
    for (;;) {
      if (streaming && opts.isAborted()) throw new P2PError('ABORTED', 'Cancelled.');
      attempt++;
      const remaining = deadline === null ? Infinity : deadline - Date.now();
      if (deadline !== null) opts.onReconnecting?.({ attempt, secondsLeft: Math.max(0, Math.ceil(remaining / 1000)) });
      const s: SendSession = {
        attempt,
        pc: new RTCPeerConnection({ iceServers: ICE_SERVERS }),
        dc: null,
        remoteSet: false,
        pendingIce: [],
        opened: deferred<void>(),
        resume: deferred<{ i: number; off: number }>(),
        drop: deferred<never>(),
        dead: false,
        live: false,
      };
      s.drop.promise.catch(() => {});
      s.opened.promise.catch(() => {});
      s.resume.promise.catch(() => {});
      destroy(cur);
      cur = s;
      try {
        await runSession(s, deadline === null ? (streaming ? RECONNECT_OPEN_TIMEOUT_MS : CONNECT_TIMEOUT_MS) : Math.max(1, Math.min(RECONNECT_OPEN_TIMEOUT_MS, remaining)));
        break;
      } catch (e) {
        destroy(s);
        if (!streaming || isFatal(e)) throw e;
        if (opts.isAborted()) throw new P2PError('ABORTED', 'Cancelled.');
        if (deadline === null) deadline = Date.now() + windowMs;
        fails = s.live ? 0 : fails + 1;
        if (fails > 0) await sleep(Math.min(5000, 1000 * 2 ** (fails - 1), Math.max(0, deadline - Date.now())));
        await Promise.race([Promise.resolve(), failure.promise]);
        if (Date.now() >= deadline) throw new P2PError('CONNECT', 'Could not reconnect to the other device.');
      }
    }
    report(files.length - 1, total); // keep monotonic
    opts.onProgress(files.length - 1, 100);
  } catch (err) {
    const isStatus = statusOf(err) !== undefined;
    if (!finished && !isStatus) {
      try {
        await signal('cancel', null);
      } catch {}
    }
    if (err instanceof P2PError) throw err;
    if (isStatus && (err === requestErr || FATAL_STATUS.has(statusOf(err)!))) throw err;
    throw new P2PError('FAILED', (err as any)?.message || 'Transfer failed');
  } finally {
    cleanup();
  }
}

// ---------------------------------------------------------------------------
// Receiver
// ---------------------------------------------------------------------------
export interface FileWriter {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface ReceiveP2POptions {
  tid: string;
  files: P2PFileMeta[];
  signal: SignalSender;
  registry: SignalRegistry;
  writer?: FileWriter | null; // single large file streamed straight to disk (File System Access API)
  onProgress: (percent: number) => void;
  onFile: (file: { name: string; size: number; type: string; blob?: Blob; savedToDisk?: boolean }) => void;
  onDone: () => void;
  onError: (err: P2PError) => void;
  onReconnecting?: () => void;
  onResumed?: () => void;
  resumeWindowMs?: number; // how long to wait for the sender to reconnect (default RESUME_WINDOW_MS)
}

export function receiveFilesP2P(opts: ReceiveP2POptions): { cancel: () => void } {
  const { tid, signal, registry } = opts;
  const windowMs = opts.resumeWindowMs ?? RESUME_WINDOW_MS;
  let pc: RTCPeerConnection | null = null;
  let remoteSet = false;
  let pendingIce: { a: number; c: RTCIceCandidateInit }[] = [];
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attemptSeen = 0;
  let everConnected = false;
  let waiting = false;
  let doneSent = false;
  let gotFromSender = false;

  const total = opts.files.reduce((n, f) => n + f.size, 0) || 1;
  let receivedTotal = 0; // bytes received on the current channel lineage (reset to persistedTotal on resume)
  let persistedTotal = 0; // bytes appended to memory / whose writer.write() resolved
  let completedBytes = 0;
  let completed = 0;
  let lastAck = 0;
  let maxPct = 0;
  let current: { index: number; meta: P2PFileMeta; chunks: ArrayBuffer[]; received: number } | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let closeChain: Promise<void> = Promise.resolve();
  let activeDc: RTCDataChannel | null = null;

  const setTimer = (ms: number, err: () => P2PError) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => finish(err()), ms);
  };

  const finish = (err?: P2PError) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    registry.off(tid);
    try {
      activeDc?.close();
    } catch {}
    try {
      pc?.close();
    } catch {}
    if (err) {
      opts.writer?.abort?.().catch(() => {});
      opts.onError(err);
    } else {
      opts.onDone();
    }
  };

  // The sender must open the connection soon after we accept
  setTimer(60_000, () => new P2PError('TIMEOUT', 'The sender did not start the transfer.'));

  const progress = () => {
    const pct = Math.max(maxPct, Math.min(99, Math.round((receivedTotal / total) * 100)));
    maxPct = pct;
    opts.onProgress(pct);
  };

  const maybeAck = () => {
    if (persistedTotal - lastAck < ACK_EVERY) return;
    lastAck = persistedTotal;
    try {
      if (activeDc && activeDc.readyState === 'open') activeDc.send(JSON.stringify({ t: 'ackoff', n: persistedTotal }));
    } catch {}
  };

  // The connection dropped: keep all state and wait for the sender to come back
  const markDrop = () => {
    if (finished || doneSent) return;
    if (!waiting) {
      waiting = true;
      try {
        opts.onReconnecting?.();
      } catch {}
    }
    setTimer(windowMs, () => new P2PError('TIMEOUT', 'The sender did not reconnect.'));
  };
  const onLost = (why: string) => {
    if (finished) return;
    if (!everConnected) finish(new P2PError('CONNECT', why));
    else markDrop();
  };

  const handshake = async (dc: RTCDataChannel) => {
    await writeChain; // everything received so far must be persisted before we report an offset
    if (finished || dc !== activeDc || dc.readyState !== 'open') return;
    receivedTotal = persistedTotal;
    const i = current ? current.index : completed;
    const off = current ? persistedTotal - completedBytes : 0;
    if (current) current.received = off;
    lastAck = persistedTotal;
    everConnected = true;
    if (timer) clearTimeout(timer);
    timer = null;
    dc.send(JSON.stringify({ t: 'resume', i, off }));
    // A message sent the instant the channel opens can get lost before the peer's side is open (seen in Chromium):
    // repeat it until the sender answers with anything. The sender ignores duplicates.
    gotFromSender = false;
    const again = setInterval(() => {
      if (finished || gotFromSender || dc !== activeDc || dc.readyState !== 'open') return clearInterval(again);
      try {
        dc.send(JSON.stringify({ t: 'resume', i, off }));
      } catch {
        clearInterval(again);
      }
    }, 1000);
    if (waiting) {
      waiting = false;
      try {
        opts.onResumed?.();
      } catch {}
    }
  };

  const handleChannel = (dc: RTCDataChannel) => {
    activeDc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onclose = () => {
      if (dc === activeDc) onLost('Connection closed before the transfer finished.');
    };
    if (dc.readyState === 'open') handshake(dc).catch(() => {});
    else dc.onopen = () => handshake(dc).catch(() => {});
    dc.onmessage = async (e) => {
      if (dc !== activeDc || finished) return;
      gotFromSender = true;
      try {
        if (typeof e.data === 'string') {
          const msg = JSON.parse(e.data);
          if (msg.t === 'file') {
            if (current && current.index === msg.i) {
              // resuming the file in progress: keep what we have
            } else {
              if (msg.resume > 0) {
                finish(new P2PError('FAILED', 'Could not resume the file.'));
                return;
              }
              current = { index: msg.i, meta: { name: msg.name, size: msg.size, type: msg.type }, chunks: [], received: 0 };
            }
          } else if (msg.t === 'end' && current) {
            const c = current;
            const meta = c.meta;
            current = null;
            completed++;
            completedBytes += c.received;
            if (opts.writer) {
              closeChain = writeChain.then(() => opts.writer!.close());
              opts.onFile({ name: meta.name, size: meta.size, type: meta.type, savedToDisk: true });
            } else {
              opts.onFile({ name: meta.name, size: meta.size, type: meta.type, blob: new Blob(c.chunks, { type: meta.type }) });
            }
          } else if (msg.t === 'done') {
            await closeChain;
            dc.send(JSON.stringify({ t: 'ack' }));
            if (!doneSent) {
              doneSent = true;
              if (timer) clearTimeout(timer);
              opts.onProgress(100);
              setTimeout(() => finish(), 300); // let the ack flush
            }
          } else if (msg.t === 'cancel') {
            finish(new P2PError('ABORTED', 'The sender cancelled.'));
          }
        } else if (current) {
          const buf = e.data as ArrayBuffer;
          const len = buf.byteLength;
          current.received += len;
          receivedTotal += len;
          if (opts.writer) {
            const w = opts.writer;
            writeChain = writeChain.then(async () => {
              if (finished) return;
              try {
                await w.write(buf);
                persistedTotal += len;
                maybeAck();
              } catch {
                finish(new P2PError('FAILED', 'Could not save the file.'));
              }
            });
          } else {
            current.chunks.push(buf);
            persistedTotal += len;
            maybeAck();
          }
          progress();
        }
      } catch {
        finish(new P2PError('FAILED', 'Could not receive the file.'));
      }
    };
  };

  registry.on(tid, async (type, payload) => {
    try {
      if (type === 'offer') {
        const a = Number(payload?.a ?? 0);
        if (a <= attemptSeen) return; // stale or duplicate
        attemptSeen = a;
        if (everConnected) markDrop();
        else setTimer(CONNECT_TIMEOUT_MS + 60_000, () => new P2PError('CONNECT', 'Could not open a direct connection.'));
        // tear down the previous session; its handlers must not fire any more
        const old = pc;
        const oldDc = activeDc;
        activeDc = null;
        if (oldDc) {
          oldDc.onclose = oldDc.onmessage = oldDc.onopen = null;
          try {
            oldDc.close();
          } catch {}
        }
        if (old) {
          old.onicecandidate = old.onconnectionstatechange = old.ondatachannel = null;
          try {
            old.close();
          } catch {}
        }
        const mine = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        pc = mine;
        remoteSet = false;
        pendingIce = pendingIce.filter((p) => p.a === a);
        mine.onicecandidate = (e) => {
          if (e.candidate && !finished && pc === mine) signal('ice', { a, c: e.candidate.toJSON() }).catch(() => {});
        };
        mine.onconnectionstatechange = () => {
          if (pc === mine && mine.connectionState === 'failed') onLost('The direct connection failed.');
        };
        mine.ondatachannel = (ev) => {
          if (pc === mine) handleChannel(ev.channel);
        };
        await mine.setRemoteDescription(payload.d);
        if (pc !== mine) return;
        remoteSet = true;
        for (const p of pendingIce.splice(0)) await mine.addIceCandidate(p.c).catch(() => {});
        const answer = await mine.createAnswer();
        await mine.setLocalDescription(answer);
        if (pc !== mine) return;
        await signal('answer', { a, d: descToJson(mine.localDescription) });
      } else if (type === 'ice') {
        const a = Number(payload?.a ?? 0);
        if (!payload || a < attemptSeen) return;
        if (pc && remoteSet && a === attemptSeen) await pc.addIceCandidate(payload.c).catch(() => {});
        else pendingIce.push({ a, c: payload.c });
      } else if (type === 'cancel') {
        finish(new P2PError('ABORTED', 'The sender cancelled.'));
      }
    } catch {
      // Once connected before, the sender will retry with a higher attempt; keep waiting
      if (!everConnected) finish(new P2PError('CONNECT', 'Could not set up the connection.'));
    }
  });

  return {
    cancel: () => {
      try {
        activeDc?.send(JSON.stringify({ t: 'cancel' }));
      } catch {}
      signal('cancel', null).catch(() => {});
      finish(new P2PError('ABORTED', 'Cancelled.'));
    },
  };
}
