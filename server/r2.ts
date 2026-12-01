// Cloudflare R2 (S3 compatible) helper. Hand-written AWS Signature V4 query-string signing, so no SDK is needed.
// The server hands out short-lived presigned PUT / GET URLs; file bytes never pass through this server.
import crypto from 'crypto';

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint?: string; // override (tests / custom domains); default https://<account>.r2.cloudflarestorage.com
  region?: string; // R2 uses "auto"
}

const sha256hex = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key: string | Buffer, data: string) => crypto.createHmac('sha256', key).update(data).digest();

// RFC 3986 encoding as required by SigV4 ("/" is kept only in the path)
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (p: string) => p.split('/').map(enc).join('/');

export interface PresignInput {
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  host: string; // e.g. "<account>.r2.cloudflarestorage.com"
  path: string; // "/bucket/key" (already the URL path, unencoded)
  query?: Record<string, string>;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  expires: number; // seconds
  now?: Date;
}

/** Returns the query string (without "?") of a presigned URL. Exported for the unit test with AWS's published example. */
export function presignQuery(i: PresignInput): string {
  const service = i.service || 's3';
  const now = i.now || new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20130524T000000Z
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${i.region}/${service}/aws4_request`;
  const params: Record<string, string> = {
    ...(i.query || {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${i.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(i.expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k])}`)
    .join('&');
  const canonicalRequest = [i.method, encPath(i.path), canonicalQuery, `host:${i.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + i.secretAccessKey, date);
  const kRegion = hmac(kDate, i.region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export class R2Client {
  readonly bucket: string;
  private host: string;
  private base: string;
  private cfg: Required<Pick<R2Config, 'accessKeyId' | 'secretAccessKey'>> & { region: string };

  constructor(c: R2Config) {
    this.bucket = c.bucket;
    this.base = (c.endpoint || `https://${c.accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
    this.host = new URL(this.base).host;
    this.cfg = { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, region: c.region || 'auto' };
  }

  private url(method: 'GET' | 'PUT' | 'HEAD' | 'DELETE', key: string, expires: number, query: Record<string, string> = {}): string {
    const path = `/${this.bucket}/${key}`;
    const q = presignQuery({ method, host: this.host, path, query, region: this.cfg.region, expires, accessKeyId: this.cfg.accessKeyId, secretAccessKey: this.cfg.secretAccessKey });
    return `${this.base}${encPath(path)}?${q}`;
  }

  presignPut(key: string, expiresSec = 3600) {
    return this.url('PUT', key, expiresSec);
  }

  presignGet(key: string, filename: string, expiresSec = 600) {
    const safe = filename.replace(/[\r\n"\\]/g, '_').slice(0, 200) || 'download';
    const disp = `attachment; filename="${safe.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${enc(safe)}`;
    return this.url('GET', key, expiresSec, { 'response-content-disposition': disp, 'response-content-type': 'application/octet-stream' });
  }

  /** Size in bytes, or null when the object does not exist. */
  async head(key: string): Promise<number | null> {
    const res = await fetch(this.url('HEAD', key, 60), { method: 'HEAD' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`R2 HEAD failed (${res.status})`);
    return Number(res.headers.get('content-length') || 0);
  }

  async delete(key: string): Promise<void> {
    const res = await fetch(this.url('DELETE', key, 60), { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE failed (${res.status})`);
  }
}

export function r2FromEnv(env: NodeJS.ProcessEnv = process.env): R2Client | null {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = env;
  // R2_ACCOUNT_ID is only needed to build the default Cloudflare endpoint; with a custom R2_ENDPOINT
  // (e.g. Backblaze B2: https://s3.us-east-005.backblazeb2.com) set R2_REGION to the provider's region.
  if ((!R2_ACCOUNT_ID && !env.R2_ENDPOINT) || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
  return new R2Client({ accountId: R2_ACCOUNT_ID || 'custom', region: env.R2_REGION || undefined, accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY, bucket: R2_BUCKET, endpoint: env.R2_ENDPOINT || undefined });
}
