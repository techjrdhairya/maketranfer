// Opt-in, server-side transfer history (metadata only, never files). Kept 30 days per device.
// One Firestore document per device (mtHistory/{deviceId}) holding a capped list: 1 read to load, 1 debounced write per burst of changes.
import { mirrorDelete, mirrorGet, mirrorSet } from './mirror.js';

export interface HistoryEntry {
  id: string;
  dir: 'sent' | 'received';
  name: string;
  size: number;
  peerId?: string;
  peerName: string;
  mode: 'direct' | 'server';
  enc?: boolean;
  at: number;
}

const COL = 'mtHistory';
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ITEMS = 300;
const SAVE_DELAY_MS = 8000;

interface Slot {
  items: HistoryEntry[];
  loaded: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}
const slots = new Map<string, Slot>();

const prune = (items: HistoryEntry[]) => {
  const cutoff = Date.now() - KEEP_MS;
  return items.filter((e) => e && e.at > cutoff).sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS);
};

function slot(deviceId: string): Slot {
  let s = slots.get(deviceId);
  if (!s) {
    const created: Slot = { items: [], loaded: Promise.resolve() };
    created.loaded = mirrorGet(COL, deviceId).then((d) => {
      if (Array.isArray(d?.items)) {
        const known = new Set(created.items.map((e) => e.id));
        created.items = prune([...created.items, ...d.items.filter((e: HistoryEntry) => !known.has(e.id))]);
      }
    });
    slots.set(deviceId, created);
    s = created;
  }
  return s;
}

function scheduleSave(deviceId: string, s: Slot) {
  if (s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = undefined;
    s.items = prune(s.items);
    if (s.items.length === 0) void mirrorDelete(COL, deviceId);
    else void mirrorSet(COL, deviceId, { items: s.items, updatedAt: Date.now() });
  }, SAVE_DELAY_MS);
  (s.timer as any).unref?.();
}

export async function addHistory(deviceId: string, entry: HistoryEntry) {
  const s = slot(deviceId);
  await s.loaded;
  if (s.items.some((e) => e.id === entry.id)) return;
  s.items = prune([entry, ...s.items]);
  scheduleSave(deviceId, s);
}

export async function getHistory(deviceId: string): Promise<HistoryEntry[]> {
  const s = slot(deviceId);
  await s.loaded;
  s.items = prune(s.items);
  return s.items;
}

export async function clearHistory(deviceId: string) {
  const s = slot(deviceId);
  await s.loaded;
  if (s.timer) clearTimeout(s.timer);
  s.timer = undefined;
  s.items = [];
  slots.delete(deviceId);
  await mirrorDelete(COL, deviceId);
}

export async function moveHistory(oldId: string, newId: string) {
  const items = await getHistory(oldId);
  await clearHistory(oldId);
  if (items.length === 0) return;
  const s = slot(newId);
  await s.loaded;
  s.items = prune([...items, ...s.items]);
  scheduleSave(newId, s);
}
