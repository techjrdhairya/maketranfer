// Web Push: lets a closed or sleeping browser show "X sent you a file". Off unless VAPID keys are set.
// Subscriptions are secrets (the URL lets anyone push to that browser), so they are stored encrypted
// (AES-256-GCM, key derived from SESSION_SECRET), never logged, and never returned by any API.
import crypto from 'crypto';
import * as wpNs from 'web-push';
const webpush: typeof import('web-push') = (wpNs as any).default ?? (wpNs as any);

const PUB = (process.env.VAPID_PUBLIC_KEY || '').trim();
const PRIV = (process.env.VAPID_PRIVATE_KEY || '').trim();
const SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:admin@example.com').trim();
const SECRET = process.env.SESSION_SECRET || '';

export const MAX_SUBS_PER_DEVICE = 5;
let ready = false;
if (PUB && PRIV) {
  try {
    webpush.setVapidDetails(SUBJECT, PUB, PRIV);
    ready = true;
  } catch {
    console.warn('[push] VAPID keys are invalid; Web Push is off.');
  }
}
export const pushPublicKey = (): string | null => (ready ? PUB : null);

const key = () => crypto.createHash('sha256').update(`push-sub:${SECRET || 'ephemeral'}`).digest();
export function seal(sub: object): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(sub), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64url');
}
export function open(s: string): any | null {
  try {
    const b = Buffer.from(s, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
export function validSubscription(s: any): { endpoint: string; keys: { p256dh: string; auth: string } } | null {
  if (!s || typeof s !== 'object') return null;
  const { endpoint, keys } = s;
  if (typeof endpoint !== 'string' || endpoint.length > 600) return null;
  let u: URL;
  try { u = new URL(endpoint); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
  if (keys.p256dh.length > 120 || keys.auth.length > 40 || !B64URL.test(keys.p256dh) || !B64URL.test(keys.auth)) return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

// Send one push to every stored subscription. Returns the list that is still valid (410/404 are dropped).
export async function sendPush(sealed: string[], payload: { title: string; body: string; tag: string; url: string }): Promise<string[]> {
  if (!ready) return sealed;
  const keep: string[] = [];
  const body = JSON.stringify(payload);
  await Promise.all(sealed.map(async (s) => {
    const sub = open(s);
    if (!sub) return; // cannot be read any more (key changed): drop
    try {
      await webpush.sendNotification(sub, body, { TTL: 24 * 60 * 60, urgency: 'high', timeout: 8000 });
      keep.push(s);
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) return;
      keep.push(s); // temporary problem: keep it
    }
  }));
  return keep;
}
