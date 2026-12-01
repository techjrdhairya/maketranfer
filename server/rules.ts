// Per-device receiving rules: which kinds of files a device accepts and an optional daily size cap per sender.

export type FileCategory = 'images' | 'documents' | 'archives' | 'executables' | 'other';

export interface ReceiveRules {
  images: boolean;
  documents: boolean;
  archives: boolean;
  executables: boolean; // off by default
  other: boolean; // audio, video, code, anything not listed above
  dailyCapMB: number; // per sender, per UTC day. 0 = no cap
}

export const DEFAULT_RULES: ReceiveRules = {
  images: true,
  documents: true,
  archives: true,
  executables: false,
  other: true,
  dailyCapMB: 0,
};

export const MAX_DAILY_CAP_MB = 100_000;

const EXT: Record<Exclude<FileCategory, 'other'>, string[]> = {
  images: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif', 'avif', 'tif', 'tiff', 'ico', 'raw', 'cr2', 'nef', 'dng'],
  documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'txt', 'md', 'rtf', 'csv', 'pages', 'numbers', 'key', 'epub'],
  archives: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'iso', 'cab'],
  executables: [
    'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'pif', 'vbs', 'vbe', 'jse', 'wsf', 'wsh', 'ps1', 'psm1', 'jar', 'apk', 'aab', 'app',
    'dmg', 'pkg', 'deb', 'rpm', 'sh', 'run', 'bin', 'appimage', 'lnk', 'reg', 'dll', 'cpl', 'hta', 'msix', 'msp', 'gadget',
  ],
};

const LOOKUP = new Map<string, FileCategory>();
for (const [cat, list] of Object.entries(EXT)) for (const e of list) LOOKUP.set(e, cat as FileCategory);

export function extensionOf(filename: string): string {
  const base = String(filename || '').split(/[\\/]/).pop() || '';
  const i = base.lastIndexOf('.');
  return i > 0 && i < base.length - 1 ? base.slice(i + 1).toLowerCase() : '';
}

// Only the LAST extension counts, so "photo.jpg.exe" is an executable.
export function categoryOf(filename: string): FileCategory {
  return LOOKUP.get(extensionOf(filename)) || 'other';
}

const LABEL: Record<FileCategory, string> = {
  images: 'images',
  documents: 'documents',
  archives: 'archives',
  executables: 'programs and installers',
  other: 'this kind of file',
};

/** Merge a (possibly partial / untrusted) patch into the current rules. Unknown keys are ignored. */
export function mergeRules(current: ReceiveRules | undefined, patch: any): ReceiveRules {
  const next: ReceiveRules = { ...DEFAULT_RULES, ...(current || {}) };
  if (patch && typeof patch === 'object') {
    for (const k of ['images', 'documents', 'archives', 'executables', 'other'] as const) {
      if (typeof patch[k] === 'boolean') next[k] = patch[k];
    }
    if (patch.dailyCapMB !== undefined) {
      const n = Number(patch.dailyCapMB);
      if (Number.isFinite(n)) next.dailyCapMB = Math.max(0, Math.min(MAX_DAILY_CAP_MB, Math.round(n)));
    }
  }
  return next;
}

/** Returns an error message when this file may not be sent to a device with these rules. */
export function checkCategory(rules: ReceiveRules | undefined, filename: string): string | null {
  const r = rules || DEFAULT_RULES;
  const cat = categoryOf(filename);
  if (r[cat]) return null;
  const ext = extensionOf(filename);
  return `This device does not accept ${LABEL[cat]}${ext ? ` (.${ext})` : ''}.`;
}

// ---- daily size cap (in memory only: costs no Firestore writes; resets on restart, which only makes it more lenient) ----
const MB = 1024 * 1024;
const daily = new Map<string, number>();
const dayKey = () => new Date().toISOString().slice(0, 10);

export function dailyUsedBytes(toId: string, fromId: string): number {
  return daily.get(`${dayKey()}|${toId}|${fromId}`) || 0;
}

/** null when allowed, otherwise a message. Call addDaily() once the transfer is really accepted for processing. */
export function checkDailyCap(rules: ReceiveRules | undefined, toId: string, fromId: string, bytes: number): string | null {
  const cap = (rules || DEFAULT_RULES).dailyCapMB;
  if (!cap) return null;
  const used = dailyUsedBytes(toId, fromId);
  if (used + bytes <= cap * MB) return null;
  const left = Math.max(0, cap * MB - used);
  return `Daily limit reached: this device accepts up to ${cap} MB per day from you (${Math.floor(left / MB)} MB left today).`;
}

export function addDaily(toId: string, fromId: string, bytes: number) {
  const k = `${dayKey()}|${toId}|${fromId}`;
  daily.set(k, (daily.get(k) || 0) + Math.max(0, bytes));
}

export function sweepDaily() {
  const today = dayKey();
  for (const k of Array.from(daily.keys())) if (!k.startsWith(today)) daily.delete(k);
}
