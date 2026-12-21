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
    // HLS. Progressive MP4 transcodes from Jellyfin have the moov atom at
    // the end of the stream (the duration isn't known up front), and LG
    // webOS Chromium can't decode video until it reads moov — audio plays
    // fine from in-band packets, picture stays black. HLS sidesteps the
    // problem: Jellyfin emits one MPEG-TS segment at a time with a tiny
    // in-band header, no end-of-file dependency.
    return this.streamHlsManifestUrl(itemId, token, startSeconds);
  }

  streamHlsManifestUrl(itemId, token, startSeconds) {
    const p = new URLSearchParams({
      api_key: token,
      MediaSourceId: itemId,
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      Container: 'ts',
      SegmentContainer: 'ts',
      Profile: 'main',
      Level: '40',
      VideoBitRate: '8000000',
      AudioBitRate: '192000',
      MaxAudioChannels: '2',
      TranscodingMaxAudioChannels: '2',
      MaxWidth: '1920',
      MaxHeight: '1080',
      MaxFramerate: '30',
      BreakOnNonKeyFrames: 'true',
      MinSegments: '1',
      SubtitleMethod: 'Encode',
    });
    if (startSeconds && startSeconds > 0) {
      p.set('StartTimeTicks', String(Math.floor(startSeconds * 1e7)));
    }
    return `${this.base}/Videos/${itemId}/main.m3u8?${p.toString()}`;
  }

  // Build the upstream URL for an arbitrary /Videos/{id}/{subpath} —
  // segment fetches from the HLS manifest end up here. We re-sign the
  // request with the service token; everything else the client sent
  // (runtime ticks, segment index, etc.) rides along in the query string.
  proxyVideoUrl(itemId, subpath, queryString, token) {
    const qs = new URLSearchParams(queryString || '');
    qs.set('api_key', token);
    return `${this.base}/Videos/${itemId}/${subpath}?${qs.toString()}`;
  }

  imageUrl(itemId, type, maxHeight) {
    const t = type || 'Primary';
    const h = maxHeight ? `?maxHeight=${maxHeight}` : '';
    return `${this.base}/Items/${itemId}/Images/${t}${h}`;
  }
}

export default JellyfinClient;
