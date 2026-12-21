// CRT — front-end router, "remote" input, and the five screens.
//
// Views are templates (<template> in index.html), cloned into #screen when
// the state machine transitions. No framework: one <script type=module>,
// one state object, one event loop.

const $screen = document.getElementById('screen');
const $body = document.body;

const state = {
  view: 'boot',
  guide: { channels: [], sel: 0 },
  auth: { users: [], sel: 0, user: null, picking: false },
  settings: { stack: [] },
  player: { channel: null, overlayTimer: null, bugTimer: null, poll: null, stepTimer: null },
  theme: localStorage.getItem('crtTheme') || 'classic',
};

applyTheme(state.theme);
// Pad preference persists across reloads.
try { if (localStorage.getItem('crtPad') === '1') document.body.classList.add('show-pad'); } catch (_) {}
try { if (localStorage.getItem('crtEffect') === '0') document.body.classList.add('no-crt'); } catch (_) {}

// ---- helpers ---------------------------------------------------------------

function applyTheme(t) {
  $body.classList.remove('theme-classic', 'theme-monochrome', 'theme-matrix', 'theme-synthwave');
  $body.classList.add(`theme-${t}`);
  state.theme = t;
  try { localStorage.setItem('crtTheme', t); } catch (e) { /* ignore */ }
}

function render(tplId) {
  const tpl = document.getElementById(tplId);
  $screen.innerHTML = '';
  $screen.appendChild(tpl.content.cloneNode(true));
}

// One hls.js instance at a time. Point <video> at a URL — if it's an HLS
// manifest, hand it to hls.js (unless the browser plays HLS natively, like
// Safari and some webOS builds); otherwise it's a progressive source and
// we just set .src. Always tears down a previous instance first so channel
// changes don't leave a demuxer running against the old stream.
let __hls = null;
function attachStream(video, url) {
  if (__hls) { try { __hls.destroy(); } catch (_) {} __hls = null; }
  const isHls = /\.m3u8(?:\?|$)/.test(url);
  if (isHls && !video.canPlayType('application/vnd.apple.mpegurl') && window.Hls && window.Hls.isSupported()) {
    __hls = new window.Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
    __hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      // Fatal media/network error: dispatch a plain 'error' on the video
      // so the existing retry watchdog picks it up and reloads.
      try { video.dispatchEvent(new Event('error')); } catch (_) {}
    });
    __hls.loadSource(url);
    __hls.attachMedia(video);
  } else {
    video.src = url;
    video.load();
  }
}

async function api(path, init) {
  const r = await fetch(path, { credentials: 'same-origin', ...(init || {}) });
  if (r.status === 401) { throw new Error('unauth'); }
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (_) { /* ignore */ }
    throw new Error(msg);
  }
  return r.json();
}

// Whole-app fullscreen. Module scope so every view (guide chip, player
// chip, keyboard, whatever) can call it directly. iPhone Safari refuses
// requestFullscreen on anything but a <video>, so when the API is missing
// we tell the user to install CRT to the Home Screen — that's the only
// real whole-app fullscreen on iOS.
function toggleFullscreen() {
  const d = document;
  const el = d.documentElement;
  const inFs = d.fullscreenElement || d.webkitFullscreenElement;
  const exit = d.exitFullscreen || d.webkitExitFullscreen;
  const enter = el.requestFullscreen || el.webkitRequestFullscreen;
  if (inFs && exit) return exit.call(d);
  if (!enter) return showToast('For fullscreen: Share → Add to Home Screen, then open CRT from the Home Screen.');
  const p = enter.call(el);
  // Chrome/Firefox/Brave/Edge all return a Promise that rejects if the
  // browser blocks the request. We catch that to surface the hint instead
  // of letting the unhandled rejection silently vanish.
  if (p && typeof p.catch === 'function') p.catch(() => {
    showToast('Fullscreen refused. Try: Share → Add to Home Screen.');
  });
}

function showToast(text) {
  let t = document.querySelector('.crt-toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'crt-toast';
    document.body.appendChild(t);
  }
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.remove('show'), 4500);
}

function go(view) {
  state.view = view;
  $body.dataset.screen = view;
  if (view === 'boot') showBoot();
  else if (view === 'menu') showMenu();
  else if (view === 'guide') showGuide();
  else if (view === 'settings') showSettings();
  else if (view === 'player') showPlayer();
  else if (view === 'power') showPower();
}

// ---- boot ------------------------------------------------------------------

async function showBoot() {
  render('tpl-boot');
  // Just a splash, then straight to the guide. CRT is a shared TV: no login,
  // no profile picker — turn it on and it's playing.
  await delay(1200);
  go('guide');
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---- login (JF user picker) ------------------------------------------------


// ---- menu ------------------------------------------------------------------

function showMenu() {
  render('tpl-menu');
  const list = $screen.querySelector('[data-list="menu"]');
  let sel = 0;
  function paint() {
    list.querySelectorAll('li').forEach((li, i) => li.classList.toggle('sel', i === sel));
    const s = list.querySelector('li.sel');
    if (s) s.scrollIntoView({ block: 'nearest' });
  }
  paint();
  list.querySelectorAll('li').forEach((li, i) => {
    li.addEventListener('click', () => { sel = i; paint(); choose(li.dataset.act); });
  });
  function choose(act) {
    if (act === 'guide') go('guide');
    else if (act === 'settings') go('settings');
    else if (act === 'back') go('player');
  }
  const N = list.querySelectorAll('li').length;
  state.menuHandlers = {
    up()   { sel = (sel - 1 + N) % N; paint(); },
    down() { sel = (sel + 1) % N; paint(); },
    ok()   { const li = list.querySelectorAll('li')[sel]; choose(li.dataset.act); },
    back() { go(state.player.channel ? 'player' : 'guide'); },
  };
}

// POWER / RESTART: the TV just reboots to its own splash. No sign-in to
// return to — this is a shared feed.
function logout() {
  state.player.channel = null;
  location.reload();
}

// ---- guide -----------------------------------------------------------------

async function showGuide() {
  render('tpl-guide');
  const list = $screen.querySelector('[data-list="guide"]');
  list.innerHTML = `<li class="sel">LOADING…</li>`;

  let channels = [];
  try {
    const r = await api('/api/channels');
    channels = r.channels || [];
  } catch (e) {
    list.innerHTML = `<li class="sel">${escapeHtml(e.message)}</li>`;
    return;
  }
  state.guide.channels = channels;
  if (!channels.length) {
    list.innerHTML = `<li class="sel">No channels. Create /opt/crt/config/channels.json or sign in as a user who has libraries.</li>`;
    return;
  }

  // Keep selection aligned with the channel we're currently tuned to, if any.
  if (state.player.channel) {
    const idx = channels.findIndex(c => c.number === state.player.channel);
    if (idx >= 0) state.guide.sel = idx;
  } else {
    state.guide.sel = Math.min(state.guide.sel, channels.length - 1);
  }
  paint();

  function paint() {
    list.innerHTML = channels.map((c, i) => {
      const n = String(c.number).padStart(2, '0');
      const title = c.now ? c.now.name + (c.now.year ? ` (${c.now.year})` : '') : 'no content';
      const next = c.now && c.next[0] ? `Next: ${c.next[0].name}` : '';
      // The <small> next line is clamped in CSS to one line to keep rows
      // the same height regardless of title length — see guide-list rules.
      return `<li data-i="${i}" class="${i === state.guide.sel ? 'sel' : ''}">
        <span class="ch-num">${n}</span>
        <span class="ch-name">${escapeHtml(c.name)}</span>
        <span class="ch-now" title="${escapeHtml(title)}">
          <span class="ch-title">${escapeHtml(title)}</span>
          ${next ? `<small class="ch-next" title="${escapeHtml(next)}">${escapeHtml(next)}</small>` : ''}
        </span>
      </li>`;
    }).join('');
    list.querySelectorAll('li').forEach((li, i) => {
      li.addEventListener('click', () => {
        state.guide.sel = i;
        paint();
        tune(channels[i].number);
      });
    });
    const s = list.querySelector('li.sel');
    if (s) s.scrollIntoView({ block: 'nearest' });
  }

  state.guideHandlers = {
    up()   { state.guide.sel = (state.guide.sel - 1 + channels.length) % channels.length; paint(); },
    down() { state.guide.sel = (state.guide.sel + 1) % channels.length; paint(); },
    ok()   { tune(channels[state.guide.sel].number); },
    menu() { go('menu'); },
    back() {
      if (state.player.channel) go('player');
      else go('menu');
    },
  };

  const shell = $screen.querySelector('.guide-shell');
  if (shell) shell.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-key]');
    if (!btn) return;
    ev.stopPropagation();
    key(btn.dataset.key);
  });
}

// ---- player ----------------------------------------------------------------

async function tune(number) {
  if (state.player.channel === number && state.view === 'player') return; // no-op
  state.player.channel = number;
  go('player');
}

async function showPlayer() {
  if (!state.player.channel) { go('guide'); return; }
  render('tpl-player');
  const playerRoot = $screen.querySelector('.player');
  const video = $screen.querySelector('#video');
  const bug = $screen.querySelector('[data-el="bug"]');
  const bugNum = $screen.querySelector('[data-el="bugnum"]');
  const bugRating = $screen.querySelector('[data-el="bugrating"]');
  const overlay = $screen.querySelector('[data-el="overlay"]');
  const tuneNum = $screen.querySelector('[data-el="tuneNum"]');
  const tuneName = $screen.querySelector('[data-el="tuneName"]');
  const tuneTitle = $screen.querySelector('[data-el="tuneTitle"]');
  const audioCover = $screen.querySelector('[data-el="audioCover"]');
  const audioCoverTitle = $screen.querySelector('[data-el="audioCoverTitle"]');
  const audioCoverSub = $screen.querySelector('[data-el="audioCoverSub"]');
  const controls = $screen.querySelector('[data-el="controls"]');
  const piTitle = $screen.querySelector('[data-el="piTitle"]');
  const piSub = $screen.querySelector('[data-el="piSub"]');

  // One remote: collapsed by default. All controls (GUIDE, MENU, FULL,
  // CH+/-) live inside it; tap the FAB to expand, tap outside or the FAB
  // again to collapse. The FAB itself auto-hides after a quiet moment
  // and reappears on any tap of the player, so the show isn't blocked.
  const remote = $screen.querySelector('[data-el="remote"]');
  const closeRemote = () => { if (remote) remote.dataset.remote = 'closed'; };
  const openRemote = () => { if (remote) remote.dataset.remote = 'open'; };
  let remoteHideTimer = null;
  const REMOTE_HIDE_MS = 2500;
  function revealRemote() {
    if (!remote) return;
    remote.classList.add('visible');
    clearTimeout(remoteHideTimer);
    remoteHideTimer = setTimeout(() => {
      // Never hide while the panel is open.
      if (remote.dataset.remote !== 'open') remote.classList.remove('visible');
    }, REMOTE_HIDE_MS);
  }
  // Show once on arrival, and again on any tap of the player.
  revealRemote();
  playerRoot.addEventListener('pointerdown', revealRemote, { passive: true });
  playerRoot.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-key]');
    if (!btn) {
      // Tap outside the remote closes it.
      if (remote && remote.dataset.remote === 'open' && !ev.target.closest('.remote')) closeRemote();
      return;
    }
    ev.stopPropagation();
    const name = btn.dataset.key;
    if (name === 'remote-toggle') {
      remote.dataset.remote = remote.dataset.remote === 'open' ? 'closed' : 'open';
      if (remote.dataset.remote === 'open') {
        remote.classList.add('visible');
        clearTimeout(remoteHideTimer);
      } else {
        revealRemote();
      }
      return;
    }
    // The remote stays open until the user taps outside or the FAB again,
    // so kids can hit CH+/VOL+ repeatedly without reopening.
    if (name === 'volup') { adjustVolume(+0.1); return; }
    if (name === 'voldown') { adjustVolume(-0.1); return; }
    if (name === 'mute') { toggleMute(); return; }
    if (name === 'chup') return chanStep(+1);
    if (name === 'chdown') return chanStep(-1);
    if (name === 'fullscreen') return toggleFullscreen();
    // GUIDE / MENU leave the player entirely, so the remote naturally
    // disappears with the view change — no explicit close needed.
    if (name === 'guide') return go('guide');
    if (name === 'menu') return go('menu');
  });

  // Restore the last volume so the kid doesn't lose it between channels.
  try {
    const savedVol = parseFloat(localStorage.getItem('crtVolume'));
    if (!Number.isNaN(savedVol)) state.player.volume = Math.max(0, Math.min(1, savedVol));
  } catch (_) {}
  try {
    state.player.muted = localStorage.getItem('crtMuted') === '1';
  } catch (_) {}
  applyAudioState();

  function applyAudioState() {
    const v = document.getElementById('video');
    if (!v) return;
    if (typeof state.player.volume === 'number') v.volume = state.player.volume;
    v.muted = !!state.player.muted;
    if (remote) remote.classList.toggle('is-muted', !!state.player.muted);
  }
  function adjustVolume(delta) {
    const cur = typeof state.player.volume === 'number' ? state.player.volume : 1;
    const next = Math.max(0, Math.min(1, Math.round((cur + delta) * 10) / 10));
    state.player.volume = next;
    // Nudging the volume un-mutes so kids don't get stuck silent.
    state.player.muted = false;
    try { localStorage.setItem('crtVolume', String(next)); } catch (_) {}
    try { localStorage.setItem('crtMuted', '0'); } catch (_) {}
    applyAudioState();
    showVolumeBar(next);
  }
  function toggleMute() {
    state.player.muted = !state.player.muted;
    try { localStorage.setItem('crtMuted', state.player.muted ? '1' : '0'); } catch (_) {}
    applyAudioState();
  }
  function showVolumeBar(level) {
    let bar = playerRoot.querySelector('.vol-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'vol-bar';
      bar.innerHTML = '<i></i>';
      playerRoot.appendChild(bar);
    }
    bar.querySelector('i').style.width = Math.round(level * 100) + '%';
    bar.classList.add('show');
    clearTimeout(showVolumeBar._t);
    showVolumeBar._t = setTimeout(() => bar.classList.remove('show'), 1500);
  }

  let currentItemId = null;
  let currentExpiresAt = 0;
  let loadInFlight = false;
  // Guards the self-inflicted 'error' event that fires when chanStep blanks
  // the video source, and anything else that fires during the debounce
  // window. Mirrored on state so chanStep (outside this closure) can set it.
  const switching = () => state.player.switching === true;
  // iOS blocks autoplay with sound. If the first play() rejects, retry muted
  // and surface a one-tap "sound on" hint.
  function setAudioMode(isAudio, item) {
    playerRoot.classList.toggle('audio-mode', !!isAudio);
    audioCover.hidden = !isAudio;
    if (isAudio && item) {
      audioCoverTitle.textContent = item.name || '';
      const bits = [];
      if (item.year) bits.push(item.year);
      if (item.seriesName) bits.push(item.seriesName);
      audioCoverSub.textContent = bits.join(' · ');
    }
  }

  async function fetchNow() {
    try {
      const r = await api(`/api/channel/${state.player.channel}/now`);
      return r;
    } catch (e) {
      return null;
    }
  }

  function showTuneOverlay(tune) {
    const n = String(tune.channel).padStart(2, '0');
    tuneNum.textContent = n;
    tuneName.textContent = tune.channelName || '';
    tuneTitle.textContent = tune.item.name + (tune.item.year ? `  (${tune.item.year})` : '');
    bugNum.textContent = n;
    overlay.hidden = false;
    clearTimeout(state.player.overlayTimer);
    state.player.overlayTimer = setTimeout(() => { overlay.hidden = true; }, 2500);

    bug.classList.add('show');
    clearTimeout(state.player.bugTimer);
    state.player.bugTimer = setTimeout(() => bug.classList.remove('show'), 5000);
  }

  // Every call to load() increments this, and tryPlay captures it. If a
  // newer load comes in while we're still awaiting play() (very common on
  // rapid channel switches, because video.play() is a long-lived promise),
  // the stale tryPlay must bail — otherwise its catch-branch mutes the
  // element the newer load is working on.
  let loadGen = 0;
  async function tryPlay(gen) {
    try {
      await video.play();
      return true;
    } catch (e) {
      if (gen !== loadGen) return false;
      // Autoplay with sound blocked. Fall back to muted + arm a one-click
      // "unmute" the user triggers by tapping anywhere on the player.
      try {
        if (gen !== loadGen) return false;
        video.muted = true;
        await video.play();
        if (gen !== loadGen) return false;
        const unmute = () => {
          video.muted = false;
          video.volume = 1;
          playerRoot.removeEventListener('click', unmute, true);
        };
        playerRoot.addEventListener('click', unmute, true);
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  async function load(initial, attempts) {
    if (loadInFlight) return;
    if (switching() && !initial) return;
    // A previous showPlayer's closure may still hold event timers (notably the
    // 2s-delayed 'error' handler) pointing at the now-detached <video>. When
    // that fires on the old closure, bail — otherwise it resumes a detached
    // element and plays audio invisibly in the background.
    if (video !== document.getElementById('video')) return;
    loadInFlight = true;
    const myGen = ++loadGen;
    try {
      const tune = await fetchNow();
      if (myGen !== loadGen) return; // a newer load() superseded us
      if (!tune) {
        if ((attempts || 0) >= 3 && initial) {
          // Channel truly empty on first load — bounce back to the guide so
          // nothing hangs.
          go('guide');
          return;
        }
        setTimeout(() => { loadInFlight = false; load(initial, (attempts || 0) + 1); }, 2500);
        return; // leave loadInFlight set until retry fires
      }
      const sameItem = tune.item.id === currentItemId;
      currentItemId = tune.item.id;
      // Mirror onto module-scope state so chanStep (outside this closure)
      // can save the resume position for the channel we're leaving.
      state.player.lastItemId = tune.item.id;
      currentExpiresAt = Date.now() + Math.max(2000, tune.remainingSec * 1000);

      // DVR-style resume: if we have a saved position for this channel on
      // the same item, prefer whichever is further along — the saved spot
      // (so you keep watching where you were) or the wall-clock offset
      // (so leaving for hours still catches you up). We never go backward.
      const saved = readResume(tune.channel);
      if (saved && saved.itemId === tune.item.id && saved.t > tune.item.offsetSec + 2) {
        tune.item.offsetSec = saved.t;
        const u = new URL(tune.streamUrl, location.origin);
        u.searchParams.set('t', String(Math.floor(saved.t)));
        tune.streamUrl = u.pathname + '?' + u.searchParams.toString();
      }

      if (initial || !sameItem) {
        const isAudio = /^(Audio|AudioBook)$/i.test(tune.item.type || '');
        setAudioMode(isAudio, tune.item);
        attachStream(video, tune.streamUrl);
        // chanStep mutes mid-switch so overlapping taps don't layer sound;
        // after the new source loads we try to come back with sound on.
        video.muted = false;
        showTuneOverlay(tune);
        bugRating.textContent = tune.item.rating || '';
      }
      // Always keep the portrait info strip current, even on same-item
      // refreshes — it's how a phone user sees "what's on".
      piTitle.textContent = tune.item.name;
      const subBits = [`CH ${String(tune.channel).padStart(2,'0')} · ${tune.channelName}`];
      if (tune.item.year) subBits.push(tune.item.year);
      piSub.textContent = subBits.join(' · ');
      // Clear the guard BEFORE awaiting play — tryPlay can hang for seconds
      // while the transcode warms up, and we don't want that to swallow the
      // next user tap.
      loadInFlight = false;
      if (initial || !sameItem) await tryPlay(myGen);
      return;
    } finally {
      loadInFlight = false;
    }
  }

  // Expose this closure's load to chanStep so channel changes reuse the same
  // <video> element — a real TV keeps one tuner, it just points at a new
  // station. Re-rendering per change caused seams and a race where detached
  // elements kept playing audio.
  state.player.loadFn = load;

  await load('first');

  // Watchdog: catch item-boundary transitions even if the <video> doesn't
  // fire 'ended' (direct-play, bad duration, network blip, etc.).
  clearInterval(state.player.poll);
  state.player.poll = setInterval(() => {
    if (state.view !== 'player' || switching()) return;
    if (Date.now() + 500 > currentExpiresAt) load(false);
  }, 5000);

  // Save the DVR resume point every few seconds so returning to the
  // channel later picks up here instead of jumping ahead on the clock.
  clearInterval(state.player.savePoll);
  state.player.savePoll = setInterval(() => {
    if (state.view !== 'player' || switching()) return;
    if (!currentItemId || !state.player.channel) return;
    const t = Math.floor(video.currentTime || 0);
    if (t > 1) writeResume(state.player.channel, currentItemId, t);
  }, 5000);
  // Also save on pause (which fires when the user leaves the view, hides
  // the tab, or hits MENU/GUIDE) so short bounces still round-trip.
  video.addEventListener('pause', () => {
    if (!currentItemId || !state.player.channel) return;
    const t = Math.floor(video.currentTime || 0);
    if (t > 1) writeResume(state.player.channel, currentItemId, t);
  });

  // Also react to the natural end of a file. Null the item id first so load()
  // treats whatever the server returns as a fresh tune — otherwise an item
  // that ends slightly early (transcode truncation) would match sameItem and
  // leave us parked on a dead stream. Both handlers no-op while a channel
  // change is in flight; chanStep intentionally drops the src to kill audio.
  video.addEventListener('ended', () => {
    if (switching() || state.view !== 'player') return;
    // Finished the item — clear its resume so the next tune-in doesn't
    // seek back to the very end.
    if (state.player.channel) clearResume(state.player.channel);
    currentItemId = null;
    currentExpiresAt = 0;
    load(false);
  });
  video.addEventListener('error', () => setTimeout(() => {
    if (switching() || state.view !== 'player') return;
    currentItemId = null;
    currentExpiresAt = 0;
    load(false);
  }, 2000));

  state.playerHandlers = {
    up()   { chanStep(+1); },
    down() { chanStep(-1); },
    chup() { chanStep(+1); },
    chdown() { chanStep(-1); },
    ok()   { go('guide'); },
    back() { go('guide'); },
    menu() { go('menu'); },
    number(d) { pushDigit(d); },
  };
}

let digitBuffer = '';
let digitTimer = null;
function pushDigit(d) {
  digitBuffer += String(d);
  clearTimeout(digitTimer);
  digitTimer = setTimeout(() => {
    const n = Number(digitBuffer);
    digitBuffer = '';
    const chans = state.guide.channels;
    const target = chans.find(c => c.number === n);
    if (target) { state.player.channel = n; go('player'); }
  }, 900);
}

// DVR resume: one entry per channel in localStorage, with a 48h TTL so a
// position that's hours stale doesn't resurrect a since-rotated playlist.
const RESUME_TTL_MS = 48 * 60 * 60 * 1000;
function resumeKey(channel) { return 'crtResume:' + channel; }
function readResume(channel) {
  try {
    const raw = localStorage.getItem(resumeKey(channel));
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || !v.itemId || typeof v.t !== 'number') return null;
    if (Date.now() - (v.ts || 0) > RESUME_TTL_MS) return null;
    return v;
  } catch (_) { return null; }
}
function writeResume(channel, itemId, t) {
  try {
    localStorage.setItem(resumeKey(channel), JSON.stringify({ itemId, t, ts: Date.now() }));
  } catch (_) {}
}
function clearResume(channel) {
  try { localStorage.removeItem(resumeKey(channel)); } catch (_) {}
}

function chanStep(dir) {
  const chans = state.guide.channels;
  if (!chans.length) { go('guide'); return; }
  const idx = chans.findIndex(c => c.number === state.player.channel);
  const next = chans[((idx >= 0 ? idx : 0) + dir + chans.length) % chans.length];
  // Save the outgoing channel's position before switching away.
  const outVid = document.getElementById('video');
  if (outVid && state.player.channel) {
    const t = Math.floor(outVid.currentTime || 0);
    const itemId = state.player.lastItemId;
    if (t > 1 && itemId) writeResume(state.player.channel, itemId, t);
  }
  state.player.channel = next.number;
  state.guide.sel = chans.indexOf(next);

  // Live feedback: channel bug flips immediately, even though the actual
  // tune is still debounced. This is the TV-remote feel — the number on
  // screen tracks the button mash.
  const bugNum = document.querySelector('[data-el="bugnum"]');
  if (bugNum) bugNum.textContent = String(next.number).padStart(2, '0');

  // Short mute of the current audio so rapid taps don't layer sound while
  // the user is still deciding. We don't blow the src away — that detaches
  // nothing and avoids the self-inflicted 'error' race.
  const v = document.getElementById('video');
  if (v) { try { v.muted = true; } catch (_) {} }

  // Debounce the real re-tune. No re-render; the existing player view just
  // asks its own load() to pull the new channel's stream.
  state.player.switching = true;
  clearTimeout(state.player.stepTimer);
  state.player.stepTimer = setTimeout(() => {
    state.player.stepTimer = null;
    state.player.switching = false;
    const load = state.player.loadFn;
    if (typeof load === 'function') load(true);
    else showPlayer();
  }, 350);
}

// ---- settings tree ---------------------------------------------------------

const SETTINGS_TREE = {
  root: {
    head: 'SETTINGS',
    items: [
      { label: 'THEME', value: () => state.theme.toUpperCase(), act: 'cycle-theme' },
      { label: 'CRT EFFECT', value: () => document.body.classList.contains('no-crt') ? 'OFF' : 'ON', act: 'toggle-crt' },
      { label: 'ON-SCREEN REMOTE', value: () => document.body.classList.contains('show-pad') ? 'ON' : 'OFF', act: 'toggle-pad' },
      { label: 'RESTART PLAYER', value: '', act: 'restart' },
      { label: 'BACK', value: '', act: 'back' },
    ],
  },
};

const THEMES = ['classic', 'monochrome', 'matrix', 'synthwave'];

function showSettings() {
  if (!state.settings.stack.length) state.settings.stack = [{ node: 'root', sel: 0 }];
  paintSettings();
}

function paintSettings() {
  const frame = state.settings.stack[state.settings.stack.length - 1];
  const node = SETTINGS_TREE[frame.node];
  render('tpl-settings');
  $screen.querySelector('[data-el="head"]').textContent = node.head;
  const list = $screen.querySelector('[data-list="settings"]');
  list.innerHTML = node.items.map((it, i) => {
    const val = typeof it.value === 'function' ? it.value() : it.value;
    return `<li data-i="${i}" class="${i === frame.sel ? 'sel' : ''}"><span style="flex:1">${escapeHtml(it.label)}</span><span>${escapeHtml(val)}</span></li>`;
  }).join('');
  list.querySelectorAll('li').forEach(li => {
    li.addEventListener('click', () => { frame.sel = Number(li.dataset.i); doSettingsAct(); });
  });
  const s = list.querySelector('li.sel');
  if (s) s.scrollIntoView({ block: 'nearest' });

  state.settingsHandlers = {
    up()   { frame.sel = (frame.sel - 1 + node.items.length) % node.items.length; paintSettings(); },
    down() { frame.sel = (frame.sel + 1) % node.items.length; paintSettings(); },
    left() { if (node.items[frame.sel].act === 'cycle-theme') cycleTheme(-1); },
    right(){ if (node.items[frame.sel].act === 'cycle-theme') cycleTheme(+1); },
    ok()   { doSettingsAct(); },
    back() { settingsBack(); },
  };
}

function doSettingsAct() {
  const frame = state.settings.stack[state.settings.stack.length - 1];
  const item = SETTINGS_TREE[frame.node].items[frame.sel];
  const act = item.act;
  if (!act) return;
  if (act === 'back') return settingsBack();
  if (act === 'power') return logout();
  if (act === 'reset') { try { localStorage.clear(); } catch (_) {} applyTheme('classic'); paintSettings(); return; }
  if (act === 'restart') { location.reload(); return; }
  if (act === 'cycle-theme') { cycleTheme(+1); paintSettings(); return; }
  if (act === 'toggle-pad') {
    document.body.classList.toggle('show-pad');
    try { localStorage.setItem('crtPad', document.body.classList.contains('show-pad') ? '1' : '0'); } catch (_) {}
    paintSettings();
    return;
  }
  if (act === 'toggle-crt') {
    document.body.classList.toggle('no-crt');
    try { localStorage.setItem('crtEffect', document.body.classList.contains('no-crt') ? '0' : '1'); } catch (_) {}
    paintSettings();
    return;
  }
  if (act.startsWith('sub:')) {
    state.settings.stack.push({ node: act.slice(4), sel: 0 });
    paintSettings();
  }
}

function settingsBack() {
  if (state.settings.stack.length > 1) {
    state.settings.stack.pop();
    paintSettings();
  } else {
    state.settings.stack = [];
    go(state.player.channel ? 'player' : 'guide');
  }
}

function cycleTheme(dir) {
  const i = THEMES.indexOf(state.theme);
  const n = (i + dir + THEMES.length) % THEMES.length;
  applyTheme(THEMES[n]);
}

function showPower() { logout(); }

// ---- input routing (one keyboard + touch pad handler) ----------------------

function activeHandlers() {
  switch (state.view) {
    case 'menu': return state.menuHandlers;
    case 'guide': return state.guideHandlers;
    case 'player': return state.playerHandlers;
    case 'settings': return state.settingsHandlers;
    default: return {};
  }
}

function key(name, payload) {
  const h = activeHandlers() || {};
  if (name === 'number' && typeof h.number === 'function') return h.number(payload);
  if (typeof h[name] === 'function') return h[name]();
  // Global fallbacks: MENU opens the menu, BACK on most screens leaves,
  // FULLSCREEN works from any view.
  if (name === 'menu') return go('menu');
  if (name === 'fullscreen') return toggleFullscreen();
  if (name === 'back') {
    if (state.player.channel && state.view !== 'player') return go('player');
    return go('guide');
  }
}

window.addEventListener('keydown', (ev) => {
  // Don't swallow typing in the password box.
  const ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
    if (ev.key === 'Escape') key('back');
    return;
  }
  switch (ev.key) {
    case 'ArrowUp':    ev.preventDefault(); key('up'); return;
    case 'ArrowDown':  ev.preventDefault(); key('down'); return;
    case 'ArrowLeft':  ev.preventDefault(); key('left'); return;
    case 'ArrowRight': ev.preventDefault(); key('right'); return;
    case 'Enter':      ev.preventDefault(); key('ok'); return;
    case ' ':          ev.preventDefault(); key('ok'); return;
    case 'Backspace':
    case 'Escape':     ev.preventDefault(); key('back'); return;
    case 'm': case 'M': key('menu'); return;
    case '+': case '=': key('chup'); return;
    case '-': case '_': key('chdown'); return;
  }
  if (/^[0-9]$/.test(ev.key)) { key('number', Number(ev.key)); }
});

document.getElementById('pad').addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-key]');
  if (!t) return;
  key(t.dataset.key);
});

// ---- utils -----------------------------------------------------------------

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// ---- Google Cast sender ----------------------------------------------------
// The CAST button in the remote shows up once the SDK reports a receiver on
// the LAN. Tapping it starts a session, and from then on every tune / volume
// / mute change is also shipped across the custom namespace so the TV stays
// in sync with the phone.
const CAST_APP_ID = '898D7FB9';
const CAST_NS = 'urn:x-cast:app.crt';
const cast_ = { session: null, available: false };

window['__onGCastApiAvailable'] = function (ok) {
  if (!ok || !window.cast || !window.cast.framework) return;
  const api = cast.framework.CastContext.getInstance();
  api.setOptions({
    receiverApplicationId: CAST_APP_ID,
    autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  api.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, (e) => {
    cast_.available = e.castState !== cast.framework.CastState.NO_DEVICES_AVAILABLE;
    reflectCastButton(e.castState);
  });
  api.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
    if (e.sessionState === cast.framework.SessionState.SESSION_STARTED
        || e.sessionState === cast.framework.SessionState.SESSION_RESUMED) {
      cast_.session = api.getCurrentSession();
      castSendCurrent();
      // Receiver forwards TV-remote key presses back here so Google TV users
      // can drive CH+/- and the guide without touching their phone.
      try {
        cast_.session.addMessageListener(CAST_NS, (_ns, msgStr) => {
          let msg; try { msg = JSON.parse(msgStr); } catch (_) { return; }
          if (msg && msg.kind === 'key') handleCastKey(msg.key);
        });
      } catch (_) {}
    }
    if (e.sessionState === cast.framework.SessionState.SESSION_ENDED) {
      cast_.session = null;
    }
    reflectCastButton(api.getCastState());
  });
};

function reflectCastButton(castState) {
  const btns = document.querySelectorAll('[data-key="cast"]');
  const connected = castState === cast.framework.CastState.CONNECTED;
  btns.forEach(btn => {
    btn.hidden = castState === cast.framework.CastState.NO_DEVICES_AVAILABLE;
    const lbl = btn.querySelector('[data-el="cast-label"]');
    if (lbl) lbl.textContent = connected ? 'ON TV' : 'CAST';
    btn.classList.toggle('on', connected);
  });
}

async function castSendCurrent() {
  if (!cast_.session || !state.player.channel) return;
  try {
    const r = await fetch(`/api/channel/${state.player.channel}/now`, { credentials: 'include' });
    if (!r.ok) return;
    const tune = await r.json();
    // Receiver needs an absolute URL — it's on cast.google.com's domain or
    // the Chromecast's own device origin, so our /stream path alone won't do.
    const absUrl = new URL(tune.streamUrl, location.origin).toString();
    cast_.session.sendMessage(CAST_NS, {
      kind: 'tune',
      url: absUrl,
      channel: tune.channel,
      channelName: tune.channelName,
      title: tune.item.name + (tune.item.year ? ` (${tune.item.year})` : ''),
      year: tune.item.year,
      rating: tune.item.rating,
      offsetSec: tune.item.offsetSec,
    });
  } catch (e) { console.warn('cast tune failed', e); }
}

function castSendVolume(level) {
  if (!cast_.session) return;
  try { cast_.session.sendMessage(CAST_NS, { kind: 'volume', level }); } catch (_) {}
}
function castSendMuted(muted) {
  if (!cast_.session) return;
  try { cast_.session.sendMessage(CAST_NS, { kind: 'muted', muted }); } catch (_) {}
}

function handleCastKey(k) {
  // Up/down flip the channel; Enter/Back open the guide. Phone-side state
  // changes trigger castSendCurrent() automatically via chanStep/go.
  switch (k) {
    case 'ArrowUp':   case 'ArrowRight': return chanStep(+1);
    case 'ArrowDown': case 'ArrowLeft':  return chanStep(-1);
    case 'Enter':     return go('guide');
    case 'Escape':    case 'Backspace': return go('guide');
  }
}

// When the player tunes a new item, mirror it to the TV.
const _origLoadFnSet = Object.getOwnPropertyDescriptor(state.player, 'loadFn');
// Simpler: hook chanStep / tune() by observing state.player.channel.
// We'll just call castSendCurrent after chanStep's debounce, and after the
// initial load finishes — both route through load() which sets lastItemId.
let _lastCastChannel = null, _lastCastItem = null;
setInterval(() => {
  if (!cast_.session) return;
  if (state.view !== 'player') return;
  const ch = state.player.channel;
  const it = state.player.lastItemId;
  if (!ch || !it) return;
  if (ch === _lastCastChannel && it === _lastCastItem) return;
  _lastCastChannel = ch;
  _lastCastItem = it;
  castSendCurrent();
}, 1200);

// Clicking the CAST button starts a session via Cast framework's own dialog.
document.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-key="cast"]');
  if (!btn) return;
  ev.stopPropagation();
  try { cast.framework.CastContext.getInstance().requestSession(); } catch (e) { console.warn(e); }
});

// Kick off.
go('boot');
