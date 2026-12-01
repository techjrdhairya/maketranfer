// Verifies a Firebase ID token with the Identity Toolkit REST API (accounts:lookup), so no Admin SDK is needed.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export interface VerifiedUser {
  uid: string;
  email?: string;
}

let apiKey: string | null | undefined;
function getApiKey(): string | null {
  if (apiKey !== undefined) return apiKey;
  apiKey = process.env.FIREBASE_API_KEY || null;
  if (!apiKey) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firebase-applet-config.json'), 'utf-8'));
      apiKey = cfg.apiKey || null;
    } catch {
      apiKey = null;
    }
  }
  return apiKey;
}

const cache = new Map<string, { user: VerifiedUser; until: number }>();

/** Returns the signed-in user, or null for a missing / invalid / expired token. Positive results are cached for 5 minutes. */
export async function verifyIdToken(idToken: unknown): Promise<VerifiedUser | null> {
  if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 4096) return null;
  const key = getApiKey();
  if (!key) return null;
  const h = crypto.createHash('sha256').update(idToken).digest('hex');
  const hit = cache.get(h);
  if (hit && hit.until > Date.now()) return hit.user;
  try {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const u = ((await res.json()) as any)?.users?.[0];
    if (!u?.localId || u.disabled) return null;
    const user: VerifiedUser = { uid: String(u.localId), email: typeof u.email === 'string' ? u.email : undefined };
    if (cache.size > 500) cache.clear();
    cache.set(h, { user, until: Date.now() + 5 * 60 * 1000 });
    return user;
  } catch {
    return null;
  }
}
