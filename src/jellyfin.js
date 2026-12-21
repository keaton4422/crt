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
  // (RunTimeTicks) and display (title, year, rating, images). Audio and
  // AudioBook land here too — a <video> element plays them as audio-only, so
  // the Family Books library becomes a listen-while-you-wait channel.
  async libraryItems(userId, parentId, token, deviceId) {
    const fields = 'Overview,PremiereDate,ProductionYear,RunTimeTicks,OfficialRating,ParentIndexNumber,IndexNumber,AlbumArtist,Album,SeriesName';
    const url = `/Users/${userId}/Items?ParentId=${encodeURIComponent(parentId)}` +
                `&IncludeItemTypes=Movie,Episode,Video,MusicVideo,Audio,AudioBook` +
                `&Recursive=true&Fields=${fields}&EnableUserData=false&EnableImages=false` +
                `&Limit=5000`;
    const j = await this._get(url, token, deviceId);
    return (j && j.Items) || [];
  }

  // Give the browser two URLs: an HLS manifest (so Jellyfin can transcode a
  // .mkv on the fly to something a phone browser can play) and a raw-stream
  // fallback for when hls.js isn't loaded. Audio items route through /Audio,
  // which direct-plays mp3/m4a/m4b without transcoding.
  streamUrl(itemId, token, startSeconds, isAudio) {
    if (isAudio) {
      // /universal needs a device profile to decide what to transcode;
      // stream.mp3 just returns the file as MP3 (transcoding if the source is
      // m4a/m4b/flac). Fine for audiobooks and music.
      const params = new URLSearchParams({
        api_key: token,
        AudioCodec: 'mp3',
        AudioBitrate: '192000',
      });
      if (startSeconds && startSeconds > 0) {
        params.set('StartTimeTicks', String(Math.floor(startSeconds * 1e7)));
      }
      return `${this.base}/Audio/${itemId}/stream.mp3?${params.toString()}`;
    }
    // Progressive MP4. Jellyfin transcodes a .mkv (or anything else) into a
    // muxed MP4 the browser can play. The server proxies the bytes so the
    // whole experience stays same-origin: no CSP widening, no CORS on the
    // Jellyfin side, works identically on LAN and through Cloudflare.
    // LG webOS browsers before webOS 6 rejected H.264 High Profile in the
    // <video> element (audio decoded, video stayed black) and older firmware
    // choked on 10-bit HDR or HEVC passthrough. Force Main @ L4.0, 1080p
    // ceiling, 8-bit 4:2:0 — the lowest-common-denominator every webOS,
    // Chromecast and desktop browser can decode.
    const p = new URLSearchParams({
      api_key: token,
      Container: 'mp4',
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      VideoBitrate: '8000000',
      AudioBitrate: '192000',
      MaxAudioChannels: '2',
      TranscodingMaxAudioChannels: '2',
      MaxWidth: '1920',
      MaxHeight: '1080',
      MaxFramerate: '30',
      'h264-profile': 'main,baseline',
      'h264-level': '40',
      Static: 'false',
      SubtitleMethod: 'Encode',
    });
    if (startSeconds && startSeconds > 0) {
      p.set('StartTimeTicks', String(Math.floor(startSeconds * 1e7)));
    }
    return `${this.base}/Videos/${itemId}/stream.mp4?${p.toString()}`;
  }

  imageUrl(itemId, type, maxHeight) {
    const t = type || 'Primary';
    const h = maxHeight ? `?maxHeight=${maxHeight}` : '';
    return `${this.base}/Items/${itemId}/Images/${t}${h}`;
  }
}

export default JellyfinClient;
