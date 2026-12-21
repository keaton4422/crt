// Small Jellyfin REST client. The server never stores Jellyfin passwords -
// users sign in by proxy: the browser posts credentials here, we forward them
// to Jellyfin, and the resulting AccessToken rides in an httpOnly cookie that
// every later request from that browser carries back.

const CLIENT = 'CRT';
const DEVICE = 'CRT Web';
const VERSION = '0.1.0';

export function authHeader(token, deviceId) {
  const bits = [
    `Client="${CLIENT}"`,
    `Device="${DEVICE}"`,
    `DeviceId="${deviceId || 'crt-web'}"`,
    `Version="${VERSION}"`,
  ];
  if (token) bits.push(`Token="${token}"`);
  return `MediaBrowser ${bits.join(', ')}`;
}

export class JellyfinClient {
  constructor(baseUrl) {
    this.base = baseUrl.replace(/\/+$/, '');
  }

  async _get(path, token, deviceId) {
    const r = await fetch(this.base + path, {
      headers: { Authorization: authHeader(token, deviceId), Accept: 'application/json' },
    });
    if (!r.ok) {
      const err = new Error(`Jellyfin ${r.status} on ${path}`);
      err.status = r.status;
      throw err;
    }
    return r.json();
  }

  async _post(path, body, token, deviceId) {
    const r = await fetch(this.base + path, {
      method: 'POST',
      headers: {
        Authorization: authHeader(token, deviceId),
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) {
      const err = new Error(`Jellyfin ${r.status} on ${path}`);
      err.status = r.status;
      try { err.body = await r.text(); } catch (_) { /* ignore */ }
      throw err;
    }
    if (r.status === 204) return null;
    const txt = await r.text();
    return txt ? JSON.parse(txt) : null;
  }

  // Public info (no auth required).
  async publicInfo() {
    const r = await fetch(this.base + '/System/Info/Public');
    if (!r.ok) throw new Error('Jellyfin unreachable');
    return r.json();
  }

  // Which users this server exposes on its login screen. Only the ones with
  // "EnablePublicUserDisplay" (default true) come back; others sign in by
  // typing their name.
  async publicUsers() {
    const r = await fetch(this.base + '/Users/Public');
    if (!r.ok) return [];
    return r.json();
  }

  async authenticateByName(username, password, deviceId) {
    // Jellyfin is fine with empty Pw; it just checks that the account has no
    // password set.
    return this._post('/Users/AuthenticateByName', { Username: username, Pw: password || '' }, null, deviceId);
  }

  async currentUser(token, deviceId) {
    return this._get('/Users/Me', token, deviceId);
  }

  async logout(token, deviceId) {
    try { await this._post('/Sessions/Logout', {}, token, deviceId); } catch (e) { /* best effort */ }
  }

  // Top-level "virtual folders" the user can see — one per library.
  async userViews(userId, token, deviceId) {
    const j = await this._get(`/Users/${userId}/Views`, token, deviceId);
    return (j && j.Items) || [];
  }

  // Every playable item in a library, with the fields we need for scheduling
  // (RunTimeTicks) and display (title, year, rating, images).
  async libraryItems(userId, parentId, token, deviceId) {
    const fields = 'Overview,PremiereDate,ProductionYear,RunTimeTicks,OfficialRating,ParentIndexNumber,IndexNumber';
    const url = `/Users/${userId}/Items?ParentId=${encodeURIComponent(parentId)}` +
                `&IncludeItemTypes=Movie,Episode,Video,MusicVideo` +
                `&Recursive=true&Fields=${fields}&EnableUserData=false&EnableImages=false` +
                `&Limit=5000`;
    const j = await this._get(url, token, deviceId);
    return (j && j.Items) || [];
  }

  // A direct video URL the <video> tag can play. We pass the user's token
  // through the query string because <video src="…"> can't carry auth headers.
  streamUrl(itemId, token, startSeconds) {
    const params = new URLSearchParams({
      api_key: token,
      Static: 'true',
    });
    if (startSeconds && startSeconds > 0) {
      params.set('StartTimeTicks', String(Math.floor(startSeconds * 1e7)));
    }
    return `${this.base}/Videos/${itemId}/stream?${params.toString()}`;
  }

  imageUrl(itemId, type, maxHeight) {
    const t = type || 'Primary';
    const h = maxHeight ? `?maxHeight=${maxHeight}` : '';
    return `${this.base}/Items/${itemId}/Images/${t}${h}`;
  }
}

export default JellyfinClient;
