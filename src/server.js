// CRT — a PseudoTV-style virtual TV over Jellyfin.
//
// This process serves the UI and brokers Jellyfin calls. It stores no
// passwords. The browser authenticates against Jellyfin through this proxy,
// the resulting AccessToken rides in an httpOnly cookie, and every subsequent
// request carries it back for Jellyfin lookups and streaming.
//
// Why proxy instead of talk to Jellyfin from the browser directly: it keeps
// the user's token off localStorage, makes same-origin streaming URLs trivial
// (no CORS), and lets the schedule work server-side — multiple devices
// tune to "channel 3" and get the same frame.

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
const COOKIE_NAME = 'crt_sess';
const DEVICE_COOKIE = 'crt_dev';
const COOKIE_MAX = 30 * 24 * 3600 * 1000; // 30 days

const jf = new JellyfinClient(JELLYFIN_URL);
const app = express();
// Only trust the loopback hop in front of us (nginx on the same host). The
// wider "trust proxy: true" would let any X-Forwarded-For through.
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());

// Plain security defaults for a public-facing app. Nothing exotic: no third-
// party frames, no MIME sniffing, and only send the Referer to our own origin.
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; " +
    "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  next();
});

// Jellyfin item IDs are 32-char hex strings. Any route that interpolates one
// into a URL path checks this first: a stray "/" or "../" could rewrite the
// Jellyfin endpoint we hit.
const ITEM_ID_RE = /^[a-f0-9]{32}$/i;
const ALLOWED_IMAGE_TYPES = new Set(['Primary', 'Backdrop', 'Thumb', 'Logo', 'Banner', 'Art']);

// ---- auth helpers -----------------------------------------------------------

function newDeviceId() {
  return 'crt-' + crypto.randomBytes(9).toString('hex');
}

// Jellyfin tracks sessions per (user, deviceId) and caps each user at a small
// number of sessions by default, so logging in should reuse the same deviceId
// every visit from the same browser. The first response any browser gets
// stamps `crt_dev` with a stable id; later login attempts send it back.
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

function setSession(res, token, userId, deviceId) {
  // Base64-urlencode the triplet. Jellyfin tokens are opaque strings already,
  // but keeping everything in one cookie means we never have to reconcile two
  // on the wire. The cookie is httpOnly and Lax — enough for a family app
  // behind Cloudflare, no third-party context expected.
  const payload = JSON.stringify({ t: token, u: userId, d: deviceId });
  const value = Buffer.from(payload, 'utf8').toString('base64url');
  res.cookie(COOKIE_NAME, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: false, // Cloudflare terminates TLS; if you serve this straight to the open internet, set CRT_SECURE_COOKIE=1
    maxAge: COOKIE_MAX,
    path: '/',
  });
  if (process.env.CRT_SECURE_COOKIE === '1') {
    // re-issue with secure flag
    res.cookie(COOKIE_NAME, value, { httpOnly: true, sameSite: 'lax', secure: true, maxAge: COOKIE_MAX, path: '/' });
  }
}

function clearSession(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

function readSession(req) {
  const raw = req.cookies && req.cookies[COOKIE_NAME];
  if (!raw) return null;
  try {
    const j = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!j.t || !j.u) return null;
    return { token: j.t, userId: j.u, deviceId: j.d || 'crt-web' };
  } catch (e) { return null; }
}

// Attach req.session + req.user to any request that needs them, or 401.
async function requireAuth(req, res, next) {
  const sess = readSession(req);
  if (!sess) return res.status(401).json({ error: 'not signed in' });
  try {
    const user = await jf.currentUser(sess.token, sess.deviceId);
    req.session = sess;
    req.user = user;
    next();
  } catch (e) {
    if (e.status === 401) {
      clearSession(res);
      return res.status(401).json({ error: 'session expired' });
    }
    return res.status(502).json({ error: 'Jellyfin unreachable' });
  }
}

// ---- auth routes ------------------------------------------------------------

app.get('/api/public-users', async (req, res) => {
  getOrSetDeviceId(req, res); // make sure the first visitor gets a device cookie
  try {
    const users = await jf.publicUsers();
    res.json(users.map(u => ({ Name: u.Name, Id: u.Id, HasPassword: !!u.HasPassword })));
  } catch (e) {
    res.status(502).json({ error: 'Jellyfin unreachable' });
  }
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username) return res.status(400).json({ error: 'username required' });
  const deviceId = getOrSetDeviceId(req, res);
  try {
    const result = await jf.authenticateByName(username, password || '', deviceId);
    if (!result || !result.AccessToken || !result.User) {
      return res.status(401).json({ error: 'login failed' });
    }
    setSession(res, result.AccessToken, result.User.Id, deviceId);
    res.json({ user: { Name: result.User.Name, Id: result.User.Id } });
  } catch (e) {
    const status = e.status === 401 ? 401 : 502;
    res.status(status).json({ error: status === 401 ? 'wrong password' : 'Jellyfin error' });
  }
});

app.post('/api/logout', async (req, res) => {
  const sess = readSession(req);
  if (sess) {
    try { await jf.logout(sess.token, sess.deviceId); } catch (e) { /* ignore */ }
    invalidateUser(sess.userId);
  }
  clearSession(res);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ Name: req.user.Name, Id: req.user.Id, Policy: { IsAdministrator: !!(req.user.Policy && req.user.Policy.IsAdministrator) } });
});

// ---- channels / guide -------------------------------------------------------

app.get('/api/channels', requireAuth, async (req, res) => {
  try {
    const channels = await getUserChannels(jf, req.user, req.session.token);
    res.json({ channels: channelsSnapshot(channels), serverTime: Date.now() });
  } catch (e) {
    res.status(502).json({ error: 'Jellyfin lookup failed', detail: String(e && e.message || e) });
  }
});

app.get('/api/channel/:n/now', requireAuth, async (req, res) => {
  const n = Number(req.params.n);
  try {
    const channels = await getUserChannels(jf, req.user, req.session.token);
    const ch = channels.find(c => c.number === n);
    if (!ch) return res.status(404).json({ error: 'no such channel' });
    const tune = currentForTune(ch, Date.now());
    if (!tune) return res.status(503).json({ error: 'channel empty' });
    // Give the browser a same-origin URL it can play without juggling tokens.
    // The audio flag routes to the right Jellyfin endpoint on /stream.
    const isAudio = /^(Audio|AudioBook)$/i.test(tune.item.type || '');
    tune.streamUrl = `/stream/${encodeURIComponent(tune.item.id)}?t=${Math.floor(tune.item.offsetSec)}${isAudio ? '&a=1' : ''}`;
    res.json({ ...tune, serverTime: Date.now() });
  } catch (e) {
    res.status(502).json({ error: 'Jellyfin lookup failed' });
  }
});

// Transparent streaming redirect. Keeping this same-origin stops iOS Safari
// from throwing on cross-origin preflight for <video>, and hides the user's
// Jellyfin token from the address bar (it moves into the redirect target's
// api_key param, which is standard for Jellyfin direct-play URLs).
// Stream proxy: pull bytes from Jellyfin and forward them to the browser so
// the <video> stays same-origin. Range requests pass through so seeking works.
app.get('/stream/:itemId', requireAuth, async (req, res) => {
  if (!ITEM_ID_RE.test(req.params.itemId)) return res.status(400).end();
  const start = Math.max(0, Number(req.query.t) || 0);
  const isAudio = req.query.a === '1';
  const target = jf.streamUrl(req.params.itemId, req.session.token, start, isAudio);
  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;
  // iOS Safari won't send a cookie, but passes User-Agent — Jellyfin uses UA
  // for its direct-play heuristics, so forward it.
  if (req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
  try {
    const upstream = await fetch(target, { headers });
    // Pipe only the headers the browser needs for video playback.
    const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'];
    passthrough.forEach(h => {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    });
    res.status(upstream.status);
    if (!upstream.body) return res.end();
    // Node 20: the fetch body is a Web ReadableStream; Node can pipe it.
    const { Readable } = await import('node:stream');
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    res.status(502).end();
  }
});

// Poster/image passthrough for the guide (tiny images, no concurrency worries).
app.get('/img/:itemId', requireAuth, async (req, res) => {
  if (!ITEM_ID_RE.test(req.params.itemId)) return res.status(400).end();
  const type = (req.query.type && String(req.query.type)) || 'Primary';
  if (!ALLOWED_IMAGE_TYPES.has(type)) return res.status(400).end();
  const h = Math.max(32, Math.min(720, Number(req.query.h) || 240));
  res.redirect(302, jf.imageUrl(req.params.itemId, type, h));
});

// ---- static UI --------------------------------------------------------------

app.use(express.static(PUBLIC_DIR, { fallthrough: true, index: 'index.html' }));

// SPA fallback: anything that didn't match an API/static route gets the shell.
app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`CRT up on :${PORT}  (Jellyfin → ${JELLYFIN_URL})`);
});
