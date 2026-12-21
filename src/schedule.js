// Wall-clock virtual broadcast. Each channel has a deterministic playlist,
// seeded from the channel name so every client lands on the exact same thing
// at the same second. The whole playlist plays end-to-end and then loops; the
// epoch (first channel bootup time) lives in config so you can time-shift a
// channel by moving it, but the day-to-day "what's on now" math is pure.

const TICKS_PER_SEC = 1e7;

// Fast, deterministic PRNG. xmur3 hashes a string to a 32-bit seed, mulberry32
// turns that seed into a repeatable float stream — both battle-tested.
function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return function () {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
}
function mulberry32(a) {
  return function () {
    let t = (a += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, seedStr) {
  const seed = xmur3(seedStr)();
  const rand = mulberry32(seed);
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = copy[i];
    copy[i] = copy[j];
    copy[j] = t;
  }
  return copy;
}

function sortAZ(arr) {
  return arr.slice().sort((a, b) => {
    const an = (a.SortName || a.Name || '').toLowerCase();
    const bn = (b.SortName || b.Name || '').toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    return 0;
  });
}

// Guess a duration when Jellyfin doesn't know yet (nothing has been played).
// 27 minutes covers a half-hour slot; movies usually have real ticks. Using a
// constant keeps the schedule stable; an item that's late-loaded with a real
// runtime just slots in next refresh.
const FALLBACK_SECONDS = 27 * 60;

function itemDurationSeconds(item) {
  const ticks = Number(item && item.RunTimeTicks);
  if (!Number.isFinite(ticks) || ticks <= 0) return FALLBACK_SECONDS;
  return Math.max(1, ticks / TICKS_PER_SEC);
}

// Build an ordered playlist (array of {id, name, durationSec, overview, year,
// rating, image}) plus a total duration. Deterministic given the inputs.
export function buildPlaylist(channel, items) {
  const order = channel.order || 'random';
  let ordered;
  if (order === 'fixed') ordered = items;
  else if (order === 'az') ordered = sortAZ(items);
  else ordered = shuffle(items, `ch${channel.number}:${channel.name}`);

  const playlist = ordered
    .filter(it => it && it.Id)
    .map(it => ({
      id: it.Id,
      name: itemDisplayName(it),
      durationSec: itemDurationSeconds(it),
      overview: it.Overview || '',
      year: it.ProductionYear || null,
      rating: it.OfficialRating || null,
      type: it.Type || null,
      seriesName: it.SeriesName || null,
      season: it.ParentIndexNumber || null,
      episode: it.IndexNumber || null,
    }));

  const totalSec = playlist.reduce((s, p) => s + p.durationSec, 0);
  return { playlist, totalSec };
}

function itemDisplayName(it) {
  if (it.Type === 'Episode' && it.SeriesName) {
    const s = it.ParentIndexNumber != null ? `S${String(it.ParentIndexNumber).padStart(2, '0')}` : '';
    const e = it.IndexNumber != null ? `E${String(it.IndexNumber).padStart(2, '0')}` : '';
    const n = it.Name ? ` ${it.Name}` : '';
    return `${it.SeriesName} ${s}${e}${n}`.trim();
  }
  return it.Name || 'Untitled';
}

// Find "what's on now" at wall-clock time `now` (ms since epoch).
// Returns { index, itemOffsetSec, cycleOffsetSec, nextItemStartsAt }.
export function currentSlot(channel, playlist, totalSec, now) {
  if (!playlist.length || !totalSec) return null;
  const epochMs = channel.epochIso ? Date.parse(channel.epochIso) : 0;
  const nowMs = (now != null ? now : Date.now());
  const sinceSec = Math.max(0, (nowMs - epochMs) / 1000);
  const cycle = sinceSec % totalSec;
  let acc = 0;
  for (let i = 0; i < playlist.length; i++) {
    const end = acc + playlist[i].durationSec;
    if (cycle < end) {
      return {
        index: i,
        itemOffsetSec: cycle - acc,
        cycleOffsetSec: cycle,
        nextItemStartsAtSec: end, // when the NEXT item begins (channel-local seconds)
      };
    }
    acc = end;
  }
  return { index: playlist.length - 1, itemOffsetSec: 0, cycleOffsetSec: cycle, nextItemStartsAtSec: totalSec };
}

// Peek at the item n slots ahead of `index`, wrapping.
export function peekUpcoming(playlist, index, count) {
  const out = [];
  for (let k = 1; k <= count; k++) {
    out.push(playlist[(index + k) % playlist.length]);
  }
  return out;
}
