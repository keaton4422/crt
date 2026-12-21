// CRT Cast Receiver — the phone/laptop sender fetches a tune from the main
// CRT server and hands us a ready-to-play stream URL plus metadata. We just
// play it. Channel changes are new tune messages from the sender.
//
// Custom namespace: urn:x-cast:app.crt
//   {kind: 'tune', url, channel, channelName, title, year, rating, offsetSec}
//   {kind: 'volume', level}      0..1
//   {kind: 'muted', muted}       boolean
//   {kind: 'bye'}                phone disconnects the session

const NS = 'urn:x-cast:app.crt';

const video = document.getElementById('video');
const bug = document.getElementById('bug');
const bugNum = document.getElementById('bug-num');
const bugRating = document.getElementById('bug-rating');
const info = document.getElementById('info');
const infoTitle = document.getElementById('info-title');
const infoSub = document.getElementById('info-sub');
const tuneCard = document.getElementById('tune-card');
const tuneNum = document.getElementById('tune-num');
const tuneName = document.getElementById('tune-name');
const tuneNow = document.getElementById('tune-now');
const splash = document.getElementById('splash');

const context = cast.framework.CastReceiverContext.getInstance();
const player = context.getPlayerManager();

// We're serving raw mp4 progressive streams — mark them as unknown
// container so the framework hands them to our player untouched.
const opts = new cast.framework.CastReceiverOptions();
opts.customNamespaces = { [NS]: cast.framework.system.MessageType.JSON };
opts.disableIdleTimeout = true;
opts.statusText = 'CRT';

player.addEventListener(cast.framework.events.EventType.ERROR, (e) => {
  console.error('receiver error', e);
});

function showBug(channel, rating) {
  bugNum.textContent = String(channel).padStart(2, '0');
  bugRating.textContent = rating || '';
  bug.classList.add('show');
}
function showInfo(title, sub) {
  infoTitle.textContent = title || '';
  infoSub.textContent = sub || '';
  info.classList.add('show');
  clearTimeout(showInfo._t);
  // Fade the title off after 6s so the show is unobstructed.
  showInfo._t = setTimeout(() => info.classList.remove('show'), 6000);
}
function showTuneCard(channel, name, title) {
  tuneNum.textContent = String(channel).padStart(2, '0');
  tuneName.textContent = name || '';
  tuneNow.textContent = title || '';
  tuneCard.classList.add('show');
  clearTimeout(showTuneCard._t);
  showTuneCard._t = setTimeout(() => tuneCard.classList.remove('show'), 1800);
}
function hideSplash() {
  splash.classList.add('gone');
}

let __hls = null;
function attachStream(url) {
  if (__hls) { try { __hls.destroy(); } catch (_) {} __hls = null; }
  const isHls = /\.m3u8(?:\?|$)/.test(url);
  if (isHls && !video.canPlayType('application/vnd.apple.mpegurl') && window.Hls && window.Hls.isSupported()) {
    __hls = new window.Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
    __hls.loadSource(url);
    __hls.attachMedia(video);
  } else {
    video.src = url;
    video.load();
  }
}

function tune(msg) {
  if (!msg || !msg.url) return;
  hideSplash();
  attachStream(msg.url);
  video.play().catch(() => {});
  showBug(msg.channel, msg.rating);
  const subBits = [];
  if (msg.channel) subBits.push('CH ' + String(msg.channel).padStart(2, '0') + ' · ' + (msg.channelName || ''));
  if (msg.year) subBits.push(String(msg.year));
  showInfo(msg.title, subBits.join(' · '));
  showTuneCard(msg.channel, msg.channelName, msg.title);
}

context.addCustomMessageListener(NS, (event) => {
  const msg = event.data || {};
  switch (msg.kind) {
    case 'tune':   tune(msg); break;
    case 'volume':
      if (typeof msg.level === 'number') video.volume = Math.max(0, Math.min(1, msg.level));
      break;
    case 'muted':
      video.muted = !!msg.muted;
      break;
    case 'bye':
      if (__hls) { try { __hls.destroy(); } catch (_) {} __hls = null; }
      video.pause(); video.removeAttribute('src'); video.load();
      splash.classList.remove('gone');
      bug.classList.remove('show');
      info.classList.remove('show');
      break;
    default:
      console.log('unknown msg', msg);
  }
});

// TV remote navigation: Google TV forwards arrow / OK / back as regular
// keyboard events. We relay them to the sender so it can drive the tune.
window.addEventListener('keydown', (ev) => {
  const key = ev.key;
  if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Enter','Escape','Backspace'].indexOf(key) < 0) return;
  ev.preventDefault();
  const senders = context.getSenders();
  if (!senders || !senders.length) return;
  context.sendCustomMessage(NS, senders[0].id, { kind: 'key', key });
});

context.start(opts);
