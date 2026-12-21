// Resolves user-configured channels (or, if none, one channel per library the
// user can see) into fully-populated schedule objects. Caches per-user for a
// short time because library scans aren't cheap.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlaylist, currentSlot, peekUpcoming } from './schedule.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = process.env.CRT_CONFIG_DIR || path.join(__dirname, '..', 'config');
const CACHE_TTL_MS = 5 * 60 * 1000;

const cache = new Map(); // userId -> { expires, channels }

async function readUserConfig() {
  for (const name of ['channels.json', 'channels.local.json']) {
    try {
      const txt = await fs.readFile(path.join(CONFIG_DIR, name), 'utf8');
      const j = JSON.parse(txt);
      if (j && Array.isArray(j.channels)) return j.channels;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return null;
}

// Default channel epoch: Jan 1 of the current year, local time. All channels
// share it unless overridden per-channel.
function defaultEpochIso() {
  const now = new Date();
  const y = now.getFullYear();
  const d = new Date(y, 0, 1, 6, 0, 0); // 6am local
  return d.toISOString();
}

// One auto-generated channel per library, numbered from 2 (channel 1 is
// reserved for the device/menu, like real TVs). Sort is library-name driven so
// numbering stays stable across restarts.
function autoChannelsFromViews(views) {
  const defaults = { order: 'random', epochIso: defaultEpochIso() };
  const visible = views
    .filter(v => v && v.Name && v.CollectionType !== 'playlists' && v.CollectionType !== 'boxsets')
    .slice()
    .sort((a, b) => a.Name.localeCompare(b.Name));
  return visible.map((v, i) => ({
    number: i + 2,
    name: v.Name.toUpperCase(),
    source: { libraryId: v.Id, library: v.Name },
    ...defaults,
  }));
}

async function resolveChannels(jf, user, token) {
  const views = await jf.userViews(user.Id, token);
  const configured = await readUserConfig();
  if (!configured) return autoChannelsFromViews(views);

  // Match configured entries to live views by Id first, then by name
  // (case-insensitive). A configured channel with no match returns empty, not
  // a hard error — the guide shows "no content" rather than crashing.
  const byId = new Map(views.map(v => [v.Id, v]));
  const byName = new Map(views.map(v => [v.Name.toLowerCase(), v]));
  const defaults = { epochIso: defaultEpochIso(), order: 'random' };

  return configured.map(ch => {
    const src = ch.source || {};
    const view =
      (src.libraryId && byId.get(src.libraryId)) ||
      (src.library && byName.get(String(src.library).toLowerCase())) ||
      null;
    return {
      ...defaults,
      ...ch,
      resolvedLibraryId: view ? view.Id : null,
      resolvedLibraryName: view ? view.Name : (src.library || null),
    };
  });
}

async function populatePlaylists(jf, user, token, channels) {
  const out = [];
  const curMonth = new Date().getMonth() + 1; // 1..12
  for (const ch of channels) {
    // Seasonal gate: if the config pins the channel to certain months, hide it
    // the rest of the year. Used for e.g. the two Christmas channels in Dec.
    if (Array.isArray(ch.activeMonths) && !ch.activeMonths.includes(curMonth)) continue;

    const libId = ch.resolvedLibraryId || (ch.source && ch.source.libraryId);
    let items = [];
    if (libId) {
      try { items = await jf.libraryItems(user.Id, libId, token); }
      catch (e) { items = []; }
    }
    // Fallback to explicit item list, if the config gave one.
    if ((!items || !items.length) && ch.source && Array.isArray(ch.source.items)) {
      items = ch.source.items.map(id => ({ Id: id, Name: id }));
    }
    // Keyword filter on item name — used by the Christmas channels to pull
    // the holiday titles out of a general Movies library.
    if (ch.source && Array.isArray(ch.source.titleIncludes) && ch.source.titleIncludes.length) {
      const needles = ch.source.titleIncludes.map(s => String(s).toLowerCase());
      items = items.filter(it => {
        const n = String(it.Name || '').toLowerCase();
        return needles.some(ndl => n.includes(ndl));
      });
    }
    // Series filter — used by the per-show channels on the Admin feed. An
    // episode item's own Name is just the episode title; its series is in
    // SeriesName, so dedicated show channels filter on that.
    if (ch.source && Array.isArray(ch.source.seriesIncludes) && ch.source.seriesIncludes.length) {
      const needles = ch.source.seriesIncludes.map(s => String(s).toLowerCase());
      items = items.filter(it => {
        const s = String(it.SeriesName || '').toLowerCase();
        return needles.some(ndl => s === ndl || s.includes(ndl));
      });
    }

    const { playlist, totalSec } = buildPlaylist(ch, items);
    out.push({
      number: Number(ch.number),
      name: ch.name,
      epochIso: ch.epochIso,
      order: ch.order,
      libraryId: libId,
      libraryName: ch.resolvedLibraryName || (ch.source && ch.source.library) || ch.name,
      pinnedTop: !!ch.pinnedTop,
      playlist,
      totalSec,
    });
  }
  // pinnedTop channels float to the top of the guide regardless of number,
  // then everything else sorts by channel number.
  out.sort((a, b) => {
    if (a.pinnedTop !== b.pinnedTop) return a.pinnedTop ? -1 : 1;
    return a.number - b.number;
  });
  return out;
}

export async function getUserChannels(jf, user, token) {
  const key = user.Id;
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.expires > now) return hit.channels;

  const resolved = await resolveChannels(jf, user, token);
  const channels = await populatePlaylists(jf, user, token, resolved);
  cache.set(key, { expires: now + CACHE_TTL_MS, channels });
  return channels;
}

export function invalidateUser(userId) {
  cache.delete(userId);
}

// Turns server-side channel objects into the lean wire shape the guide view
// needs: channel number + name + what's on now + the next 2 programs.
export function channelsSnapshot(channels, now) {
  return channels.map(ch => {
    const slot = currentSlot(ch, ch.playlist, ch.totalSec, now);
    const nowItem = slot ? ch.playlist[slot.index] : null;
    const upcoming = slot ? peekUpcoming(ch.playlist, slot.index, 2) : [];
    return {
      number: ch.number,
      name: ch.name,
      library: ch.libraryName,
      empty: !nowItem,
      now: nowItem ? publicItem(nowItem, slot.itemOffsetSec) : null,
      next: upcoming.map(it => publicItem(it, 0)),
    };
  });
}

function publicItem(it, offsetSec) {
  return {
    id: it.id,
    name: it.name,
    durationSec: it.durationSec,
    offsetSec: offsetSec || 0,
    year: it.year,
    rating: it.rating,
    type: it.type,
    seriesName: it.seriesName,
    season: it.season,
    episode: it.episode,
  };
}

export function currentForTune(channel, now) {
  const slot = currentSlot(channel, channel.playlist, channel.totalSec, now);
  if (!slot) return null;
  const item = channel.playlist[slot.index];
  return {
    channel: channel.number,
    channelName: channel.name,
    item: publicItem(item, slot.itemOffsetSec),
    remainingSec: Math.max(0, item.durationSec - slot.itemOffsetSec),
  };
}
