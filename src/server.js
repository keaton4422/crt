// CRT — a PseudoTV-style virtual TV over Jellyfin.
//
// This process serves the UI and brokers Jellyfin calls using one shared
// service account. The browser does not sign in; a new tab just gets a
// channel lineup and starts watching, like turning on a TV. The service
// account's AccessToken lives server-side and is refreshed if it expires.

import express from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import JellyfinClient from './jellyfin.js';
import { getUserChannels, channelsSnapshot, currentForTune, invalidateUser } from './channels.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const PORT = Number(process.env.PORT || 1238);
const JELLYFIN_URL = (process.env.JELLYFIN_URL || 'http://192.168.1.4:8096').replace(/\/+$/, '');
const SERVICE_USER = process.env.CRT_JELLYFIN_USER || 'Kids';
const SERVICE_PASS = process.env.CRT_JELLYFIN_PASS || '';
const DEVICE_COOKIE = 'crt_dev';

const jf = new JellyfinClient(JELLYFIN_URL);
const app = express();
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());

app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  // script-src lets Cloudflare's own injections through: the anti-bot inline
  // snippet CF appends to the body, and the cdn-cgi/cloudflareinsights scripts
  // it fetches. Without these the page renders blank on some mobile browsers
  // because the CF challenge iframe can't complete. frame-src allows the tiny
  // hidden iframe the snippet uses.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "img-src 'self' blob: data:; " +
    "media-src 'self' blob:; " +
    "style-src 'self' 'unsafe-inline'; " +
    // Google Cast SDK scripts load from gstatic.com (sender + receiver), and
    // the sender opens a device-discovery socket via connect-src. The cast
    // framework also drops a hidden iframe for the sender picker UI.
    "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://challenges.cloudflare.com https://www.gstatic.com https://www.google.com https://ajax.googleapis.com; " +
    "connect-src 'self' https://cloudflareinsights.com https://static.cloudflareinsights.com https://www.gstatic.com https://www.google.com https://ajax.googleapis.com ws://localhost:8008; " +
    "frame-src 'self' https://challenges.cloudflare.com https://www.gstatic.com https://www.google.com; " +
    // hls.js spins up a demuxer Web Worker from a Blob URL on browsers that
    // support it (desktop Chrome, modern webOS). Without blob: in worker-src
    // it falls back to the main thread and still works, but video-element
    // playback stutters under load.
    "worker-src 'self' blob:; " +
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  // HTML and JS/CSS/HTML of the shell: never cache. Phones hung on to an old
  // app.js across the no-login refactor and wedged on gone endpoints, so we
  // trade a few kilobytes of re-download for always-fresh behavior.
  if (/\.(?:html|js|css)$/i.test(req.path) || req.path === '/' || req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
  }
  next();
});

// Back-compat: a stale phone may still call the retired auth endpoints. Give
// it a shaped JSON response instead of the SPA HTML (which failed to parse).
app.get('/api/public-users', (_req, res) => res.json([]));
app.get('/api/me',          (_req, res) => res.status(410).json({ error: 'no sign-in — reload the page' }));
app.post('/api/login',      (_req, res) => res.status(410).json({ error: 'no sign-in — reload the page' }));
app.post('/api/logout',     (_req, res) => res.json({ ok: true }));

const ITEM_ID_RE = /^[a-f0-9]{32}$/i;
const ALLOWED_IMAGE_TYPES = new Set(['Primary', 'Backdrop', 'Thumb', 'Logo', 'Banner', 'Art']);

// ---- service account --------------------------------------------------------
//
// One Jellyfin session shared by every visitor. We sign in once at boot and
// cache { token, user }. On a 401 (Jellyfin restarted, password changed, etc.)
// we re-authenticate and retry. Each browser gets a stable crt_dev cookie so
// repeated visits reuse one Jellyfin session per device — otherwise we'd hit
// Jellyfin's per-user MaxActiveSessions on a few open phones.

let service = { token: null, user: null, authInFlight: null };

async function ensureService() {
  if (service.token && service.user) return service;
  if (service.authInFlight) return service.authInFlight;
  service.authInFlight = (async () => {
    const r = await jf.authenticateByName(SERVICE_USER, SERVICE_PASS, 'crt-service');
    if (!r || !r.AccessToken || !r.User) throw new Error('CRT service login failed');
    service.token = r.AccessToken;
    service.user = r.User;
    service.authInFlight = null;
    return service;
  })();
  try { return await service.authInFlight; }
  catch (e) { service.authInFlight = null; throw e; }
}

function newDeviceId() { return 'crt-' + crypto.randomBytes(9).toString('hex'); }

function getOrSetDeviceId(req, res) {
  const existing = req.cookies && req.cookies[DEVICE_COOKIE];
  if (existing && /^crt-[a-f0-9]{18,}$/.test(existing)) return existing;
  const fresh = newDeviceId();
  res.cookie(DEVICE_COOKIE, fresh, {
    httpOnly: true, sameSite: 'lax', secure: process.env.CRT_SECURE_COOKIE === '1',
    maxAge: 365 * 24 * 3600 * 1000, path: '/',
  });
  return fresh;
}

// Wrap any service-account call so a 401 forces one silent re-auth and retry.
async function withService(fn) {
  await ensureService();
  try { return await fn(service); }
  catch (e) {
    if (e && e.status === 401) {
      invalidateUser(service.user && service.user.Id);
      service = { token: null, user: null, authInFlight: null };
      await ensureService();
      return await fn(service);
    }
    throw e;
  }
}

// ---- channels / guide -------------------------------------------------------

app.get('/api/channels', async (req, res) => {
  getOrSetDeviceId(req, res);
  try {
    const channels = await withService(s => getUserChannels(jf, s.user, s.token));
    res.json({ channels: channelsSnapshot(channels), serverTime: Date.now() });
  } catch (e) {
    res.status(502).json({ error: 'Jellyfin lookup failed', detail: String(e && e.message || e) });
  }
});

app.get('/api/channel/:n/now', async (req, res) => {
  getOrSetDeviceId(req, res);
  const n = Number(req.params.n);
  try {
    const channels = await withService(s => getUserChannels(jf, s.user, s.token));
    const ch = channels.find(c => c.number === n);
    if (!ch) return res.status(404).json({ error: 'no such channel' });
    const tune = currentForTune(ch, Date.now());
    if (!tune) return res.status(503).json({ error: 'channel empty' });
    const isAudio = /^(Audio|AudioBook)$/i.test(tune.item.type || '');
    const id = encodeURIComponent(tune.item.id);
    const t = Math.floor(tune.item.offsetSec);
    tune.streamUrl = isAudio
      ? `/stream/${id}?t=${t}&a=1`
      : `/stream/${id}/main.m3u8?t=${t}`;
    res.json({ ...tune, serverTime: Date.now() });
  } catch (e) {
    res.status(502).json({ error: 'Jellyfin lookup failed' });
  }
});

// Fetch from Jellyfin, re-authenticating once on a 401 so an expired service
// token doesn't kill a long watch. `rebuild(freshToken)` recomputes the
// target URL with the new api_key — the original URL has the stale token
// baked into its query string, so a plain retry would just 401 again.
async function upstreamFetchWithReauth(target, headers, signal, rebuild) {
  let r = await fetch(target, { headers, signal });
  if (r.status === 401) {
    try { r.body && r.body.cancel && r.body.cancel(); } catch (_) {}
    invalidateUser(service.user && service.user.Id);
    service = { token: null, user: null, authInFlight: null };
    await ensureService();
    const retryTarget = rebuild(service.token);
    r = await fetch(retryTarget, { headers, signal });
  }
  return r;
}

// Pipe a Jellyfin upstream response into our client response, preserving
// Range/Content-* headers and swallowing abort errors so a channel change
// doesn't crash the server.
async function pipeUpstream(req, res, target, ac, rebuild) {
  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;
  if (req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
  const upstream = rebuild
    ? await upstreamFetchWithReauth(target, headers, ac.signal, rebuild)
    : await fetch(target, { headers, signal: ac.signal });
  ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']
    .forEach(h => { const v = upstream.headers.get(h); if (v) res.setHeader(h, v); });
  res.status(upstream.status);
  if (!upstream.body) return res.end();
  const { Readable } = await import('node:stream');
  const nodeStream = Readable.fromWeb(upstream.body);
  nodeStream.on('error', () => { try { res.destroy(); } catch (_) {} });
  res.on('error', () => { try { nodeStream.destroy(); } catch (_) {} });
  nodeStream.pipe(res);
}

app.get('/stream/:itemId', async (req, res) => {
  if (!ITEM_ID_RE.test(req.params.itemId)) return res.status(400).end();
  getOrSetDeviceId(req, res);
  const start = Math.max(0, Number(req.query.t) || 0);
  const isAudio = req.query.a === '1';
  const ac = new AbortController();
  const onClose = () => { try { ac.abort(); } catch (_) {} };
  req.on('close', onClose);
  try {
    await ensureService();
    const target = jf.streamUrl(req.params.itemId, service.token, start, isAudio);
    const rebuild = (tok) => jf.streamUrl(req.params.itemId, tok, start, isAudio);
    await pipeUpstream(req, res, target, ac, rebuild);
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) return;
    if (!res.headersSent) res.status(502);
    try { res.end(); } catch (_) {}
  }
});

// HLS manifest + segments. Everything under /stream/<id>/... proxies to
// /Videos/<id>/... on Jellyfin, keeping the client same-origin and letting
// segment URLs inside the manifest resolve naturally.
app.get('/stream/:itemId/*', async (req, res) => {
  if (!ITEM_ID_RE.test(req.params.itemId)) return res.status(400).end();
  getOrSetDeviceId(req, res);
  const subpath = req.params[0];
  if (!/^[A-Za-z0-9/_.\-]+$/.test(subpath)) return res.status(400).end();
  const ac = new AbortController();
  const onClose = () => { try { ac.abort(); } catch (_) {} };
  req.on('close', onClose);
  try {
    await ensureService();
    let target, rebuild;
    if (subpath === 'main.m3u8' || subpath === 'master.m3u8') {
      const start = Math.max(0, Number(req.query.t) || 0);
      target = jf.streamHlsManifestUrl(req.params.itemId, service.token, start);
      rebuild = (tok) => jf.streamHlsManifestUrl(req.params.itemId, tok, start);
    } else {
      // Segment request: Jellyfin treats StartTimeTicks as a manifest-only
      // parameter and errors with "StartTimeTicks is not allowed" when it
      // rides along on a segment URL. The transcoder already knows the
      // offset from the manifest request; strip anything that would
      // confuse it, then forward the rest.
      const qs = new URLSearchParams(req.query);
      qs.delete('t');
      qs.delete('StartTimeTicks');
      const qsStr = qs.toString();
      target = jf.proxyVideoUrl(req.params.itemId, subpath, qsStr, service.token);
      rebuild = (tok) => jf.proxyVideoUrl(req.params.itemId, subpath, qsStr, tok);
    }
    await pipeUpstream(req, res, target, ac, rebuild);
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) return;
    if (!res.headersSent) res.status(502);
    try { res.end(); } catch (_) {}
  }
});

app.get('/img/:itemId', async (req, res) => {
  if (!ITEM_ID_RE.test(req.params.itemId)) return res.status(400).end();
  const type = (req.query.type && String(req.query.type)) || 'Primary';
  if (!ALLOWED_IMAGE_TYPES.has(type)) return res.status(400).end();
  const h = Math.max(32, Math.min(720, Number(req.query.h) || 240));
  try {
    await ensureService();
    res.redirect(302, jf.imageUrl(req.params.itemId, type, h));
  } catch (e) {
    res.status(502).end();
  }
});

// ---- static UI --------------------------------------------------------------

app.use(express.static(PUBLIC_DIR, { fallthrough: true, index: 'index.html' }));

app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Never let a transient stream error crash the TV.
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message || e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.message || e));

app.listen(PORT, () => {
  console.log(`CRT up on :${PORT}  (Jellyfin → ${JELLYFIN_URL}, service user → ${SERVICE_USER})`);
  ensureService().catch(e => console.error('initial service login failed:', e.message));
});
