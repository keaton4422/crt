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

async function api(path, init) {
  const r = await fetch(path, { credentials: 'same-origin', ...(init || {}) });
  if (r.status === 401) { state.auth.user = null; go('login'); throw new Error('unauth'); }
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (_) { /* ignore */ }
    throw new Error(msg);
  }
  return r.json();
}

function go(view) {
  state.view = view;
  $body.dataset.screen = view;
  if (view === 'boot') showBoot();
  else if (view === 'login') showLogin();
  else if (view === 'menu') showMenu();
  else if (view === 'guide') showGuide();
  else if (view === 'settings') showSettings();
  else if (view === 'channel-settings') showChannelSettings();
  else if (view === 'drive') showDrive();
  else if (view === 'player') showPlayer();
  else if (view === 'power') showPower();
}

// ---- boot ------------------------------------------------------------------

async function showBoot() {
  render('tpl-boot');
  // Show the splash for a beat, then try to detect an existing session.
  await delay(1200);
  try {
    const me = await api('/api/me');
    state.auth.user = me;
    // After boot, land on the guide — same as a real TV remembering its last channel.
    go('guide');
    return;
  } catch (e) { /* fall through to auto-login attempt */ }

  // No session. For this family TV, the default profile is Kids — nobody wants
  // to walk the kids through a user picker every time. If Kids has no password
  // (HasPassword: false from publicUsers), log in silently and head to the
  // guide. Any other situation falls back to the normal sign-in screen.
  // A fresh sign-out sets `crtNoAuto` so a different user can pick themselves.
  let noAuto = false;
  try { noAuto = sessionStorage.getItem('crtNoAuto') === '1'; sessionStorage.removeItem('crtNoAuto'); } catch (_) {}
  if (noAuto) { go('login'); return; }
  try {
    const users = await api('/api/public-users');
    const kids = (users || []).find(u => u.Name === 'Kids' && !u.HasPassword);
    if (kids) {
      const r = await api('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Kids', password: '' }),
      });
      state.auth.user = r.user;
      go('guide');
      return;
    }
  } catch (e) { /* fall through */ }
  go('login');
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---- login (JF user picker) ------------------------------------------------

async function showLogin() {
  render('tpl-login');
  const list = $screen.querySelector('[data-list="users"]');
  const pw = $screen.querySelector('.pw-shell');
  const pwInput = $screen.querySelector('.pw-input');
  const pwError = $screen.querySelector('.pw-error');
  pw.hidden = true;

  let users = [];
  try {
    users = await api('/api/public-users');
  } catch (e) {
    list.innerHTML = `<li class="sel">Jellyfin unreachable — ${escapeHtml(e.message)}</li>`;
    return;
  }
  // Always offer a manual-entry row at the bottom, in case the user has
  // EnablePublicUserDisplay off.
  state.auth.users = users.concat([{ Name: 'OTHER…', Id: '__other__', HasPassword: false, other: true }]);
  state.auth.sel = 0;
  state.auth.picking = false;

  renderUserList();

  pwInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); submitLogin(pwInput.value); }
    else if (ev.key === 'Escape') { state.auth.picking = false; pw.hidden = true; pwInput.value = ''; }
  });

  async function submitLogin(password) {
    pwError.hidden = true;
    const u = state.auth.users[state.auth.sel];
    let username = u.Name;
    if (u.Id === '__other__') {
      username = prompt('Jellyfin username:'); // falls back to native prompt
      if (!username) return;
    }
    try {
      const r = await api('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: password || '' }),
      });
      state.auth.user = r.user;
      go('guide');
    } catch (e) {
      pwError.textContent = e.message || 'login failed';
      pwError.hidden = false;
      pwInput.focus();
      pwInput.select();
    }
  }

  function renderUserList() {
    list.innerHTML = state.auth.users.map((u, i) =>
      `<li class="${i === state.auth.sel ? 'sel' : ''}" data-i="${i}">${escapeHtml(u.Name)}${u.HasPassword && !u.other ? ' *' : ''}</li>`
    ).join('');
    list.querySelectorAll('li').forEach(li => {
      li.addEventListener('click', () => {
        state.auth.sel = Number(li.dataset.i);
        renderUserList();
        pickUser();
      });
    });
    const sel = list.querySelector('li.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }

  function pickUser() {
    const u = state.auth.users[state.auth.sel];
    if (!u) return;
    state.auth.picking = true;
    if (u.HasPassword) {
      pw.hidden = false;
      setTimeout(() => pwInput.focus(), 0);
    } else {
      submitLogin('');
    }
  }

  // Wire the remote for this view.
  state.loginHandlers = {
    up()   { state.auth.sel = (state.auth.sel - 1 + state.auth.users.length) % state.auth.users.length; renderUserList(); },
    down() { state.auth.sel = (state.auth.sel + 1) % state.auth.users.length; renderUserList(); },
    ok()   { if (!pw.hidden) submitLogin(pwInput.value); else pickUser(); },
    back() {
      if (!pw.hidden) { pw.hidden = true; pwInput.value = ''; state.auth.picking = false; }
    },
  };
}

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
    else if (act === 'channel-settings') go('channel-settings');
    else if (act === 'drive') go('drive');
    else if (act === 'power') logout();
    else if (act === 'back') go('player');
  }
  state.menuHandlers = {
    up()   { sel = (sel - 1 + 6) % 6; paint(); },
    down() { sel = (sel + 1) % 6; paint(); },
    ok()   { const li = list.querySelectorAll('li')[sel]; choose(li.dataset.act); },
    back() { go(state.player.channel ? 'player' : 'guide'); },
  };
}

async function logout() {
  try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch (e) { /* ignore */ }
  state.auth.user = null;
  state.player.channel = null;
  // Suppress the Kids auto-login for the next boot so a different profile can
  // sign in. The flag is session-scoped — close/reopen and auto-login returns.
  try { sessionStorage.setItem('crtNoAuto', '1'); } catch (_) {}
  go('login');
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
      const show = c.now
        ? `<span class="ch-now">${escapeHtml(c.now.name)}${c.now.year ? ` <small>(${c.now.year})</small>` : ''}${c.next[0] ? `<small>Next: ${escapeHtml(c.next[0].name)}</small>` : ''}</span>`
        : `<span class="ch-now"><small>no content</small></span>`;
      return `<li data-i="${i}" class="${i === state.guide.sel ? 'sel' : ''}"><span class="ch-num">${n}</span><span class="ch-name">${escapeHtml(c.name)}</span>${show}</li>`;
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
    back() {
      if (state.player.channel) go('player');
      else go('menu');
    },
  };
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

  // Visible always-on touch controls. Each button has a `data-key` whose name
  // matches the keyboard-remote actions, so one handler covers both inputs.
  controls.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-key]');
    if (!btn) return;
    ev.stopPropagation();
    const name = btn.dataset.key;
    if (name === 'guide') return go('guide');
    if (name === 'menu') return go('menu');
    if (name === 'chup') return chanStep(+1);
    if (name === 'chdown') return chanStep(-1);
  });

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

  async function tryPlay() {
    try {
      await video.play();
      return true;
    } catch (e) {
      // Autoplay with sound blocked. Fall back to muted + arm a one-click
      // "unmute" the user triggers by tapping anywhere on the player.
      try {
        video.muted = true;
        await video.play();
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
    try {
      const tune = await fetchNow();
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
      currentExpiresAt = Date.now() + Math.max(2000, tune.remainingSec * 1000);

      if (initial || !sameItem) {
        const isAudio = /^(Audio|AudioBook)$/i.test(tune.item.type || '');
        setAudioMode(isAudio, tune.item);
        video.src = tune.streamUrl;
        video.load();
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
      if (initial || !sameItem) await tryPlay();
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

  // Also react to the natural end of a file. Null the item id first so load()
  // treats whatever the server returns as a fresh tune — otherwise an item
  // that ends slightly early (transcode truncation) would match sameItem and
  // leave us parked on a dead stream. Both handlers no-op while a channel
  // change is in flight; chanStep intentionally drops the src to kill audio.
  video.addEventListener('ended', () => {
    if (switching() || state.view !== 'player') return;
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

function chanStep(dir) {
  const chans = state.guide.channels;
  if (!chans.length) { go('guide'); return; }
  const idx = chans.findIndex(c => c.number === state.player.channel);
  const next = chans[((idx >= 0 ? idx : 0) + dir + chans.length) % chans.length];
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

function showChannelSettings() {
  render('tpl-notice');
  $screen.querySelector('[data-el="head"]').textContent = 'CHANNEL SETTINGS';
  $screen.querySelector('[data-el="msg"]').textContent =
    'Edit /opt/crt/config/channels.json on the server.\n\n' +
    'Each channel: number, name, source: {library: "Family Movies"}, order: "az" | "random" | "fixed", epochIso.\n' +
    'Delete channels.json to regenerate from your Jellyfin libraries.\n\n' +
    'In-UI editor: coming soon.';
  state.noticeHandlers = { back() { go('menu'); }, ok() { go('menu'); } };
}

function showDrive() {
  render('tpl-notice');
  $screen.querySelector('[data-el="head"]').textContent = 'VIDEO DRIVE';
  $screen.querySelector('[data-el="msg"]').textContent =
    'Your video drive is the Jellyfin server at this network.\n' +
    'Signed in as: ' + (state.auth.user ? state.auth.user.Name : '—');
  state.noticeHandlers = { back() { go('menu'); }, ok() { go('menu'); } };
}

function showPower() { logout(); }

// ---- input routing (one keyboard + touch pad handler) ----------------------

function activeHandlers() {
  switch (state.view) {
    case 'login': return state.loginHandlers;
    case 'menu': return state.menuHandlers;
    case 'guide': return state.guideHandlers;
    case 'player': return state.playerHandlers;
    case 'settings': return state.settingsHandlers;
    case 'channel-settings':
    case 'drive': return state.noticeHandlers;
    default: return {};
  }
}

function key(name, payload) {
  const h = activeHandlers() || {};
  if (name === 'number' && typeof h.number === 'function') return h.number(payload);
  if (typeof h[name] === 'function') return h[name]();
  // Global fallbacks: MENU opens the menu, BACK on most screens leaves.
  if (name === 'menu') return go('menu');
  if (name === 'back' && state.view !== 'login') {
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

// Kick off.
go('boot');
