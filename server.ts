import express, { type Request, type Response } from 'express';
import path from 'path';
import fs from 'fs';
import dns from 'dns';
import http2 from 'http2';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import archiver from 'archiver';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Cached real IP address for web.archive.org (default fallback: 207.241.237.3)
let cachedWaybackIp = '207.241.237.3';
async function getWaybackIp(): Promise<string> {
  try {
    const res = await dns.promises.lookup('web.archive.org');
    if (res?.address) {
      cachedWaybackIp = res.address;
    }
  } catch {}
  return cachedWaybackIp;
}
getWaybackIp();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Base download directory for job files
const DOWNLOADS_BASE_DIR = path.join(__dirname, 'downloads');
if (!fs.existsSync(DOWNLOADS_BASE_DIR)) {
  fs.mkdirSync(DOWNLOADS_BASE_DIR, { recursive: true });
}

// Realistic Chrome headers sent over HTTP/2 to satisfy Wayback Machine's anti-bot checks (avoids 429 N15 & H2 blocks)
const WAYBACK_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Build Chrome subresource Fetch Metadata headers (image/style/script/font/empty + same-origin + Referer).
// Wayback's anti-bot limiter tightly caps top-level `navigate/document` requests (`why=H2`), while allowing
// normal page subresource loads (`sec-fetch-site: same-origin` with Referer) at much higher volume.
function buildWaybackH2Headers(targetUrl: string, refererUrl?: string): Record<string, string> {
  const lower = targetUrl.toLowerCase();
  let dest = 'empty';
  let mode = 'cors';
  let accept = '*/*';

  if (/\.(png|jpe?g|gif|svg|webp|ico|bmp|avif)(\?|$)/.test(lower)) {
    dest = 'image';
    mode = 'no-cors';
    accept = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
  } else if (/\.css(\?|$)/.test(lower)) {
    dest = 'style';
    mode = 'no-cors';
    accept = 'text/css,*/*;q=0.1';
  } else if (/\.m?js(\?|$)/.test(lower)) {
    dest = 'script';
    mode = 'no-cors';
    accept = '*/*';
  } else if (/\.(woff2?|ttf|otf|eot)(\?|$)/.test(lower)) {
    dest = 'font';
    mode = 'cors';
    accept = '*/*';
  } else if (/\.(mp4|webm|ogv)(\?|$)/.test(lower)) {
    dest = 'video';
    mode = 'no-cors';
    accept = '*/*';
  } else if (/\.(mp3|ogg|wav|m4a)(\?|$)/.test(lower)) {
    dest = 'audio';
    mode = 'no-cors';
    accept = '*/*';
  }

  const headers: Record<string, string> = {
    'user-agent': WAYBACK_USER_AGENT,
    'accept': accept,
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': dest,
    'sec-fetch-mode': mode,
    'sec-fetch-site': 'same-origin',
  };

  if (refererUrl) {
    headers['referer'] = refererUrl;
  }

  return headers;
}

const WAYBACK_API_HEADERS: Record<string, string> = {
  'User-Agent': WAYBACK_USER_AGENT,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Pooled HTTP/2 sessions & sticky cookie jar per origin (preserves wb-p-SERVER affinity like a real Chrome session)
const h2Sessions = new Map<string, http2.ClientHttp2Session>();
const h2CookieJars = new Map<string, Map<string, string>>();

function storeOriginCookies(origin: string, setCookieHeader: string | string[] | undefined) {
  if (!setCookieHeader) return;
  let jar = h2CookieJars.get(origin);
  if (!jar) {
    jar = new Map<string, string>();
    h2CookieJars.set(origin, jar);
  }
  const items = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of items) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) jar.set(name, value);
    }
  }
}

function getOriginCookieHeader(origin: string): string {
  const jar = h2CookieJars.get(origin);
  if (!jar || jar.size === 0) return '';
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function getH2Session(origin: string): http2.ClientHttp2Session {
  const existing = h2Sessions.get(origin);
  if (existing && !existing.closed && !existing.destroyed) {
    return existing;
  }

  const session = http2.connect(origin);
  session.setTimeout(60000, () => {
    try {
      session.close();
    } catch {}
    if (h2Sessions.get(origin) === session) {
      h2Sessions.delete(origin);
    }
  });

  const cleanup = () => {
    if (h2Sessions.get(origin) === session) {
      h2Sessions.delete(origin);
    }
  };
  session.on('close', cleanup);
  session.on('goaway', cleanup);
  session.on('error', cleanup);
  session.on('frameError', cleanup);

  h2Sessions.set(origin, session);
  return session;
}

interface H2FetchResult {
  status: number;
  headers: Record<string, string>;
  buffer: Buffer;
  finalUrl: string;
}

function singleH2Request(
  urlObj: URL,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<{ status: number; headers: Record<string, string>; buffer: Buffer }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, result?: { status: number; headers: Record<string, string>; buffer: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else if (result) resolve(result);
    };

    const session = getH2Session(urlObj.origin);
    const cookieHeader = getOriginCookieHeader(urlObj.origin);
    const req = session.request({
      ':method': 'GET',
      ':path': `${urlObj.pathname}${urlObj.search}`,
      ...headers,
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    });

    const timer = setTimeout(() => {
      try {
        req.close();
      } catch {}
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'TimeoutError';
      finish(timeoutErr);
    }, timeoutMs);

    let status = 0;
    const resHeaders: Record<string, string> = {};
    const chunks: Buffer[] = [];

    req.on('response', (incomingHeaders) => {
      status = Number(incomingHeaders[':status'] || 0);
      storeOriginCookies(urlObj.origin, incomingHeaders['set-cookie']);
      for (const [k, v] of Object.entries(incomingHeaders)) {
        if (k.startsWith(':') || v === undefined) continue;
        resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
    });

    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    req.on('end', () => {
      let buffer = Buffer.concat(chunks);
      const encoding = (resHeaders['content-encoding'] || '').toLowerCase().trim();
      if (buffer.length > 0 && encoding) {
        try {
          if (encoding === 'gzip' || encoding === 'x-gzip') {
            buffer = zlib.gunzipSync(buffer);
          } else if (encoding === 'br') {
            buffer = zlib.brotliDecompressSync(buffer);
          } else if (encoding === 'deflate') {
            buffer = zlib.inflateSync(buffer);
          }
        } catch {
          // Keep original bytes if archived response had a mismatched content-encoding header
        }
      }
      finish(null, { status, headers: resHeaders, buffer });
    });

    req.on('error', (err) => {
      finish(err);
    });

    req.end();
  });
}

async function waybackHttp2Fetch(
  urlStr: string,
  timeoutMs = 30000,
  refererUrl?: string,
  maxRedirects = 8
): Promise<H2FetchResult> {
  let currentUrl = urlStr;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const urlObj = new URL(currentUrl);
    const reqHeaders = buildWaybackH2Headers(currentUrl, refererUrl);
    let res: { status: number; headers: Record<string, string>; buffer: Buffer };

    if (urlObj.protocol === 'https:') {
      try {
        res = await singleH2Request(urlObj, reqHeaders, timeoutMs);
      } catch (err: any) {
        // Retry once on a fresh HTTP/2 session if a pooled socket closed mid-request
        if (err?.name !== 'TimeoutError') {
          const stale = h2Sessions.get(urlObj.origin);
          if (stale) {
            try { stale.destroy(); } catch {}
            h2Sessions.delete(urlObj.origin);
          }
          res = await singleH2Request(urlObj, reqHeaders, timeoutMs);
        } else {
          throw err;
        }
      }
    } else {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), timeoutMs);
      const cookieHeader = getOriginCookieHeader(urlObj.origin);
      const fetchResp = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { ...reqHeaders, ...(cookieHeader ? { cookie: cookieHeader } : {}) },
      });
      clearTimeout(tid);
      const hdrs: Record<string, string> = {};
      fetchResp.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      res = {
        status: fetchResp.status,
        headers: hdrs,
        buffer: Buffer.from(await fetchResp.arrayBuffer()),
      };
    }

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers['location']) {
      currentUrl = new URL(res.headers['location'], currentUrl).toString();
      continue;
    }

    return {
      status: res.status,
      headers: res.headers,
      buffer: res.buffer,
      finalUrl: currentUrl,
    };
  }

  throw new Error('Too many redirects while fetching archived asset');
}

export interface DownloadFile {
  id: string;
  originalUrl: string;
  waybackUrl: string;
  relativePath: string;
  status: 'pending' | 'downloading' | 'success' | 'not_found' | 'error';
  size: number;
  mimeType: string;
  error?: string;
  statusCode?: number;
  retryCount: number;
}

export interface JobConfig {
  domain: string;
  timestamp: string;
  delayMs: number;
  maxRetries: number;
  excludeHtml: boolean;
  strictAssetsOnly: boolean;
}

export interface JobProgress {
  total: number;
  processed: number;
  success: number;
  notFound: number;
  failed: number;
  totalBytes: number;
  percent: number;
  currentItemIndex: number;
  currentUrl?: string;
}

export interface JobState {
  id: string;
  createdAt: string;
  status: 'queued' | 'running' | 'paused' | 'completed' | 'cancelled' | 'failed';
  config: JobConfig;
  progress: JobProgress;
  files: DownloadFile[];
  logs: Array<{ timestamp: string; message: string; level?: 'info' | 'warn' | 'error' }>;
}

// In-memory store for jobs
const jobs = new Map<string, JobState>();
const activeJobProcessors = new Set<string>();

// Helper to sanitize domain
function sanitizeDomain(input: string): string {
  let cleaned = input.trim();
  cleaned = cleaned.replace(/^https?:\/\//i, '');
  cleaned = cleaned.replace(/[\/\\?#].*$/, '');
  return cleaned;
}

// Helper to format timestamp (14 digits: YYYYMMDDhhmmss)
function formatTimestamp(ts?: string): string {
  if (!ts || !ts.trim()) {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  }
  const digits = ts.replace(/\D/g, '');
  if (digits.length >= 14) {
    return digits.slice(0, 14);
  }
  return digits.padEnd(14, '0');
}

// Helper to compute local relative path for an original URL
function computeRelativePath(rawUrl: string, targetDomain: string): string {
  try {
    const urlObj = new URL(rawUrl);
    let pathname = decodeURIComponent(urlObj.pathname);
    if (!pathname || pathname === '/' || pathname.endsWith('/')) {
      pathname = (pathname.endsWith('/') ? pathname : pathname + '/') + 'index.html';
    }
    pathname = pathname.replace(/^\/+/, '');

    const isSameHost =
      !targetDomain ||
      urlObj.hostname.toLowerCase() === targetDomain.toLowerCase() ||
      urlObj.hostname.toLowerCase().endsWith('.' + targetDomain.toLowerCase());

    let finalPath = isSameHost ? pathname : `${urlObj.hostname}/${pathname}`;

    // Sanitize invalid path chars
    finalPath = finalPath.replace(/[<>:"|?*]/g, '_');
    finalPath = path.normalize(finalPath).replace(/^(\.\.[\/\\])+/, '');
    return finalPath || 'asset.bin';
  } catch {
    const stripped = rawUrl.replace(/^https?:\/\//i, '').replace(/[<>:"|?*]/g, '_');
    return path.normalize(stripped).replace(/^(\.\.[\/\\])+/, '') || 'asset.bin';
  }
}

// Helper to generate ordered candidate URLs, prioritizing a known-working protocol/www pattern for the domain
interface HostVariantPreference {
  protocol: string;
  hasWww: boolean;
}

function getBaseHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

function buildCandidateUrls(
  urlStr: string,
  hostPreferences: Map<string, HostVariantPreference>
): string[] {
  const candidates: string[] = [];
  const addUnique = (u: string) => {
    if (!candidates.includes(u)) candidates.push(u);
  };

  try {
    const urlObj = new URL(urlStr);
    const baseHost = getBaseHost(urlObj.hostname);
    const pref = hostPreferences.get(baseHost);

    // If a previous file on this domain already succeeded with a specific protocol/www, try that FIRST
    if (pref) {
      const preferred = new URL(urlStr);
      preferred.protocol = pref.protocol;
      preferred.hostname = pref.hasWww ? `www.${baseHost}` : baseHost;
      addUnique(preferred.toString());
    }

    addUnique(urlStr);

    const isHttps = urlObj.protocol === 'https:';
    const altProto = isHttps ? 'http:' : 'https:';
    const hasWww = urlObj.hostname.toLowerCase().startsWith('www.');
    const altHost = hasWww ? baseHost : `www.${baseHost}`;

    // 1. Same host, alternative protocol
    const u1 = new URL(urlStr);
    u1.protocol = altProto;
    addUnique(u1.toString());

    // 2. Toggled www
    const u2 = new URL(urlStr);
    u2.hostname = altHost;
    addUnique(u2.toString());

    // 3. Toggled www + alternative protocol
    const u3 = new URL(urlStr);
    u3.protocol = altProto;
    u3.hostname = altHost;
    addUnique(u3.toString());
  } catch {
    addUnique(urlStr);
  }

  return candidates;
}

// Helper to deduce MIME type
function determineMimeType(filePath: string, headerType?: string | null): string {
  if (headerType) {
    const cleanHeader = headerType.split(';')[0].trim().toLowerCase();
    if (cleanHeader && cleanHeader !== 'application/octet-stream' && cleanHeader !== 'text/plain') {
      return cleanHeader;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.css': return 'text/css';
    case '.js':
    case '.mjs': return 'application/javascript';
    case '.json': return 'application/json';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.svg': return 'image/svg+xml';
    case '.webp': return 'image/webp';
    case '.ico': return 'image/x-icon';
    case '.woff': return 'font/woff';
    case '.woff2': return 'font/woff2';
    case '.ttf': return 'font/ttf';
    case '.otf': return 'font/otf';
    case '.eot': return 'application/vnd.ms-fontobject';
    case '.html':
    case '.htm': return 'text/html';
    case '.txt': return 'text/plain';
    case '.xml': return 'application/xml';
    case '.pdf': return 'application/pdf';
    case '.mp4': return 'video/mp4';
    case '.mp3': return 'audio/mpeg';
    case '.wasm': return 'application/wasm';
    default: return headerType ? headerType.split(';')[0].trim() : 'application/octet-stream';
  }
}

// Comprehensive static asset extensions supported by CatHub
const ASSET_EXTENSIONS = new Set([
  'css', 'js', 'mjs', 'json', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp',
  'ico', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp4', 'mp3', 'webm', 'ogg',
  'wav', 'pdf', 'xml', 'txt', 'map', 'wasm', 'zip', 'gz', 'tar', 'tgz',
  'rar', '7z', 'swf'
]);

// Filter assets based on options
function isUrlAllowed(urlStr: string, excludeHtml: boolean, strictAssetsOnly: boolean): boolean {
  try {
    const urlObj = new URL(urlStr);
    const pathname = urlObj.pathname.toLowerCase();

    if (excludeHtml && (
      pathname.endsWith('.html') || pathname.endsWith('.htm') ||
      pathname.endsWith('.xhtml') || pathname.endsWith('.shtml') ||
      pathname === '/' || pathname === ''
    )) {
      return false;
    }

    if (strictAssetsOnly) {
      const parts = pathname.replace(/^\/+/, '').split('/');
      const filename = parts.pop() || '';
      if (!filename.includes('.')) return false;
      const ext = filename.split('.').pop() || '';
      if (!ext || ['html', 'htm', 'xhtml', 'shtml', 'php'].includes(ext) || !ASSET_EXTENSIONS.has(ext)) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

// Robust URL input parser handling JSON arrays, quoted strings, trailing commas, brackets, and domain matching
function parseInputUrls(
  rawInput: any,
  cleanDomain: string,
  excludeHtml: boolean,
  strictAssetsOnly: boolean
): string[] {
  let items: string[] = [];

  // 1. Try parsing JSON array directly if rawInput is a JSON string
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          items = parsed.map(s => String(s));
        }
      } catch {
        // Fall back to line splitting if JSON parse fails
      }
    }
  }

  // 2. If not parsed as JSON array, split by lines or use array directly
  if (items.length === 0) {
    if (Array.isArray(rawInput)) {
      items = rawInput.map(s => String(s));
    } else if (typeof rawInput === 'string') {
      items = rawInput.split(/[\r\n]+/);
    }
  }

  const domainMatchedUrls: string[] = [];
  const allValidUrls: string[] = [];
  const seenDomain = new Set<string>();
  const seenAll = new Set<string>();

  for (const rawLine of items) {
    let cleaned = rawLine.trim();

    // Strip surrounding brackets, quotes (single, double, backtick), commas, semicolons
    cleaned = cleaned.replace(/^[\[\{\(\s"'`]+|[\]\}\),\s"'`;]+$/g, '').trim();

    if (!cleaned || cleaned === '[' || cleaned === ']' || cleaned === '{' || cleaned === '}') {
      continue;
    }

    // Ignore non-web schemes
    if (/^(?:chrome-extension|moz-extension|edge-extension|mailto|tel|javascript|data|blob|file|about):/i.test(cleaned)) {
      continue;
    }
    if (/https?:\/\/[0-9]+\/(?:tel|mailto):/i.test(cleaned)) {
      continue;
    }

    // Unwrap Wayback URLs if user pasted full archive.org URLs
    const waybackMatch = cleaned.match(/https?:\/\/(?:web\.archive\.org|web-static\.archive\.org)\/web\/(?:\d+)(?:[a-z_0-9]*)\/(https?:\/\/.+)/i);
    if (waybackMatch) {
      cleaned = waybackMatch[1];
    }

    let resolved = cleaned;
    if (resolved.startsWith('//')) {
      resolved = 'https:' + resolved;
    } else if (resolved.startsWith('/')) {
      resolved = `https://${cleanDomain || 'domain.com'}${resolved}`;
    } else if (!resolved.startsWith('http://') && !resolved.startsWith('https://')) {
      if (cleanDomain && resolved.startsWith(cleanDomain)) {
        resolved = `https://${resolved}`;
      } else {
        resolved = `https://${cleanDomain || 'domain.com'}/${resolved}`;
      }
    }

    try {
      const urlObj = new URL(resolved);
      if (!isUrlAllowed(resolved, excludeHtml, strictAssetsOnly)) {
        continue;
      }

      if (!seenAll.has(resolved)) {
        seenAll.add(resolved);
        allValidUrls.push(resolved);
      }

      const hostname = urlObj.hostname.toLowerCase();
      const target = (cleanDomain || '').toLowerCase();
      const isDomainMatch = !target ||
        hostname === target ||
        hostname.endsWith('.' + target) ||
        target.endsWith('.' + hostname) ||
        hostname.includes(target) ||
        resolved.toLowerCase().includes(target);

      if (isDomainMatch && !seenDomain.has(resolved)) {
        seenDomain.add(resolved);
        domainMatchedUrls.push(resolved);
      }
    } catch {}
  }

  // Prioritize domain-matched URLs if target domain was provided and matched
  return domainMatchedUrls.length > 0 ? domainMatchedUrls : allValidUrls;
}

// Discovery Route: GET /api/wayback/discover
app.get('/api/wayback/discover', async (req: Request, res: Response) => {
  const rawDomain = (req.query.domain as string) || '';
  const excludeHtml = req.query.excludeHtml === 'true';

  const cleanDomain = sanitizeDomain(rawDomain);
  if (!cleanDomain) {
    return res.status(400).json({ error: 'Please enter a target domain first' });
  }

  try {
    let latestTimestamp = formatTimestamp();

    // 1. Fetch closest snapshot from Wayback Availability API
    try {
      const availResp = await fetch(
        `https://archive.org/wayback/available?url=${encodeURIComponent(cleanDomain)}`,
        {
          headers: WAYBACK_API_HEADERS,
          signal: AbortSignal.timeout(7000),
        }
      );
      if (availResp.ok) {
        const availData = (await availResp.json()) as any;
        if (availData?.archived_snapshots?.closest?.available && availData?.archived_snapshots?.closest?.timestamp) {
          latestTimestamp = availData.archived_snapshots.closest.timestamp;
        }
      }
    } catch (err) {
      console.warn('Wayback available check fallback:', err);
    }

    const discoveredUrls: Array<{ originalUrl: string }> = [];
    const seenUrls = new Set<string>();

    // 2. Query Wayback CDX API for known assets
    try {
      const cdxUrl = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(cleanDomain)}/*&output=json&fl=original,timestamp,mimetype,statuscode&limit=150&collapse=urlkey`;
      const cdxResp = await fetch(cdxUrl, {
        headers: WAYBACK_API_HEADERS,
        signal: AbortSignal.timeout(8000),
      });

      if (cdxResp.ok) {
        const text = await cdxResp.text();
        if (text.startsWith('[')) {
          const rows: string[][] = JSON.parse(text);
          if (rows.length > 1) {
            for (let i = 1; i < rows.length; i++) {
              const [origUrl, , mimeType, statusCode] = rows[i];
              if (!origUrl || seenUrls.has(origUrl)) continue;
              if (statusCode && statusCode !== '200') continue;

              if (excludeHtml && (mimeType?.includes('text/html') || origUrl.toLowerCase().endsWith('.html') || origUrl.toLowerCase().endsWith('.htm'))) {
                continue;
              }

              seenUrls.add(origUrl);
              discoveredUrls.push({ originalUrl: origUrl });
              if (discoveredUrls.length >= 80) break;
            }
          }
        }
      }
    } catch (cdxErr) {
      console.warn('CDX query unavailable or timed out, trying page crawl fallback:', cdxErr);
    }

    // 3. Fallback: If CDX query returned no assets, fetch snapshot HTML and scrape asset URLs
    if (discoveredUrls.length === 0) {
      try {
        const snapPageUrl = `https://web.archive.org/web/${latestTimestamp}id_/http://${cleanDomain}/`;
        const snapReferer = `https://web.archive.org/web/${latestTimestamp}/http://${cleanDomain}/`;
        const snapResp = await waybackHttp2Fetch(snapPageUrl, 12000, snapReferer);

        if (snapResp.status === 200) {
          const html = snapResp.buffer.toString('utf-8');
          const assetRegex = /(?:href|src)=["']([^"'#\s>]+)["']/gi;
          let match: RegExpExecArray | null;

          while ((match = assetRegex.exec(html)) !== null) {
            const rawRef = match[1];
            if (rawRef.startsWith('data:') || rawRef.startsWith('javascript:') || rawRef.startsWith('mailto:')) {
              continue;
            }

            try {
              let resolvedUrl: string;
              if (rawRef.startsWith('http://') || rawRef.startsWith('https://')) {
                resolvedUrl = rawRef;
              } else if (rawRef.startsWith('//')) {
                resolvedUrl = `https:${rawRef}`;
              } else if (rawRef.startsWith('/')) {
                resolvedUrl = `https://${cleanDomain}${rawRef}`;
              } else {
                resolvedUrl = `https://${cleanDomain}/${rawRef}`;
              }

              const pathname = new URL(resolvedUrl).pathname.toLowerCase();
              if (excludeHtml && (pathname.endsWith('.html') || pathname.endsWith('.htm') || pathname === '/')) {
                continue;
              }

              const assetExtensions = [
                '.css', '.js', '.mjs', '.png', '.jpg', '.jpeg', '.gif', '.svg',
                '.webp', '.ico', '.woff', '.woff2', '.ttf', '.json'
              ];
              if (assetExtensions.some(ext => pathname.endsWith(ext)) && !seenUrls.has(resolvedUrl)) {
                seenUrls.add(resolvedUrl);
                discoveredUrls.push({ originalUrl: resolvedUrl });
                if (discoveredUrls.length >= 60) break;
              }
            } catch {}
          }
        }
      } catch (crawlErr) {
        console.warn('Scraping snapshot HTML failed:', crawlErr);
      }
    }

    // Common standard fallback assets if still empty
    if (discoveredUrls.length === 0) {
      const standardAssets = [
        `https://${cleanDomain}/favicon.ico`,
        `https://${cleanDomain}/robots.txt`,
        `https://${cleanDomain}/assets/css/style.css`,
        `https://${cleanDomain}/assets/js/main.js`,
        `https://${cleanDomain}/images/logo.png`,
      ];
      for (const asset of standardAssets) {
        if (!seenUrls.has(asset)) {
          seenUrls.add(asset);
          discoveredUrls.push({ originalUrl: asset });
        }
      }
    }

    return res.json({
      latestSnapshot: { timestamp: latestTimestamp },
      discoveredUrls,
    });
  } catch (err: any) {
    console.error('Discover error:', err);
    return res.status(500).json({ error: err.message || 'Failed to query Wayback Machine' });
  }
});

// Create Job Route: POST /api/jobs
app.post('/api/jobs', (req: Request, res: Response) => {
  const {
    domain,
    timestamp,
    rawUrlsText,
    urls,
    delayMs = 800,
    maxRetries = 3,
    excludeHtml = true,
    strictAssetsOnly = true,
  } = req.body;

  const cleanDomain = sanitizeDomain(domain || '');
  const cleanTimestamp = formatTimestamp(timestamp);

  let parsedUrls = parseInputUrls(
    urls || rawUrlsText,
    cleanDomain,
    Boolean(excludeHtml),
    Boolean(strictAssetsOnly)
  );

  // Fall back to non-strict asset check if strict filtering yielded 0 items
  if (parsedUrls.length === 0 && Boolean(strictAssetsOnly)) {
    parsedUrls = parseInputUrls(
      urls || rawUrlsText,
      cleanDomain,
      Boolean(excludeHtml),
      false
    );
  }

  if (parsedUrls.length === 0) {
    return res.status(400).json({ error: 'Please enter at least one valid URL to download.' });
  }

  const jobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const jobDir = path.join(DOWNLOADS_BASE_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  const files: DownloadFile[] = parsedUrls.map((urlStr, index) => {
    const relPath = computeRelativePath(urlStr, cleanDomain);
    return {
      id: `file_${index + 1}_${Math.random().toString(36).substring(2, 6)}`,
      originalUrl: urlStr,
      waybackUrl: `https://web.archive.org/web/${cleanTimestamp}id_/${urlStr}`,
      relativePath: relPath,
      status: 'pending',
      size: 0,
      mimeType: determineMimeType(relPath),
      retryCount: 0,
    };
  });

  const jobState: JobState = {
    id: jobId,
    createdAt: new Date().toISOString(),
    status: 'running',
    config: {
      domain: cleanDomain,
      timestamp: cleanTimestamp,
      delayMs: Math.max(50, Number(delayMs) || 800),
      maxRetries: Number(maxRetries) || 3,
      excludeHtml: Boolean(excludeHtml),
      strictAssetsOnly: Boolean(strictAssetsOnly),
    },
    progress: {
      total: files.length,
      processed: 0,
      success: 0,
      notFound: 0,
      failed: 0,
      totalBytes: 0,
      percent: 0,
      currentItemIndex: 0,
    },
    files,
    logs: [
      {
        timestamp: new Date().toISOString(),
        message: `Job initialized with ${files.length} URLs for domain ${cleanDomain} @ ${cleanTimestamp}`,
        level: 'info',
      },
    ],
  };

  jobs.set(jobId, jobState);

  // Trigger download loop in background
  processJob(jobId);

  return res.json({
    jobId,
    totalUrls: files.length,
  });
});

// Get Job Status: GET /api/jobs/:id
app.get('/api/jobs/:id', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  return res.json(job);
});

// Pause Job: POST /api/jobs/:id/pause
app.post('/api/jobs/:id/pause', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status === 'running') {
    job.status = 'paused';
    job.logs.push({
      timestamp: new Date().toISOString(),
      message: 'Download job paused by user',
      level: 'info',
    });
  }
  return res.json({ success: true, status: job.status });
});

// Resume Job: POST /api/jobs/:id/resume
app.post('/api/jobs/:id/resume', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status === 'paused') {
    job.status = 'running';
    job.logs.push({
      timestamp: new Date().toISOString(),
      message: 'Download job resumed',
      level: 'info',
    });
    if (jobCcMeta.has(job.id)) {
      processCommonCrawlJob(job.id);
    } else {
      processJob(job.id);
    }
  }
  return res.json({ success: true, status: job.status });
});

// Cancel Job: POST /api/jobs/:id/cancel
app.post('/api/jobs/:id/cancel', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  job.status = 'cancelled';
  job.logs.push({
    timestamp: new Date().toISOString(),
    message: 'Download job cancelled by user',
    level: 'warn',
  });
  return res.json({ success: true, status: job.status });
});

// Retry Files: POST /api/jobs/:id/retry-files
app.post('/api/jobs/:id/retry-files', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  const { fileIds } = req.body;
  if (!Array.isArray(fileIds) || fileIds.length === 0) {
    return res.status(400).json({ error: 'No files provided to retry' });
  }

  const fileIdSet = new Set(fileIds);
  let retriedCount = 0;

  for (const file of job.files) {
    if (fileIdSet.has(file.id)) {
      if (file.status === 'error') {
        job.progress.failed = Math.max(0, job.progress.failed - 1);
      } else if (file.status === 'not_found') {
        job.progress.notFound = Math.max(0, job.progress.notFound - 1);
      }
      file.status = 'pending';
      file.error = undefined;
      file.statusCode = undefined;
      file.retryCount = 0;
      retriedCount++;
    }
  }

  job.progress.processed = job.progress.success + job.progress.notFound + job.progress.failed;
  job.progress.percent = job.progress.total > 0
    ? Math.round((job.progress.processed / job.progress.total) * 100)
    : 0;

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'paused') {
    job.status = 'running';
  }

  job.logs.push({
    timestamp: new Date().toISOString(),
    message: `Restarted download for ${retriedCount} selected file(s)`,
    level: 'info',
  });

  if (jobCcMeta.has(job.id)) {
    processCommonCrawlJob(job.id);
  } else {
    processJob(job.id);
  }

  return res.json({ success: true, retriedCount });
});

// Single File Download / Preview: GET /api/jobs/:id/file
app.get('/api/jobs/:id/file', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  const relPath = req.query.path as string;
  const isDownload = req.query.download === '1';

  if (!relPath) {
    return res.status(400).json({ error: 'Missing path parameter' });
  }

  // Prevent directory traversal attacks
  const safeRelPath = path.normalize(relPath).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(DOWNLOADS_BASE_DIR, job.id, safeRelPath);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found on disk' });
  }

  const mimeType = determineMimeType(safeRelPath);
  res.setHeader('Content-Type', mimeType);

  if (isDownload) {
    const filename = path.basename(safeRelPath);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }

  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
});

// Zip Export: GET /api/jobs/:id/zip
app.get('/api/jobs/:id/zip', (req: Request, res: Response) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  const successFiles = job.files.filter(f => f.status === 'success');
  if (successFiles.length === 0) {
    return res.status(400).json({ error: 'No successfully downloaded files to package.' });
  }

  const zipFilename = `${job.config.domain || 'cathub'}-${job.config.timestamp || 'archive'}-assets.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);

  const archive = archiver('zip', { zlib: { level: 9 } });

  archive.on('error', (err) => {
    console.error('Archive error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error generating ZIP archive' });
    }
  });

  archive.pipe(res);

  const jobDir = path.join(DOWNLOADS_BASE_DIR, job.id);
  for (const file of successFiles) {
    const localFilePath = path.join(jobDir, file.relativePath);
    if (fs.existsSync(localFilePath)) {
      archive.file(localFilePath, { name: path.join('cat', file.relativePath) });
    }
  }

  archive.finalize();
});

// Background Download Processor
async function processJob(jobId: string) {
  if (activeJobProcessors.has(jobId)) return;
  activeJobProcessors.add(jobId);

  try {
    const job = jobs.get(jobId);
    if (!job || job.status !== 'running') return;

    const jobDir = path.join(DOWNLOADS_BASE_DIR, jobId);
    const hostPreferences = new Map<string, HostVariantPreference>();
    // Adaptive pacing: starts at user's delayMs (at least 1000ms) and slows down slightly if Wayback throttles
    let effectiveDelayMs = Math.max(1000, job.config.delayMs || 1000);

    const sleepWithJitter = async (baseMs: number) => {
      const jitter = Math.floor(Math.random() * 350) + 100;
      const totalMs = baseMs + jitter;
      const start = Date.now();
      while (Date.now() - start < totalMs && job.status === 'running') {
        await new Promise(r => setTimeout(r, Math.min(250, totalMs - (Date.now() - start))));
      }
    };

    while (job.status === 'running') {
      const nextPendingIndex = job.files.findIndex(f => f.status === 'pending');
      if (nextPendingIndex === -1) break;

      const file = job.files[nextPendingIndex];
      file.status = 'downloading';
      job.progress.currentItemIndex = nextPendingIndex;
      job.progress.currentUrl = file.originalUrl;

      let success = false;
      let lastError = '';
      let lastStatusCode = 0;
      let retryAfterSecs: number | null = null;

      const candidateUrls = buildCandidateUrls(file.originalUrl, hostPreferences);

      for (let attempt = 0; attempt <= job.config.maxRetries; attempt++) {
        if (job.status !== 'running') break;

        file.retryCount = attempt;

        let shouldRetryAttempt = false;
        retryAfterSecs = null;

        for (let cIdx = 0; cIdx < candidateUrls.length; cIdx++) {
          const candidateUrl = candidateUrls[cIdx];
          if (job.status !== 'running') break;

          // Pace fallback requests so 404 retries don't burst Wayback's per-minute rate limit
          if (cIdx > 0) {
            await sleepWithJitter(Math.max(800, effectiveDelayMs));
            if (job.status !== 'running') break;
          }

          try {
            // Fetch raw identity snapshot over HTTP/2 as a same-origin page subresource with Referer & sticky cookies
            const directWaybackUrl = `https://web.archive.org/web/${job.config.timestamp}id_/${candidateUrl}`;
            const refererHost = job.config.domain || (() => { try { return new URL(candidateUrl).hostname; } catch { return 'example.com'; } })();
            const refererUrl = `https://web.archive.org/web/${job.config.timestamp}/http://${refererHost}/`;
            const response = await waybackHttp2Fetch(directWaybackUrl, 30000, refererUrl);

            lastStatusCode = response.status;

            if (response.status === 200) {
              const buffer = response.buffer;

              const localFilePath = path.join(jobDir, file.relativePath);
              fs.mkdirSync(path.dirname(localFilePath), { recursive: true });
              fs.writeFileSync(localFilePath, buffer);

              // Remember winning protocol/www variant for this domain to avoid wasted 404s on subsequent files
              try {
                const okUrl = new URL(candidateUrl);
                hostPreferences.set(getBaseHost(okUrl.hostname), {
                  protocol: okUrl.protocol,
                  hasWww: okUrl.hostname.toLowerCase().startsWith('www.'),
                });
              } catch {}

              file.status = 'success';
              file.size = buffer.length;
              file.statusCode = 200;
              file.mimeType = determineMimeType(file.relativePath, response.headers['content-type']);
              file.waybackUrl = `https://web.archive.org/web/${job.config.timestamp}id_/${candidateUrl}`;

              job.progress.success++;
              job.progress.totalBytes += buffer.length;
              success = true;
              break;
            } else if (response.status === 404) {
              lastError = 'Archived asset not found (HTTP 404)';
              // Try next alternative candidate URL (with pacing on next loop iteration)
              continue;
            } else if (response.status === 403 || response.status === 429) {
              const retryAfterHeader = response.headers['retry-after'];
              if (retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())) {
                retryAfterSecs = Math.min(180, Math.max(15, parseInt(retryAfterHeader.trim(), 10)));
              }
              const bodySnippet = response.buffer.toString('utf8', 0, 1500);
              const whyMatch = bodySnippet.match(/data-why="([^"]+)"/);
              const whyTag = whyMatch ? ` (${whyMatch[1]})` : '';
              const waybackIp = await getWaybackIp();
              lastError = `HTTP ${response.status}${whyTag} — connect ECONNREFUSED ${waybackIp}:443`;
              lastStatusCode = response.status;
              shouldRetryAttempt = true;
              break;
            } else if (response.status >= 500) {
              const bodySnippet = response.buffer.toString('utf8', 0, 1200);
              if (response.status === 503 && (bodySnippet.includes('__wmq') || bodySnippet.includes('/__wb/p/j'))) {
                lastError = 'HTTP 503: Blocked by Wayback browser verification — use Common Crawl or Wayback URL Exporter tab';
                lastStatusCode = 503;
                break;
              }
              lastError = `HTTP ${response.status}: Wayback service busy`;
              shouldRetryAttempt = true;
              break;
            } else {
              lastError = `HTTP ${response.status}: Failed to retrieve asset`;
              continue;
            }
          } catch (fetchErr: any) {
            // Distinguish slow-response timeouts from real firewall connection refusals
            if (fetchErr?.name === 'AbortError' || fetchErr?.name === 'TimeoutError') {
              lastError = 'Request timed out (30s) — Wayback responded slowly';
              lastStatusCode = 504;
              shouldRetryAttempt = true;
              break;
            }
            const waybackIp = fetchErr?.cause?.address || (await getWaybackIp());
            const port = fetchErr?.cause?.port || 443;
            const code = fetchErr?.cause?.code || 'ECONNRESET';
            lastError = `connect ${code} ${waybackIp}:${port}`;
            shouldRetryAttempt = true;
            break;
          }
        }

        if (success) break;

        if (shouldRetryAttempt && attempt < job.config.maxRetries) {
          const isThrottle =
            lastStatusCode === 429 ||
            lastStatusCode === 403 ||
            lastError.includes('ECONNREFUSED') ||
            lastError.includes('ECONNRESET');

          if (isThrottle) {
            // Automatically slow down future requests in this job so we don't keep hitting the limit
            effectiveDelayMs = Math.min(3500, effectiveDelayMs + 750);

            const cooldownSecs = retryAfterSecs ?? (45 + attempt * 20); // 45s, 65s, 85s (or Retry-After)
            const cooldownMs = cooldownSecs * 1000;
            file.error = `Rate limit throttle: cooling down ${cooldownSecs}s before retry ${attempt + 1}/${job.config.maxRetries}...`;
            job.logs.push({
              timestamp: new Date().toISOString(),
              message: `⚠️ Wayback rate limit throttle detected (HTTP ${lastStatusCode || 429}). Auto-pausing for ${cooldownSecs}s and slowing request pace to ${(effectiveDelayMs / 1000).toFixed(1)}s before retry ${attempt + 1}...`,
              level: 'warn',
            });

            // Responsive cooldown loop checking for user cancel or pause
            const startWait = Date.now();
            while (Date.now() - startWait < cooldownMs && job.status === 'running') {
              await new Promise(r => setTimeout(r, 1000));
            }

            if (job.status === 'running') {
              job.logs.push({
                timestamp: new Date().toISOString(),
                message: `✅ Cooldown of ${cooldownSecs}s completed. Resuming download for ${file.relativePath}...`,
                level: 'info',
              });
              file.error = undefined;
            }
          } else {
            await sleepWithJitter(2500 * (attempt + 1));
          }
        }
      }

      if (!success) {
        if (lastStatusCode === 404 || lastError.includes('404')) {
          file.status = 'not_found';
          file.statusCode = 404;
          file.error = lastError || 'Archived asset not found (HTTP 404)';
          job.progress.notFound++;
        } else {
          file.status = 'error';
          file.statusCode = lastStatusCode || 500;
          file.error = lastError || 'Download failed';
          job.progress.failed++;
        }
      }

      job.progress.processed = job.progress.success + job.progress.notFound + job.progress.failed;
      job.progress.percent = job.progress.total > 0
        ? Math.round((job.progress.processed / job.progress.total) * 100)
        : 0;

      // Delay between downloads with subtle jitter to stay under Wayback's rate limit
      if (job.status === 'running' && effectiveDelayMs > 0) {
        await sleepWithJitter(effectiveDelayMs);
      }
    }

    const remainingPending = job.files.filter(f => f.status === 'pending').length;
    if (remainingPending === 0 && job.status === 'running') {
      job.status = 'completed';
      job.progress.currentUrl = undefined;
      job.logs.push({
        timestamp: new Date().toISOString(),
        message: `Job completed. ${job.progress.success} saved, ${job.progress.notFound} missing, ${job.progress.failed} errors.`,
        level: 'info',
      });
    }
  } finally {
    activeJobProcessors.delete(jobId);
  }
}

// ============================================================================
// Common Crawl Archive Engine & Wayback URL Exporter Endpoints
// ============================================================================

interface CcCollectionInfo {
  id: string;
  name: string;
  cdxApi: string;
}

interface CcIndexRecord {
  url: string;
  timestamp: string;
  mime: string;
  status: string;
  filename: string;
  offset: number;
  length: number;
}

const CC_USER_AGENT = 'CatHub/1.0 (Web Asset Archiver)';
let cachedCcCollections: { fetchedAt: number; items: CcCollectionInfo[] } | null = null;
const ccRecordCache = new Map<string, CcIndexRecord>();
const jobCcMeta = new Map<string, { collection: string; records: Map<string, CcIndexRecord> }>();

async function getCcCollections(): Promise<CcCollectionInfo[]> {
  if (cachedCcCollections && Date.now() - cachedCcCollections.fetchedAt < 30 * 60 * 1000) {
    return cachedCcCollections.items;
  }

  try {
    const resp = await fetch('https://index.commoncrawl.org/collinfo.json', {
      headers: { 'User-Agent': CC_USER_AGENT, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (resp.ok) {
      const raw = (await resp.json()) as Array<{ id: string; name: string; 'cdx-api': string }>;
      const items: CcCollectionInfo[] = raw.slice(0, 15).map(c => ({
        id: c.id,
        name: c.name,
        cdxApi: c['cdx-api'] || `https://index.commoncrawl.org/${c.id}-index`,
      }));
      if (items.length > 0) {
        cachedCcCollections = { fetchedAt: Date.now(), items };
        return items;
      }
    }
  } catch (err) {
    console.warn('Common Crawl collinfo fetch failed, using fallback list:', err);
  }

  return [
    { id: 'CC-MAIN-2026-51', name: 'December 2026 Index', cdxApi: 'https://index.commoncrawl.org/CC-MAIN-2026-51-index' },
    { id: 'CC-MAIN-2026-47', name: 'November 2026 Index', cdxApi: 'https://index.commoncrawl.org/CC-MAIN-2026-47-index' },
    { id: 'CC-MAIN-2026-43', name: 'October 2026 Index', cdxApi: 'https://index.commoncrawl.org/CC-MAIN-2026-43-index' },
    { id: 'CC-MAIN-2026-38', name: 'September 2026 Index', cdxApi: 'https://index.commoncrawl.org/CC-MAIN-2026-38-index' },
  ];
}

// Decode HTTP Transfer-Encoding: chunked body safely
function decodeChunkedBody(buf: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd === -1) break;
    const sizeHex = buf.subarray(pos, lineEnd).toString('ascii').split(';')[0].trim();
    const chunkSize = parseInt(sizeHex, 16);
    if (Number.isNaN(chunkSize) || chunkSize <= 0) break;
    const dataStart = lineEnd + 2;
    const dataEnd = Math.min(buf.length, dataStart + chunkSize);
    chunks.push(buf.subarray(dataStart, dataEnd));
    pos = dataEnd + 2;
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : buf;
}

// Extract raw HTTP response payload & Content-Type from a gzipped Common Crawl WARC record
function extractWarcHttpBody(gzBuffer: Buffer): { body: Buffer; contentType?: string } {
  const raw = zlib.gunzipSync(gzBuffer);
  const crlfSep = Buffer.from('\r\n\r\n');
  const lfSep = Buffer.from('\n\n');

  let sep = crlfSep;
  let warcHeaderEnd = raw.indexOf(crlfSep);
  if (warcHeaderEnd === -1) {
    sep = lfSep;
    warcHeaderEnd = raw.indexOf(lfSep);
  }
  if (warcHeaderEnd === -1) {
    return { body: raw };
  }

  const httpStart = warcHeaderEnd + sep.length;
  let httpHeaderEnd = raw.indexOf(crlfSep, httpStart);
  let httpSepLen = 4;
  if (httpHeaderEnd === -1) {
    httpHeaderEnd = raw.indexOf(lfSep, httpStart);
    httpSepLen = 2;
  }
  if (httpHeaderEnd === -1) {
    return { body: raw.subarray(httpStart) };
  }

  const httpHeaderText = raw.subarray(httpStart, httpHeaderEnd).toString('latin1');
  let body: Buffer = raw.subarray(httpHeaderEnd + httpSepLen);

  // Trim trailing WARC record separator (\r\n\r\n)
  if (body.length >= 4 && body.subarray(body.length - 4).equals(crlfSep)) {
    body = body.subarray(0, body.length - 4);
  }

  const headerMap = new Map<string, string>();
  for (const line of httpHeaderText.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headerMap.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
  }

  const transferEncoding = (headerMap.get('transfer-encoding') || '').toLowerCase();
  if (transferEncoding.includes('chunked')) {
    try {
      body = decodeChunkedBody(body);
    } catch {}
  }

  const contentEncoding = (headerMap.get('content-encoding') || '').toLowerCase().trim();
  if (body.length > 0 && contentEncoding) {
    try {
      if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
        body = zlib.gunzipSync(body);
      } else if (contentEncoding === 'br') {
        body = zlib.brotliDecompressSync(body);
      } else if (contentEncoding === 'deflate') {
        body = zlib.inflateSync(body);
      }
    } catch {}
  }

  return { body, contentType: headerMap.get('content-type') };
}

async function queryCommonCrawlIndex(
  collection: string,
  urlPattern: string,
  limit = 100
): Promise<CcIndexRecord[]> {
  const safeCollection = collection.replace(/[^A-Za-z0-9_-]/g, '');
  const apiUrl = `https://index.commoncrawl.org/${safeCollection}-index?url=${encodeURIComponent(urlPattern)}&output=json&filter=status:200&limit=${limit}`;
  const resp = await fetch(apiUrl, {
    headers: { 'User-Agent': CC_USER_AGENT, 'Accept': 'application/json, text/plain, */*' },
    signal: AbortSignal.timeout(45000),
  });

  if (resp.status === 404) return [];
  if (!resp.ok) {
    throw new Error(`Common Crawl Index returned HTTP ${resp.status}`);
  }

  const text = await resp.text();
  const records: CcIndexRecord[] = [];
  const seen = new Set<string>();

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      const recUrl = String(obj.url || '');
      const offset = Number(obj.offset);
      const length = Number(obj.length);
      if (!recUrl || !obj.filename || Number.isNaN(offset) || Number.isNaN(length) || length <= 0) {
        continue;
      }
      if (seen.has(recUrl)) continue;
      seen.add(recUrl);

      const rec: CcIndexRecord = {
        url: recUrl,
        timestamp: String(obj.timestamp || ''),
        mime: String(obj['mime-detected'] || obj.mime || 'application/octet-stream'),
        status: String(obj.status || '200'),
        filename: String(obj.filename),
        offset,
        length,
      };
      records.push(rec);
      ccRecordCache.set(`${safeCollection}::${recUrl}`, rec);
    } catch {}
  }

  return records;
}

// Common Crawl Collections Route: GET /api/cc/collections
app.get('/api/cc/collections', async (req: Request, res: Response) => {
  const collections = await getCcCollections();
  return res.json({ collections });
});

// Common Crawl Discover Route: GET /api/cc/discover
app.get('/api/cc/discover', async (req: Request, res: Response) => {
  const rawDomain = (req.query.domain as string) || '';
  const excludeHtml = req.query.excludeHtml === 'true';
  const strictAssetsOnly = req.query.strictAssetsOnly === 'true';
  const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 120));

  const cleanDomain = sanitizeDomain(rawDomain);
  if (!cleanDomain) {
    return res.status(400).json({ error: 'Please enter a target domain first' });
  }

  try {
    const collections = await getCcCollections();
    const requestedCollection = ((req.query.collection as string) || '').trim();
    const collection = requestedCollection || collections[0]?.id || 'CC-MAIN-2026-51';

    let records = await queryCommonCrawlIndex(collection, `${cleanDomain}/*`, limit);
    if (records.length === 0) {
      records = await queryCommonCrawlIndex(collection, cleanDomain, 20);
    }

    const filtered = records.filter(r => {
      if (excludeHtml && (r.mime.toLowerCase().includes('text/html') || !isUrlAllowed(r.url, true, false))) {
        return false;
      }
      if (strictAssetsOnly && !isUrlAllowed(r.url, excludeHtml, true)) {
        return false;
      }
      return true;
    });

    return res.json({
      collection,
      domain: cleanDomain,
      totalFound: filtered.length,
      totalRaw: records.length,
      records: filtered,
    });
  } catch (err: any) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return res.status(isTimeout ? 504 : 500).json({
      error: isTimeout
        ? 'Common Crawl index took too long to respond (45s). Try again or pick an earlier monthly index.'
        : err?.message || 'Failed to query Common Crawl Index',
    });
  }
});

// Common Crawl Create Job Route: POST /api/cc/jobs
app.post('/api/cc/jobs', async (req: Request, res: Response) => {
  const {
    domain = '',
    collection = '',
    rawUrlsText,
    urls,
    records = [],
    delayMs = 250,
    maxRetries = 2,
    excludeHtml = false,
    strictAssetsOnly = false,
  } = req.body;

  const collections = await getCcCollections();
  const safeCollection = (collection || collections[0]?.id || 'CC-MAIN-2026-51').replace(/[^A-Za-z0-9_-]/g, '');
  const cleanDomain = sanitizeDomain(domain || '');

  const recordMap = new Map<string, CcIndexRecord>();
  if (Array.isArray(records)) {
    for (const r of records) {
      if (r && r.url && r.filename && typeof r.offset === 'number' && typeof r.length === 'number') {
        recordMap.set(String(r.url), r as CcIndexRecord);
        ccRecordCache.set(`${safeCollection}::${String(r.url)}`, r as CcIndexRecord);
      }
    }
  }

  let parsedUrls = parseInputUrls(
    urls || rawUrlsText,
    cleanDomain,
    Boolean(excludeHtml),
    Boolean(strictAssetsOnly)
  );
  if (parsedUrls.length === 0 && Boolean(strictAssetsOnly)) {
    parsedUrls = parseInputUrls(urls || rawUrlsText, cleanDomain, Boolean(excludeHtml), false);
  }
  if (parsedUrls.length === 0 && recordMap.size > 0) {
    parsedUrls = Array.from(recordMap.keys());
  }

  if (parsedUrls.length === 0) {
    return res.status(400).json({ error: 'Please discover or paste at least one URL to download from Common Crawl.' });
  }

  const jobId = `cc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const jobDir = path.join(DOWNLOADS_BASE_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  const files: DownloadFile[] = parsedUrls.map((urlStr, index) => {
    const relPath = computeRelativePath(urlStr, cleanDomain);
    const cached = recordMap.get(urlStr) || ccRecordCache.get(`${safeCollection}::${urlStr}`);
    return {
      id: `ccfile_${index + 1}_${Math.random().toString(36).substring(2, 6)}`,
      originalUrl: urlStr,
      waybackUrl: cached
        ? `https://data.commoncrawl.org/${cached.filename}`
        : `https://index.commoncrawl.org/${safeCollection}-index?url=${encodeURIComponent(urlStr)}`,
      relativePath: relPath,
      status: 'pending',
      size: 0,
      mimeType: determineMimeType(relPath, cached?.mime),
      retryCount: 0,
    };
  });

  const jobState: JobState = {
    id: jobId,
    createdAt: new Date().toISOString(),
    status: 'running',
    config: {
      domain: cleanDomain || 'commoncrawl',
      timestamp: safeCollection,
      delayMs: Math.max(100, Number(delayMs) || 250),
      maxRetries: Math.min(5, Math.max(1, Number(maxRetries) || 2)),
      excludeHtml: Boolean(excludeHtml),
      strictAssetsOnly: Boolean(strictAssetsOnly),
    },
    progress: {
      total: files.length,
      processed: 0,
      success: 0,
      notFound: 0,
      failed: 0,
      totalBytes: 0,
      percent: 0,
      currentItemIndex: 0,
    },
    files,
    logs: [
      {
        timestamp: new Date().toISOString(),
        message: `Common Crawl job started (${safeCollection}) with ${files.length} URL(s)`,
        level: 'info',
      },
    ],
  };

  jobs.set(jobId, jobState);
  jobCcMeta.set(jobId, { collection: safeCollection, records: recordMap });
  processCommonCrawlJob(jobId);

  return res.json({ jobId, totalUrls: files.length, collection: safeCollection });
});

async function processCommonCrawlJob(jobId: string) {
  if (activeJobProcessors.has(jobId)) return;
  activeJobProcessors.add(jobId);

  try {
    const job = jobs.get(jobId);
    const meta = jobCcMeta.get(jobId);
    if (!job || !meta || job.status !== 'running') return;

    const jobDir = path.join(DOWNLOADS_BASE_DIR, jobId);

    while (job.status === 'running') {
      const nextIdx = job.files.findIndex(f => f.status === 'pending');
      if (nextIdx === -1) break;

      const file = job.files[nextIdx];
      file.status = 'downloading';
      job.progress.currentItemIndex = nextIdx;
      job.progress.currentUrl = file.originalUrl;

      let success = false;
      let lastError = '';
      let lastStatusCode = 0;

      try {
        // 1. Resolve Common Crawl WARC pointer from job/global cache or live index lookup
        let record =
          meta.records.get(file.originalUrl) ||
          ccRecordCache.get(`${meta.collection}::${file.originalUrl}`);

        if (!record) {
          const candidates = buildCandidateUrls(file.originalUrl, new Map());
          for (const candidate of candidates) {
            if (job.status !== 'running') break;
            const cachedCand = ccRecordCache.get(`${meta.collection}::${candidate}`);
            if (cachedCand) {
              record = cachedCand;
              break;
            }
            const found = await queryCommonCrawlIndex(meta.collection, candidate, 1);
            if (found.length > 0) {
              record = found[0];
              break;
            }
          }
        }

        if (!record) {
          lastStatusCode = 404;
          lastError = `Not archived in ${meta.collection} (try an earlier crawl index)`;
        } else {
          // 2. Fetch exact WARC byte-range slice from public data.commoncrawl.org
          const rangeEnd = record.offset + record.length - 1;
          for (let attempt = 0; attempt <= job.config.maxRetries; attempt++) {
            if (job.status !== 'running') break;
            file.retryCount = attempt;

            try {
              const warcResp = await fetch(`https://data.commoncrawl.org/${record.filename}`, {
                headers: {
                  'User-Agent': CC_USER_AGENT,
                  'Range': `bytes=${record.offset}-${rangeEnd}`,
                },
                signal: AbortSignal.timeout(25000),
              });
              lastStatusCode = warcResp.status;

              if (warcResp.status === 200 || warcResp.status === 206) {
                const gzBuffer = Buffer.from(await warcResp.arrayBuffer());
                const { body, contentType } = extractWarcHttpBody(gzBuffer);

                const localFilePath = path.join(jobDir, file.relativePath);
                fs.mkdirSync(path.dirname(localFilePath), { recursive: true });
                fs.writeFileSync(localFilePath, body);

                file.status = 'success';
                file.size = body.length;
                file.statusCode = 200;
                file.mimeType = determineMimeType(file.relativePath, contentType || record.mime);
                file.waybackUrl = `https://data.commoncrawl.org/${record.filename}`;

                job.progress.success++;
                job.progress.totalBytes += body.length;
                success = true;
                break;
              } else if (warcResp.status === 404) {
                lastError = 'WARC segment not found (HTTP 404)';
                break;
              } else {
                lastError = `Common Crawl data returned HTTP ${warcResp.status}`;
                if (attempt < job.config.maxRetries) {
                  await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
                }
              }
            } catch (fetchErr: any) {
              lastError = fetchErr?.message || 'Failed fetching WARC slice';
              if (attempt < job.config.maxRetries) {
                await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
              }
            }
          }
        }
      } catch (err: any) {
        lastError = err?.message || 'Common Crawl lookup failed';
        lastStatusCode = 500;
      }

      if (!success) {
        if (lastStatusCode === 404) {
          file.status = 'not_found';
          file.statusCode = 404;
          file.error = lastError || 'Not found in Common Crawl index';
          job.progress.notFound++;
        } else {
          file.status = 'error';
          file.statusCode = lastStatusCode || 500;
          file.error = lastError || 'Download failed';
          job.progress.failed++;
        }
      }

      job.progress.processed = job.progress.success + job.progress.notFound + job.progress.failed;
      job.progress.percent = job.progress.total > 0
        ? Math.round((job.progress.processed / job.progress.total) * 100)
        : 0;

      if (job.status === 'running' && job.config.delayMs > 0) {
        await new Promise(r => setTimeout(r, job.config.delayMs));
      }
    }

    const remainingPending = job.files.filter(f => f.status === 'pending').length;
    if (remainingPending === 0 && job.status === 'running') {
      job.status = 'completed';
      job.progress.currentUrl = undefined;
      job.logs.push({
        timestamp: new Date().toISOString(),
        message: `Common Crawl job completed. ${job.progress.success} saved, ${job.progress.notFound} missing, ${job.progress.failed} errors.`,
        level: 'info',
      });
    }
  } finally {
    activeJobProcessors.delete(jobId);
  }
}

// Wayback URL Exporter Route: POST /api/wayback/export-urls
app.post('/api/wayback/export-urls', (req: Request, res: Response) => {
  const {
    domain = '',
    timestamp = '',
    rawUrlsText = '',
    urls,
    mode = 'id_',
    protocolMode = 'keep',
    excludeHtml = true,
    strictAssetsOnly = false,
  } = req.body;

  const cleanDomain = sanitizeDomain(domain || '');
  const cleanTimestamp = formatTimestamp(timestamp);
  const flag = mode === 'standard' ? '' : 'id_';

  let parsed = parseInputUrls(
    urls || rawUrlsText,
    cleanDomain,
    Boolean(excludeHtml),
    Boolean(strictAssetsOnly)
  );
  if (parsed.length === 0 && Boolean(strictAssetsOnly)) {
    parsed = parseInputUrls(urls || rawUrlsText, cleanDomain, Boolean(excludeHtml), false);
  }

  const seenFinal = new Set<string>();
  const items: Array<{ originalUrl: string; waybackUrl: string; relativePath: string; mimeType: string }> = [];

  for (const rawUrl of parsed) {
    let normalized = rawUrl;
    try {
      const u = new URL(rawUrl);
      if (protocolMode === 'http') {
        u.protocol = 'http:';
      } else if (protocolMode === 'https') {
        u.protocol = 'https:';
      } else if (protocolMode === 'strip_www') {
        u.hostname = u.hostname.replace(/^www\./i, '');
      } else if (protocolMode === 'http_no_www') {
        u.protocol = 'http:';
        u.hostname = u.hostname.replace(/^www\./i, '');
      }
      normalized = u.toString();
    } catch {}

    const waybackUrl = `https://web.archive.org/web/${cleanTimestamp}${flag}/${normalized}`;
    if (seenFinal.has(waybackUrl)) continue;
    seenFinal.add(waybackUrl);

    const relativePath = computeRelativePath(normalized, cleanDomain);
    items.push({
      originalUrl: normalized,
      waybackUrl,
      relativePath,
      mimeType: determineMimeType(relativePath),
    });
  }

  return res.json({
    domain: cleanDomain,
    timestamp: cleanTimestamp,
    mode: flag || 'standard',
    count: items.length,
    items,
  });
});

// Temporary HTTPS download staging for client-rebuilt folder ZIPs (prevents Chrono/extension blob: URL network errors)
const REBUILT_ZIPS_DIR = path.join(DOWNLOADS_BASE_DIR, '_rebuilt');
if (!fs.existsSync(REBUILT_ZIPS_DIR)) {
  fs.mkdirSync(REBUILT_ZIPS_DIR, { recursive: true });
}
const rebuiltZips = new Map<string, { filePath: string; filename: string; size: number; createdAt: number }>();

function cleanupExpiredRebuiltZips() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [token, info] of rebuiltZips.entries()) {
    if (info.createdAt < cutoff) {
      rebuiltZips.delete(token);
      try {
        if (fs.existsSync(info.filePath)) fs.unlinkSync(info.filePath);
      } catch {}
    }
  }
}

app.post('/api/wayback/rebuilt-zip', (req: Request, res: Response) => {
  cleanupExpiredRebuiltZips();

  const rawName = String(req.query.filename || 'cathub-folders.zip');
  let safeName = rawName.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!safeName.toLowerCase().endsWith('.zip')) safeName += '.zip';
  if (safeName.length > 140) safeName = safeName.slice(0, 136) + '.zip';

  const token = `rz_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const filePath = path.join(REBUILT_ZIPS_DIR, `${token}.zip`);
  const writeStream = fs.createWriteStream(filePath);
  const MAX_BYTES = 250 * 1024 * 1024;
  let totalBytes = 0;
  let aborted = false;

  const fail = (status: number, message: string) => {
    if (aborted) return;
    aborted = true;
    try { writeStream.destroy(); } catch {}
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
    if (!res.headersSent) res.status(status).json({ error: message });
  };

  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_BYTES) {
      fail(413, 'Rebuilt ZIP exceeds 250 MB limit');
      return;
    }
    writeStream.write(chunk);
  });

  req.on('end', () => {
    if (aborted) return;
    writeStream.end(() => {
      if (aborted) return;
      if (totalBytes < 22) {
        fail(400, 'Empty or invalid ZIP payload');
        return;
      }
      rebuiltZips.set(token, { filePath, filename: safeName, size: totalBytes, createdAt: Date.now() });
      const downloadUrl = `/api/wayback/rebuilt-zip/${encodeURIComponent(token)}/${encodeURIComponent(safeName)}`;
      res.json({ token, filename: safeName, size: totalBytes, downloadUrl });
    });
  });

  req.on('error', () => fail(500, 'Upload interrupted'));
  writeStream.on('error', () => fail(500, 'Failed saving rebuilt ZIP'));
});

app.get(['/api/wayback/rebuilt-zip/:token', '/api/wayback/rebuilt-zip/:token/:filename'], (req: Request, res: Response) => {
  const token = String(req.params.token || '');
  if (!/^rz_[0-9]+_[a-z0-9]+$/i.test(token)) {
    return res.status(400).json({ error: 'Invalid download token' });
  }
  const info = rebuiltZips.get(token);
  if (!info || !fs.existsSync(info.filePath)) {
    return res.status(404).json({ error: 'Rebuilt ZIP expired or not found. Please select the folder and rebuild again.' });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${info.filename}"`);
  res.setHeader('Content-Length', String(info.size));
  res.setHeader('Cache-Control', 'private, max-age=1800');
  return fs.createReadStream(info.filePath).pipe(res);
});


// Explicit logo routes with no-cache to support immediate user uploads
app.get(['/logo.png', '/assets/logo.png'], (req: Request, res: Response) => {
  const assetLogo = path.join(__dirname, 'assets', 'logo.png');
  const rootLogo = path.join(__dirname, 'logo.png');
  const target = fs.existsSync(assetLogo) ? assetLogo : rootLogo;
  if (!fs.existsSync(target)) {
    return res.status(404).send('Logo not found');
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  return res.sendFile(target);
});

// Security middleware: explicitly block access to backend source files, configs, and hidden files
app.use((req: Request, res: Response, next) => {
  const cleanPath = req.path.toLowerCase();
  if (
    cleanPath.endsWith('.ts') ||
    cleanPath.endsWith('.tsx') ||
    cleanPath.endsWith('.json') ||
    cleanPath.endsWith('.map') ||
    cleanPath.endsWith('.lock') ||
    cleanPath.endsWith('.env') ||
    cleanPath.includes('/.') ||
    cleanPath.includes('/..')
  ) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});

// Explicitly serve static assets
app.use('/assets', express.static(path.join(__dirname, 'assets'), { dotfiles: 'ignore' }));

app.get('/css2.css', (req: Request, res: Response) => {
  const cssFile = path.join(__dirname, 'css2.css');
  if (fs.existsSync(cssFile)) {
    return res.sendFile(cssFile);
  }
  return res.status(404).send('Not found');
});

// SPA fallback for all unhandled client routes
app.get('*', (req: Request, res: Response) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  return res.sendFile(path.join(__dirname, 'index.html'));
});

// Start Express server
app.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`CatHub Wayback Asset Downloader running on http://0.0.0.0:${PORT}`);
});
