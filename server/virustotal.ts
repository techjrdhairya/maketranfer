// Optional virus-scan hook. Off unless VIRUSTOTAL_API_KEY is set.
// Only the SHA-256 of a file is sent to VirusTotal (never the file). Verdicts are cached by hash.
import crypto from 'crypto';
import fs from 'fs';

export type Verdict = 'clean' | 'suspicious' | 'malicious' | 'unknown';

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE = 500;
const cache = new Map<string, { verdict: Verdict; at: number }>();
const calls: number[] = []; // timestamps, to respect the free API limits (4 / minute, 500 / day)

export const virusScanEnabled = () => !!process.env.VIRUSTOTAL_API_KEY;
const blockAt = () => Math.max(1, Number(process.env.VIRUSTOTAL_BLOCK_AT) || 3);

function withinLimits(): boolean {
  const now = Date.now();
  while (calls.length && calls[0] < now - 24 * 60 * 60 * 1000) calls.shift();
  if (calls.length >= 450) return false;
  if (calls.filter((t) => t > now - 60_000).length >= 4) return false;
  calls.push(now);
  return true;
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(filePath).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** Look a hash up. Never throws: any problem (no key, rate limit, network, odd reply) means "unknown". */
export async function lookupHash(sha256: string): Promise<{ verdict: Verdict; malicious: number; block: boolean }> {
  const key = process.env.VIRUSTOTAL_API_KEY;
  const unknown = { verdict: 'unknown' as Verdict, malicious: 0, block: false };
  if (!key || !/^[a-f0-9]{64}$/.test(sha256)) return unknown;

  const hit = cache.get(sha256);
  if (hit && hit.at > Date.now() - TTL_MS) return { verdict: hit.verdict, malicious: hit.verdict === 'malicious' ? blockAt() : 0, block: hit.verdict === 'malicious' };

  if (!withinLimits()) return unknown;
  try {
    const res = await fetch(`https://www.virustotal.com/api/v3/files/${sha256}`, { headers: { 'x-apikey': key }, signal: AbortSignal.timeout(8000) });
    if (res.status === 404) {
      remember(sha256, 'unknown'); // VirusTotal has never seen it
      return unknown;
    }
    if (!res.ok) return unknown;
    const stats = ((await res.json()) as any)?.data?.attributes?.last_analysis_stats || {};
    const malicious = Number(stats.malicious) || 0;
    const suspicious = Number(stats.suspicious) || 0;
    const verdict: Verdict = malicious >= blockAt() ? 'malicious' : malicious > 0 || suspicious >= 3 ? 'suspicious' : 'clean';
    remember(sha256, verdict);
    return { verdict, malicious, block: verdict === 'malicious' };
  } catch {
    return unknown;
  }
}

function remember(hash: string, verdict: Verdict) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(hash, { verdict, at: Date.now() });
}
