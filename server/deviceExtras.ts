// Pairing codes, nearby devices, rooms, "My devices" (account link) and opt-in history.
// Everything here is built on the DeviceCore exported by devices.ts.
import crypto from 'crypto';
import type { Express } from 'express';
import type { Device, DeviceCore, Transfer } from './devices.js';
import { FIRESTORE_MAX_FILE_BYTES, blobStore, storage } from './storage.js';
import { verifyIdToken } from './idtoolkit.js';
import { HistoryEntry, addHistory, clearHistory, getHistory } from './history.js';
import { mirrorDelete, mirrorLoad, mirrorSet } from './mirror.js';
import { categoryOf } from './rules.js';
import { stripBadChars } from './text.js';
import { MAX_SUBS_PER_DEVICE, pushPublicKey, seal, open as openSub, validSubscription } from './push.js';

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
export const ROOM_MAX_MEMBERS = 20;
export const ROOM_MAX_FILES = 50;
const MIN = 60 * 1000;

const stripCtl = stripBadChars;

export function registerExtraRoutes(app: Express, core: DeviceCore) {
  const { fail, rateLimit, authDevice, sessionDevice, liveDevice, pushEvent, isOnline, normalizeId, saveDevice } = core;

  // Make two devices trust each other (and stop blocking each other)
  const trustEachOther = (a: Device, b: Device) => {
    for (const [x, y] of [[a, b], [b, a]] as Array<[Device, Device]>) {
      if (!x.trusted.includes(y.id) && x.trusted.length < 200) x.trusted.push(y.id);
      x.blocked = x.blocked.filter((i) => i !== y.id);
      x.peerNames = { ...(x.peerNames || {}), [y.id]: y.name };
      saveDevice(x);
    }
  };

  // =====================================================================================================
  // Web Push subscriptions (stored encrypted on the device record; never returned by any endpoint)
  app.post('/api/devices/push/subscribe', (req, res) => {
    if (!pushPublicKey()) return fail(res, 404, 'Notifications are not set up on this server.', 'PUSH_OFF');
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`pushsub:${dev.id}`, 20, 60 * MIN) || !rateLimit(`pushsubip:${core.clientIp(req)}`, 60, 60 * MIN)) return fail(res, 429, 'Too many requests. Try again later.');
    const sub = validSubscription(req.body?.subscription);
    if (!sub) return fail(res, 400, 'Invalid subscription.', 'BAD_SUB');
    const others = (dev.push || []).filter((s) => openSub(s)?.endpoint !== sub.endpoint);
    dev.push = [...others, seal(sub)].slice(-MAX_SUBS_PER_DEVICE);
    saveDevice(dev);
    return res.json({ ok: true });
  });

  app.post('/api/devices/push/unsubscribe', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`pushunsub:${dev.id}`, 30, 60 * MIN)) return fail(res, 429, 'Too many requests. Try again later.');
    const ep = typeof req.body?.endpoint === 'string' ? req.body.endpoint.slice(0, 600) : '';
    dev.push = ep ? (dev.push || []).filter((s) => openSub(s)?.endpoint !== ep) : [];
    saveDevice(dev);
    return res.json({ ok: true });
  });

  // =====================================================================================================
  // C7. Pairing codes
  // One-time 6-digit codes, valid 5 minutes, stored only as a keyed hash. Entering one makes both devices trusted.
  // =====================================================================================================
  interface PairCode { hash: string; deviceId: string; expiresAt: number; failures: number; locked: boolean }
  const pairCodes = new Map<string, PairCode>(); // by hash
  const MAX_PAIR_FAILURES = 5;

  const livePairCodes = () => {
    const now = Date.now();
    for (const [h, c] of Array.from(pairCodes.entries())) if (c.expiresAt < now) pairCodes.delete(h);
    return Array.from(pairCodes.values());
  };

  app.post('/api/devices/pair/create', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`paircreate:${dev.id}`, 10, 60 * MIN)) return fail(res, 429, 'Too many codes. Try again later.');
    for (const c of livePairCodes()) if (c.deviceId === dev.id) pairCodes.delete(c.hash); // one live code per device
    let code = '';
    let hash = '';
    for (let i = 0; i < 20; i++) {
      code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      hash = core.hmac(`pair:${code}`);
      if (!pairCodes.has(hash)) break;
    }
    const expiresAt = Date.now() + 5 * MIN;
    pairCodes.set(hash, { hash, deviceId: dev.id, expiresAt, failures: 0, locked: false });
    return res.json({ code, expiresAt });
  });

  app.post('/api/devices/pair/redeem', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    if (!/^\d{6}$/.test(code)) return fail(res, 400, 'Enter the 6-digit code.', 'BAD_CODE');
    if (!rateLimit(`pairip:${core.clientIp(req)}`, 10, 15 * MIN) || !rateLimit(`pairdev:${dev.id}`, 10, 15 * MIN)) {
      return fail(res, 429, 'Too many attempts. Wait a few minutes and try again.', 'RATE');
    }
    const live = livePairCodes();
    const rec = pairCodes.get(core.hmac(`pair:${code}`));
    if (!rec || rec.locked || rec.expiresAt < Date.now()) {
      // A wrong guess could have been aimed at any live code, so it counts against all of them; 5 strikes lock a code.
      for (const c of live) {
        c.failures++;
        if (c.failures >= MAX_PAIR_FAILURES) c.locked = true;
      }
      return fail(res, 400, 'That code is not valid or has expired.', 'BAD_CODE');
    }
    const other = liveDevice(rec.deviceId);
    if (!other) {
      pairCodes.delete(rec.hash);
      return fail(res, 400, 'That code is not valid or has expired.', 'BAD_CODE');
    }
    if (other.id === dev.id) return fail(res, 400, 'That is your own code. Enter it on the other device.', 'OWN_CODE');
    pairCodes.delete(rec.hash); // one-time
    trustEachOther(dev, other);
    pushEvent(other.id, 'settings-update', { reason: 'paired', peer: { id: dev.id, name: dev.name } });
    return res.json({ peer: { id: other.id, name: other.name } });
  });

  // =====================================================================================================
  // C8. Nearby devices (opt-in). Matched by a keyed hash of the public IP; the IP itself is never stored or returned.
  // =====================================================================================================
  const NEARBY_TTL_MS = 10 * MIN;
  const nearby = new Map<string, { ipHash: string; lastSeen: number }>();
  const nearbyTimer = setInterval(() => {
    const cutoff = Date.now() - NEARBY_TTL_MS;
    for (const [id, e] of Array.from(nearby.entries())) {
      if (e.lastSeen < cutoff) {
        nearby.delete(id);
        pokeNearby(e.ipHash, id);
      }
    }
  }, MIN);
  (nearbyTimer as any).unref?.();

  // Tell devices on the same network that the list changed (pushed over the existing live connection: no polling)
  const pokeNearby = (ipHash: string, exceptId: string) => {
    for (const [id, e] of nearby) if (id !== exceptId && e.ipHash === ipHash) pushEvent(id, 'nearby-update', {});
  };

  app.post('/api/devices/nearby/beat', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (req.body?.enabled !== true) {
      const prev = nearby.get(dev.id);
      nearby.delete(dev.id); // opt-out removes the entry right away
      if (prev) pokeNearby(prev.ipHash, dev.id);
      return res.json({ enabled: false });
    }
    if (!rateLimit(`nbeat:${dev.id}`, 30, 10 * MIN)) return fail(res, 429, 'Too many requests.');
    const prev = nearby.get(dev.id);
    const ipHash = core.ipHash(req);
    nearby.set(dev.id, { ipHash, lastSeen: Date.now() });
    if (!prev || prev.ipHash !== ipHash || prev.lastSeen < Date.now() - NEARBY_TTL_MS) pokeNearby(ipHash, dev.id);
    return res.json({ enabled: true, ttlSeconds: NEARBY_TTL_MS / 1000 });
  });

  app.post('/api/devices/nearby/list', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`nlist:${dev.id}`, 60, 10 * MIN)) return fail(res, 429, 'Too many requests.');
    const me = nearby.get(dev.id);
    const cutoff = Date.now() - NEARBY_TTL_MS;
    if (!me || me.lastSeen < cutoff) return res.json({ enabled: false, devices: [] });
    const devices: Array<{ deviceId: string; name: string; online: boolean }> = [];
    for (const [id, e] of nearby) {
      if (id === dev.id || e.ipHash !== me.ipHash || e.lastSeen < cutoff) continue;
      const d = liveDevice(id);
      if (!d || dev.blocked.includes(id) || !core.canSend(dev, d)) continue;
      devices.push({ deviceId: d.id, name: d.name, online: isOnline(d.id) });
    }
    return res.json({ enabled: true, devices: devices.slice(0, 30) });
  });

  // =====================================================================================================
  // C9. Rooms: a 4-character code, 24 hours, up to 20 members and 50 files. Files use the normal inbox storage + expiry.
  // =====================================================================================================
  interface Room {
    code: string;
    creatorId: string;
    createdAt: string;
    expiresAt: string;
    members: Array<{ id: string; name: string; joinedAt: string }>;
  }
  const rooms = new Map<string, Room>();
  const COL_ROOMS = 'mtRooms';
  const saveRoom = (r: Room) => void mirrorSet(COL_ROOMS, r.code, r);

  void (async () => {
    for (const r of await mirrorLoad(COL_ROOMS)) {
      if (r?.code && !rooms.has(r.code) && new Date(r.expiresAt).getTime() > Date.now()) rooms.set(r.code, r as Room);
      else if (r?.code && new Date(r.expiresAt).getTime() <= Date.now()) void mirrorDelete(COL_ROOMS, r.code);
    }
  })();

  const normalizeCode = (raw: any): string | null => {
    if (typeof raw !== 'string') return null;
    const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return c.length === 4 && [...c].every((ch) => ROOM_ALPHABET.includes(ch)) ? c : null;
  };
  const roomFiles = (code: string) => Array.from(core.transfers.values()).filter((t) => t.roomCode === code).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const isMember = (r: Room, id: string) => r.members.some((m) => m.id === id);
  const notifyRoom = (r: Room, event = 'room-update') => {
    for (const m of r.members) pushEvent(m.id, event, { code: r.code });
  };

  const roomState = (r: Room, me: Device) => ({
    code: r.code,
    isCreator: r.creatorId === me.id,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    maxMembers: ROOM_MAX_MEMBERS,
    maxFiles: ROOM_MAX_FILES,
    members: r.members.map((m) => {
      const d = core.devices.get(m.id);
      return { deviceId: m.id, name: d?.name || m.name, online: isOnline(m.id), isCreator: m.id === r.creatorId };
    }),
    files: roomFiles(r.code).map((t) => ({
      id: t.id,
      fromId: t.fromId,
      fromName: t.fromName,
      filename: t.filename,
      size: t.size,
      createdAt: t.createdAt,
      expiresAt: t.expiresAt,
      flagged: !!t.flagged,
    })),
  });

  const closeRoom = async (r: Room, event = 'room-closed') => {
    for (const t of roomFiles(r.code)) {
      await core.discardTransferFile(t);
      core.transfers.delete(t.id);
      void mirrorDelete('mtTransfers', t.id);
    }
    notifyRoom(r, event);
    rooms.delete(r.code);
    void mirrorDelete(COL_ROOMS, r.code);
  };

  const sweepRooms = async () => {
    for (const r of Array.from(rooms.values())) if (new Date(r.expiresAt).getTime() <= Date.now()) await closeRoom(r, 'room-closed');
  };
  const roomTimer = setInterval(() => void sweepRooms(), 5 * MIN);
  (roomTimer as any).unref?.();

  const needRoom = (req: any, res: any): { dev: Device; room: Room } | null => {
    const dev = authDevice(req.body);
    if (!dev) {
      fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
      return null;
    }
    const code = normalizeCode(req.body?.code);
    const room = code ? rooms.get(code) : undefined;
    if (!room || new Date(room.expiresAt).getTime() <= Date.now()) {
      fail(res, 404, 'That room does not exist or has closed.', 'NO_ROOM');
      return null;
    }
    if (!isMember(room, dev.id)) {
      fail(res, 403, 'Join the room first.', 'NOT_MEMBER');
      return null;
    }
    return { dev, room };
  };

  app.post('/api/rooms/create', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!rateLimit(`roomnew:${dev.id}`, 10, 60 * MIN)) return fail(res, 429, 'You created too many rooms. Try again later.');
    const mine = Array.from(rooms.values()).filter((r) => r.creatorId === dev.id).length;
    if (mine >= 5) return fail(res, 409, 'You already have 5 open rooms. Close one first.', 'TOO_MANY');
    let code = '';
    for (let i = 0; i < 100; i++) {
      code = Array.from(crypto.randomBytes(4), (b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
      if (!rooms.has(code)) break;
    }
    if (rooms.has(code)) return fail(res, 503, 'Could not create a room. Try again.');
    const now = new Date();
    const room: Room = { code, creatorId: dev.id, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + ROOM_TTL_MS).toISOString(), members: [{ id: dev.id, name: dev.name, joinedAt: now.toISOString() }] };
    rooms.set(code, room);
    saveRoom(room);
    return res.json({ room: roomState(room, dev) });
  });

  app.post('/api/rooms/join', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    // 4-character codes are guessable, so joining is tightly rate-limited
    if (!rateLimit(`roomjoin:ip:${core.clientIp(req)}`, 30, 60 * MIN) || !rateLimit(`roomjoin:${dev.id}`, 30, 60 * MIN)) {
      return fail(res, 429, 'Too many attempts. Try again later.', 'RATE');
    }
    const code = normalizeCode(req.body?.code);
    const room = code ? rooms.get(code) : undefined;
    if (!room || new Date(room.expiresAt).getTime() <= Date.now()) return fail(res, 404, 'No open room with that code.', 'NO_ROOM');
    if (!isMember(room, dev.id)) {
      if (room.members.length >= ROOM_MAX_MEMBERS) return fail(res, 409, `This room is full (${ROOM_MAX_MEMBERS} people).`, 'FULL');
      room.members.push({ id: dev.id, name: dev.name, joinedAt: new Date().toISOString() });
      saveRoom(room);
      notifyRoom(room);
    }
    return res.json({ room: roomState(room, dev) });
  });

  app.post('/api/rooms/state', (req, res) => {
    const ctx = needRoom(req, res);
    if (!ctx) return;
    return res.json({ room: roomState(ctx.room, ctx.dev) });
  });

  app.post('/api/rooms/mine', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    const list = Array.from(rooms.values())
      .filter((r) => isMember(r, dev.id) && new Date(r.expiresAt).getTime() > Date.now())
      .map((r) => ({ code: r.code, isCreator: r.creatorId === dev.id, members: r.members.length, files: roomFiles(r.code).length, expiresAt: r.expiresAt }));
    return res.json({ rooms: list });
  });

  // Shared limits for adding a file (document path and R2 path)
  const roomAddCheck = (room: Room, from: Device, filename: string, size: number) => {
    if (!isMember(room, from.id)) return { status: 403, error: 'Join the room first.', code: 'NOT_MEMBER' };
    if (roomFiles(room.code).length >= ROOM_MAX_FILES) return { status: 409, error: `This room already has ${ROOM_MAX_FILES} files.`, code: 'FULL' };
    // Everyone in a room receives the file, so programs and installers are never allowed
    if (categoryOf(filename) === 'executables') return { status: 403, error: 'Programs and installers cannot be shared in a room.', code: 'RULES' };
    if (size > blobStore.maxFileBytes) return { status: 413, error: `That file is too large (limit ${Math.round(blobStore.maxFileBytes / 1048576)} MB).`, code: 'TOO_BIG' };
    return null;
  };

  const addRoomTransfer = (room: Room, from: Device, o: Partial<Transfer> & { filename: string; size: number }) => {
    const t = core.makeTransfer({
      fromId: from.id,
      fromName: from.name,
      roomCode: room.code,
      status: 'accepted', // room files need no accept step
      expiresAt: new Date(Math.min(Date.now() + 24 * 60 * MIN, new Date(room.expiresAt).getTime())).toISOString(),
      ...o,
    });
    notifyRoom(room);
    return t;
  };

  core.roomUploadCheck = (from, codeRaw, filename, size) => {
    const code = normalizeCode(codeRaw);
    const room = code ? rooms.get(code) : undefined;
    if (!room) return { status: 404, error: 'That room does not exist or has closed.', code: 'NO_ROOM' };
    return roomAddCheck(room, from, filename, size);
  };
  core.roomAddFile = (from, codeRaw, o) => {
    const code = normalizeCode(codeRaw);
    const room = code ? rooms.get(code) : undefined;
    if (!room) return { status: 404, error: 'That room does not exist or has closed.', code: 'NO_ROOM' };
    const err = roomAddCheck(room, from, o.filename, o.size);
    if (err) return err;
    addRoomTransfer(room, from, { storage: 'r2', objectKey: o.objectKey, filename: o.filename, size: o.size });
    return { ok: true };
  };

  // Drop an uploaded (draft) document into the room
  app.post('/api/rooms/add', async (req, res) => {
    const ctx = needRoom(req, res);
    if (!ctx) return;
    if (!rateLimit(`roomadd:${ctx.dev.id}`, 60, 60 * MIN)) return fail(res, 429, 'You are adding files too fast.');
    const slug = String(req.body?.slug || '').trim();
    const token = String(req.body?.managementToken || '');
    const doc = await storage.getBySlugAsync(slug);
    if (!doc || !token || doc.managementToken !== token) return fail(res, 400, 'Upload not found or not yours.');
    if (doc.status !== 'draft') return fail(res, 400, 'Only fresh uploads can be added to a room.');
    const names = doc.isFolder && doc.items ? doc.items.map((i) => i.name) : [doc.originalFilename];
    let err = names.map((n) => roomAddCheck(ctx.room, ctx.dev, n, doc.size)).find(Boolean) || null;
    if (!err && doc.size > FIRESTORE_MAX_FILE_BYTES) err = { status: 413, error: `That file is too large (limit ${FIRESTORE_MAX_FILE_BYTES / 1048576} MB).`, code: 'TOO_BIG' };
    if (err) {
      await storage.forceDeleteDocument(doc.slug).catch(() => {});
      return fail(res, err.status, err.error, err.code);
    }
    const mgmt = storage.transferOwnership(doc.slug);
    if (!mgmt) return fail(res, 500, 'Could not hand over the file.');
    addRoomTransfer(ctx.room, ctx.dev, {
      storage: 'doc',
      slug: doc.slug,
      mgmt,
      filename: doc.folderName || doc.originalFilename,
      size: doc.size,
      isFolder: doc.isFolder || false,
      totalFiles: doc.items ? doc.items.length : undefined,
      flagged: doc.scanStatus === 'flagged',
    });
    return res.json({ room: roomState(ctx.room, ctx.dev) });
  });

  app.get('/api/rooms/:code/files/:tid/download', async (req, res) => {
    const dev = sessionDevice(req.query.sid);
    if (!dev) return res.status(401).send('Session expired. Reload the page and try again.');
    const code = normalizeCode(req.params.code);
    const room = code ? rooms.get(code) : undefined;
    if (!room || !isMember(room, dev.id)) return res.status(404).send('Room not found');
    const t = core.transfers.get(req.params.tid);
    if (!t || t.roomCode !== room.code) return res.status(404).send('File not found');
    if (new Date(t.expiresAt).getTime() < Date.now()) return res.status(410).send('File expired');
    await core.serveTransferDownload(req, res, t);
  });

  app.post('/api/rooms/remove-file', async (req, res) => {
    const ctx = needRoom(req, res);
    if (!ctx) return;
    const t = core.transfers.get(String(req.body?.fileId || ''));
    if (!t || t.roomCode !== ctx.room.code) return res.json({ success: true });
    if (t.fromId !== ctx.dev.id && ctx.room.creatorId !== ctx.dev.id) return fail(res, 403, 'Only the uploader or the room creator can remove this file.');
    await core.discardTransferFile(t);
    core.transfers.delete(t.id);
    void mirrorDelete('mtTransfers', t.id);
    notifyRoom(ctx.room);
    return res.json({ success: true });
  });

  app.post('/api/rooms/leave', (req, res) => {
    const ctx = needRoom(req, res);
    if (!ctx) return;
    if (ctx.room.creatorId === ctx.dev.id) return fail(res, 400, 'You created this room. Close it instead.', 'IS_CREATOR');
    ctx.room.members = ctx.room.members.filter((m) => m.id !== ctx.dev.id);
    saveRoom(ctx.room);
    notifyRoom(ctx.room);
    return res.json({ success: true });
  });

  app.post('/api/rooms/close', async (req, res) => {
    const ctx = needRoom(req, res);
    if (!ctx) return;
    if (ctx.room.creatorId !== ctx.dev.id) return fail(res, 403, 'Only the creator can close the room.');
    await closeRoom(ctx.room);
    return res.json({ success: true });
  });

  // =====================================================================================================
  // D10. "My devices": link this device to the signed-in Google account (Firebase ID token verified server-side).
  // =====================================================================================================
  const MAX_LINKED = 20;
  const needUser = async (req: any, res: any) => {
    if (!rateLimit(`acct:${core.clientIp(req)}`, 60, 60 * MIN)) {
      fail(res, 429, 'Too many requests. Try again later.');
      return null;
    }
    const user = await verifyIdToken(req.body?.idToken);
    if (!user) {
      fail(res, 401, 'Please sign in again.', 'BAD_TOKEN');
      return null;
    }
    return user;
  };
  const ownedDevices = (uid: string) => Array.from(core.devices.values()).filter((d) => d.ownerUid === uid && !d.revoked);

  app.post('/api/account/link', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    const user = await needUser(req, res);
    if (!user) return;
    if (dev.ownerUid !== user.uid) {
      if (dev.ownerUid) return fail(res, 409, 'This device is already linked to another account.', 'LINKED_ELSEWHERE');
      if (ownedDevices(user.uid).length >= MAX_LINKED) return fail(res, 409, `You can link up to ${MAX_LINKED} devices.`, 'TOO_MANY');
      dev.ownerUid = user.uid;
      saveDevice(dev);
    }
    return res.json({ linked: true });
  });

  app.post('/api/account/unlink', (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (dev.ownerUid) {
      dev.ownerUid = undefined;
      saveDevice(dev);
    }
    return res.json({ linked: false });
  });

  app.post('/api/account/devices', async (req, res) => {
    const user = await needUser(req, res);
    if (!user) return;
    const list = ownedDevices(user.uid)
      .map((d) => ({ deviceId: d.id, name: d.name, online: isOnline(d.id), lastSeen: isOnline(d.id) ? Date.now() : d.lastSeen || null, createdAt: d.createdAt }))
      .sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeen || 0) - (a.lastSeen || 0));
    return res.json({ devices: list });
  });

  const ownedBy = (uid: string, rawId: any) => {
    const id = normalizeId(rawId);
    const d = id ? core.devices.get(id) : undefined;
    return d && !d.revoked && d.ownerUid === uid ? d : undefined;
  };

  app.post('/api/account/rename', async (req, res) => {
    const user = await needUser(req, res);
    if (!user) return;
    const d = ownedBy(user.uid, req.body?.deviceId);
    if (!d) return fail(res, 404, 'Device not found in your account.');
    const r = core.setName(d, req.body?.name);
    if (r.ok === false) return fail(res, r.status, r.error, r.code);
    saveDevice(d);
    pushEvent(d.id, 'settings-update', { reason: 'renamed' });
    return res.json({ ok: true, name: d.name });
  });

  // Revoke: the device's secret stops working immediately and its ID can never be restored. The browser then gets a fresh ID.
  app.post('/api/account/revoke', async (req, res) => {
    const user = await needUser(req, res);
    if (!user) return;
    const d = ownedBy(user.uid, req.body?.deviceId);
    if (!d) return fail(res, 404, 'Device not found in your account.');
    d.revoked = true;
    d.keyHash = core.hashKey(core.newToken(32)); // nothing can match this
    d.ownerUid = undefined;
    d.pubKey = undefined;
    d.historyOptIn = false;
    core.endDeviceSessions(d.id);
    nearby.delete(d.id);
    for (const c of Array.from(pairCodes.values())) if (c.deviceId === d.id) pairCodes.delete(c.hash);
    for (const t of Array.from(core.transfers.values())) {
      if (t.toId === d.id && ['pending', 'accepted', 'downloaded'].includes(t.status)) {
        await core.discardTransferFile(t);
        t.status = 'removed';
        core.saveTransfer(t);
        pushEvent(t.fromId, 'transfer-update', core.publicTransfer(t));
      }
    }
    saveDevice(d);
    void clearHistory(d.id);
    return res.json({ ok: true });
  });

  // =====================================================================================================
  // D11. Opt-in server-side history (metadata only, 30 days).
  // =====================================================================================================
  app.post('/api/devices/history', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (typeof req.body?.optIn === 'boolean' && req.body.optIn !== !!dev.historyOptIn) {
      dev.historyOptIn = req.body.optIn;
      saveDevice(dev);
      if (!dev.historyOptIn) await clearHistory(dev.id);
    }
    if (!dev.historyOptIn) return res.json({ optIn: false, items: [] });
    if (!rateLimit(`hist:${dev.id}`, 60, 10 * MIN)) return fail(res, 429, 'Too many requests.');
    return res.json({ optIn: true, items: await getHistory(dev.id) });
  });

  // The browser reports direct (device-to-device) transfers, which never touch this server
  app.post('/api/devices/history/log', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    if (!dev.historyOptIn) return res.json({ logged: 0 });
    if (!rateLimit(`histlog:${dev.id}`, 120, 60 * MIN)) return fail(res, 429, 'Too many requests.');
    const raw: any[] = Array.isArray(req.body?.entries) ? req.body.entries.slice(0, 20) : [];
    let n = 0;
    for (const e of raw) {
      const id = typeof e?.id === 'string' ? e.id.slice(0, 80) : '';
      const name = typeof e?.name === 'string' ? stripCtl(e.name).slice(0, 255) : '';
      if (!id || !name || (e.dir !== 'sent' && e.dir !== 'received')) continue;
      const at = Number(e.at);
      const entry: HistoryEntry = {
        id: `c:${id}`,
        dir: e.dir,
        name,
        size: Number.isFinite(Number(e.size)) ? Math.max(0, Math.min(1e13, Math.floor(Number(e.size)))) : 0,
        peerId: normalizeId(e.peerId) || undefined,
        peerName: typeof e.peerName === 'string' ? stripCtl(e.peerName).slice(0, 40) : '',
        mode: e.mode === 'server' ? 'server' : 'direct',
        at: Number.isFinite(at) && Math.abs(at - Date.now()) < 24 * 60 * MIN ? at : Date.now(),
      };
      await addHistory(dev.id, entry);
      n++;
    }
    return res.json({ logged: n });
  });

  app.post('/api/devices/history/clear', async (req, res) => {
    const dev = authDevice(req.body);
    if (!dev) return fail(res, 401, 'Unknown device. Please reconnect.', 'BAD_DEVICE');
    await clearHistory(dev.id);
    return res.json({ ok: true });
  });

  // ---- a rotated device keeps its place in rooms, pairing and nearby ----
  core.onDeviceRotated = (oldId, newId) => {
    for (const r of rooms.values()) {
      let changed = false;
      for (const m of r.members) if (m.id === oldId) { m.id = newId; changed = true; }
      if (r.creatorId === oldId) { r.creatorId = newId; changed = true; }
      if (changed) saveRoom(r);
    }
    const n = nearby.get(oldId);
    if (n) { nearby.delete(oldId); nearby.set(newId, n); }
    for (const c of pairCodes.values()) if (c.deviceId === oldId) c.deviceId = newId;
  };
}
