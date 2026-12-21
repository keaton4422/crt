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

// Pool of channel streams: keep up to POOL_MAX recently-tuned channels
// playing in the background (muted, hidden) so flipping back to one is
// instant and the show kept airing like a real broadcast. Each entry
// owns its own <video> element and hls.js instance, so the active video
// just swaps DOM visibility — no transcode warm-up.
const CHANNEL_POOL_MAX = 3;
const channelPool = new Map(); // channel -> entry
// What's currently on-screen. Set by promoteEntry. Null before showPlayer.
let activeEntry = null;
// Debug hooks for the browser console.
if (typeof window !== 'undefined') {
  window.__crt = {
    pool: channelPool,
    activeEntry: () => activeEntry,
  };
}

function attachStreamTo(entry, url) {
  if (entry.hls) { try { entry.hls.destroy(); } catch (_) {} entry.hls = null; }
  const v = entry.video;
  const isHls = /\.m3u8(?:\?|$)/.test(url);
  if (isHls && !v.canPlayType('application/vnd.apple.mpegurl') && window.Hls && window.Hls.isSupported()) {
    const hls = new window.Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
    hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      // Fatal media/network error: dispatch a plain 'error' on the video
      // so the active-channel watchdog picks it up and reloads.
      try { v.dispatchEvent(new Event('error')); } catch (_) {}
    });
    hls.loadSource(url);
    hls.attachMedia(v);
    entry.hls = hls;
  } else {
    v.src = url;
    v.load();
  }
}

function teardownEntry(entry) {
  if (!entry) return;
  try { if (entry.hls) entry.hls.destroy(); } catch (_) {}
  entry.hls = null;
  try { entry.video.pause(); entry.video.removeAttribute('src'); entry.video.load(); } catch (_) {}
  try { entry.video.remove(); } catch (_) {}
}

function evictColdestEntries() {
  if (channelPool.size <= CHANNEL_POOL_MAX) return;
  // Pick the entries that aren't the active one, oldest-first.
  const candidates = [];
  for (const [k, e] of channelPool) {
    if (e === activeEntry) continue;
    candidates.push([k, e]);
  }
  candidates.sort((a, b) => (a[1].lastSeenAt || 0) - (b[1].lastSeenAt || 0));
  while (channelPool.size > CHANNEL_POOL_MAX && candidates.length) {
    const [k, e] = candidates.shift();
    channelPool.delete(k);
    teardownEntry(e);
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
  const stage = $screen.querySelector('#video-stage');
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
    const v = activeEntry && activeEntry.video;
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

  // Create-or-reuse a pool entry for the given channel. The entry owns its
  // own <video> and (optionally) hls.js instance. Freshly-created entries
  // are hidden+muted until promoteEntry puts them on screen. When the user
  // bounced out to the guide and back, the pool survived but the stage DIV
  // was recreated; this re-parents orphaned videos into the new stage.
  function getEntry(channel) {
    let entry = channelPool.get(channel);
    if (entry) {
      if (entry.video.parentNode !== stage) stage.appendChild(entry.video);
      return entry;
    }
    const v = document.createElement('video');
    v.playsInline = true;
    v.autoplay = true;
    v.hidden = true;
    v.muted = true;
    v.className = 'player-video';
    stage.appendChild(v);
    entry = { channel, video: v, hls: null, itemId: null, expiresAt: 0, lastSeenAt: Date.now() };
    attachEntryHandlers(entry);
    channelPool.set(channel, entry);
    return entry;
  }
  // On re-entry to the player view, re-parent any surviving pool videos
  // so their continuing playback shows up on the fresh stage.
  for (const entry of channelPool.values()) {
    if (entry.video.parentNode !== stage) stage.appendChild(entry.video);
  }
  // Each pooled <video> listens for its own events, but only the active
  // one drives the retry / item-boundary / resume-save logic. The checks
  // make the handlers safe to leave attached across promotions.
  function attachEntryHandlers(entry) {
    const v = entry.video;
    v.addEventListener('playing', () => {
      if (entry !== activeEntry) return;
      // Hide the "CH 0X" splash now that we have real frames.
      if (overlay) overlay.hidden = true;
      clearTimeout(state.player.overlayTimer);
    });
    v.addEventListener('ended', () => {
      if (entry !== activeEntry) return;
      if (switching() || state.view !== 'player') return;
      if (state.player.channel) clearResume(state.player.channel);
      entry.itemId = null;
      currentItemId = null;
      currentExpiresAt = 0;
      load(false);
    });
    v.addEventListener('error', () => setTimeout(() => {
      if (entry !== activeEntry) return;
      if (switching() || state.view !== 'player') return;
      entry.itemId = null;
      currentItemId = null;
      currentExpiresAt = 0;
      load(false);
    }, 2000));
    v.addEventListener('pause', () => {
      if (entry !== activeEntry) return;
      if (!entry.itemId || !state.player.channel) return;
      const t = Math.floor(v.currentTime || 0);
      if (t > 1) writeResume(state.player.channel, entry.itemId, t);
    });
  }
  // Put the given entry on screen: show + unmute (subject to user mute),
  // stash whatever was previously active, update the module-level state
  // the save poller and Cast bridge both read.
  function promoteEntry(entry) {
    if (activeEntry && activeEntry !== entry) {
      activeEntry.video.hidden = true;
      activeEntry.video.muted = true;
      activeEntry.lastSeenAt = Date.now();
    }
    activeEntry = entry;
    entry.lastSeenAt = Date.now();
    entry.video.hidden = false;
    applyAudioState();
    currentItemId = entry.itemId;
    currentExpiresAt = entry.expiresAt;
    evictColdestEntries();
  }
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
    // The 'playing' handler hides the overlay the moment real frames
    // appear; the timer is a hard ceiling so the splash never gets
    // stuck if a stream dies mid-load.
    clearTimeout(state.player.overlayTimer);
    state.player.overlayTimer = setTimeout(() => { overlay.hidden = true; }, 10000);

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
  async function tryPlay(entry, gen) {
    const v = entry.video;
    try {
      await v.play();
      return true;
    } catch (e) {
      if (gen !== loadGen) return false;
      // Autoplay with sound blocked. Fall back to muted + arm a one-click
      // "unmute" the user triggers by tapping anywhere on the player.
      try {
        if (gen !== loadGen) return false;
        v.muted = true;
        await v.play();
        if (gen !== loadGen || entry !== activeEntry) return false;
        const unmute = () => {
          v.muted = false;
          v.volume = 1;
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
    // The player view may have been torn down (user hit GUIDE/MENU) between
    // the debounce setTimeout and this call. Drop the load; the old pooled
    // entries can keep playing in the background until they're evicted.
    if (!stage.isConnected) return;
    loadInFlight = true;
    const myGen = ++loadGen;
    const channel = state.player.channel;
    try {
      const tune = await fetchNow();
      if (myGen !== loadGen) return; // a newer load() superseded us
      if (channel !== state.player.channel) return; // user flipped again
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
      const entry = getEntry(channel);
      const sameItem = entry.itemId === tune.item.id;
      // Promote FIRST so the user immediately sees whatever the pooled
      // video was holding (previous channel's content, still airing).
      // If the entry's already on the right item, we're done after this.
      promoteEntry(entry);
      state.player.lastItemId = tune.item.id;

      if (!sameItem) {
        // Different item — new transcode needed. Resume logic: prefer
        // saved position only if it's further along than wall-clock
        // (never go backward on a tune-in).
        const saved = readResume(tune.channel);
        if (saved && saved.itemId === tune.item.id && saved.t > tune.item.offsetSec + 2) {
          tune.item.offsetSec = saved.t;
          const u = new URL(tune.streamUrl, location.origin);
          u.searchParams.set('t', String(Math.floor(saved.t)));
          tune.streamUrl = u.pathname + '?' + u.searchParams.toString();
        }
        entry.itemId = tune.item.id;
        entry.expiresAt = Date.now() + Math.max(2000, tune.remainingSec * 1000);
        currentItemId = tune.item.id;
        currentExpiresAt = entry.expiresAt;

        const isAudio = /^(Audio|AudioBook)$/i.test(tune.item.type || '');
        setAudioMode(isAudio, tune.item);
        attachStreamTo(entry, tune.streamUrl);
        showTuneOverlay(tune);
        bugRating.textContent = tune.item.rating || '';
      } else {
        // Same item — refresh the schedule window and keep playing.
        entry.expiresAt = Date.now() + Math.max(2000, tune.remainingSec * 1000);
        currentExpiresAt = entry.expiresAt;
      }
      // Always keep the portrait info strip current.
      piTitle.textContent = tune.item.name;
      const subBits = [`CH ${String(tune.channel).padStart(2,'0')} · ${tune.channelName}`];
      if (tune.item.year) subBits.push(tune.item.year);
      piSub.textContent = subBits.join(' · ');
      // Clear the guard BEFORE awaiting play — tryPlay can hang for seconds
      // while the transcode warms up, and we don't want that to swallow the
      // next user tap.
      loadInFlight = false;
      if (!sameItem) await tryPlay(entry, myGen);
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
  // (Per-element 'ended' / 'error' / 'pause' handlers live on each pool
  // entry; they already save on pause and no-op when not the active one.)
  clearInterval(state.player.savePoll);
  state.player.savePoll = setInterval(() => {
    if (state.view !== 'player' || switching()) return;
    const e = activeEntry;
    if (!e || !e.itemId || !state.player.channel) return;
    const t = Math.floor(e.video.currentTime || 0);
    if (t > 1) writeResume(state.player.channel, e.itemId, t);
  }, 5000);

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
  // Save the outgoing channel's resume point so a flip beyond the pool's
  // lifetime still picks up near where the viewer left.
  if (activeEntry && state.player.channel) {
    const t = Math.floor(activeEntry.video.currentTime || 0);
    if (t > 1 && activeEntry.itemId) writeResume(state.player.channel, activeEntry.itemId, t);
  }
  state.player.channel = next.number;
  state.guide.sel = chans.indexOf(next);

  // Live feedback: the channel bug flips immediately even while the real
  // tune is still debounced. This is the TV-remote feel — the number on
  // screen tracks the button mash.
  const bugNum = document.querySelector('[data-el="bugnum"]');
  if (bugNum) bugNum.textContent = String(next.number).padStart(2, '0');

  // If the target channel is already warm in the pool, promote it now
  // for instant swap — the real load() still runs after the debounce to
  // catch up with the wall-clock schedule and refresh the info strip.
  // The outgoing channel's video stays alive in the background (muted
  // and hidden) so flipping back to it is instant too.
  const warm = channelPool.get(next.number);
  if (warm) {
    if (activeEntry && activeEntry !== warm) {
      activeEntry.video.hidden = true;
      activeEntry.video.muted = true;
      activeEntry.lastSeenAt = Date.now();
    }
    warm.video.hidden = false;
    warm.video.muted = !!state.player.muted;
    activeEntry = warm;
    warm.lastSeenAt = Date.now();
  } else if (activeEntry) {
    // No warm entry yet — mute the outgoing channel so overlapping taps
    // don't layer sound while the debounce waits for the real load.
    try { activeEntry.video.muted = true; } catch (_) {}
  }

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
