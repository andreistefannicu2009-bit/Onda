import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';

const YTM_CLIENT = {
  clientName: 'WEB_REMIX',
  clientVersion: '1.20250401.01.00',
  hl: 'en',
  gl: 'RO',
};

const HALF_LIFE_MS = 21 * 24 * 60 * 60 * 1000; // 21-day recency decay
const YTM_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const YTM_CACHE_MAX = 250;
const FOR_YOU_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const SUPPRESS_REMOVE_MS = 24 * 60 * 60 * 1000; // 24 hours
const SUPPRESS_SKIP_MS = 6 * 60 * 60 * 1000; // 6 hours
const RESOLVE_CONCURRENCY = 4;

const JUNK_TERMS = [
  'karaoke',
  'slowed',
  'reverb',
  'sped up',
  'nightcore',
  '8d audio',
  '1 hour',
  '10 hours',
  'reaction',
  'tutorial',
  'type beat',
  'instrumental version',
  'midi',
  'ringtone',
  'lyrics video',
  'bass boosted',
];

function createEmptyTimeBucket() {
  return { listens: 0, genres: {}, artists: {} };
}

function createEmptyProfile() {
  return {
    version: 1,
    totalListens: 0,
    totalSkips: 0,
    artists: {},
    tracks: {},
    genres: {},
    transitions: {},
    timeBuckets: {
      morning: createEmptyTimeBucket(),
      afternoon: createEmptyTimeBucket(),
      evening: createEmptyTimeBucket(),
      night: createEmptyTimeBucket(),
    },
    artistGenres: {},
    fileMetaCache: {},
    librarySeededArtists: {},
    librarySeededGenres: {},
  };
}

function normText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\(feat\.?[^)]*\)/gi, ' ')
    .replace(/\[feat\.?[^\]]*\]/gi, ' ')
    .replace(/\(ft\.?[^)]*\)/gi, ' ')
    .replace(/\[official[^\]]*\]/gi, ' ')
    .replace(/\(official[^)]*\)/gi, ' ')
    .replace(/\(remaster[^)]*\)/gi, ' ')
    .replace(/\(deluxe[^)]*\)/gi, ' ')
    .replace(/\(single version\)/gi, ' ')
    .replace(/\(radio edit\)/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function primaryArtist(artist) {
  const raw = String(artist || '').trim();
  if (!raw) return 'Unknown artist';
  const split = raw.split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bx\b|\bwith\b|\/)\s*/i);
  const first = (split[0] || raw).trim();
  return first || raw;
}

function tokenize(s) {
  const n = normText(s);
  return n ? n.split(' ').filter((t) => t.length > 0) : [];
}

function tokenOverlap(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setB = new Set(tb);
  let hits = 0;
  for (const tok of ta) {
    if (setB.has(tok)) hits += 1;
  }
  return hits / Math.max(ta.length, tb.length);
}

function trackKey(artist, title) {
  return `${normText(primaryArtist(artist))}::${normText(title)}`;
}

function getTimePeriod(date = new Date()) {
  const h = date.getHours();
  if (h >= 5 && h < 12) return 'morning';
  if (h >= 12 && h < 18) return 'afternoon';
  if (h >= 18 && h < 23) return 'evening';
  return 'night';
}

function decayWeight(lastPlayedAt, now = Date.now()) {
  if (!lastPlayedAt || !Number.isFinite(lastPlayedAt)) return 0.5;
  const age = Math.max(0, now - lastPlayedAt);
  return Math.pow(0.5, age / HALF_LIFE_MS);
}

function parseDurationText(txt) {
  const s = String(txt || '').trim();
  if (!s) return 0;
  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function isJunkYoutubeUpload(title, artist, album, durationSec, seedTitle = '') {
  const tLow = String(title || '').toLowerCase();
  const aLow = String(artist || '').toLowerCase();
  const sLow = String(seedTitle || '').toLowerCase();

  for (const term of JUNK_TERMS) {
    if (tLow.includes(term) && !sLow.includes(term)) return true;
  }

  if (/\bcover\b|\btribute\b/i.test(tLow) && !/\bcover\b|\btribute\b/i.test(sLow)) {
    return true;
  }

  if (!album && /\bcover\b|\btribute\b|\bkaraoke\b|\bbacking track\b/i.test(aLow)) {
    return true;
  }

  if (durationSec > 0 && (durationSec < 70 || durationSec > 900)) {
    return true;
  }

  // Reject spammy "Artist - Title (2026)" uploads with empty album that mirror the seed title
  if (!album && /\b\d{4}\b/.test(tLow) && tLow.includes(' - ') && /cover|remix\s+202/i.test(tLow)) {
    return true;
  }

  return false;
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function runWithConcurrency(items, limit, fn) {
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function normalizeGenres(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    for (const part of String(raw || '').split(/[,;/]/)) {
      const clean = part.trim();
      if (!clean) continue;
      const key = normText(clean);
      if (!key || seen.has(key)) continue;
      if (key === 'other' || key === 'unknown' || key === 'misc') continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out.slice(0, 6);
}

function periodLabel(period) {
  if (period === 'morning') return 'morning';
  if (period === 'afternoon') return 'afternoon';
  if (period === 'evening') return 'evening';
  return 'late-night';
}

export function createRecommendationEngine({ dataDir, tidarrBridge }) {
  const tasteFile = path.join(dataDir, 'onda-taste.json');
  let profile = createEmptyProfile();
  let saveTimer = null;
  let dirty = false;
  let disposed = false;

  /** @type {Map<string, { expiresAt: number, tracks: any[] }>} */
  const ytmCache = new Map();
  /** @type {Map<string, Promise<string[]>>} */
  const genreLookupInflight = new Map();
  /** @type {Map<string, { expiresAt: number, payload: any }>} */
  const forYouCache = new Map();

  let libraryScanDone = false;

  function loadProfileSync() {
    try {
      if (fs.existsSync(tasteFile)) {
        const parsed = JSON.parse(fs.readFileSync(tasteFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          const base = createEmptyProfile();
          profile = {
            ...base,
            ...parsed,
            artists: parsed.artists || {},
            tracks: parsed.tracks || {},
            genres: parsed.genres || {},
            transitions: parsed.transitions || {},
            timeBuckets: {
              morning: { ...createEmptyTimeBucket(), ...(parsed.timeBuckets?.morning || {}) },
              afternoon: { ...createEmptyTimeBucket(), ...(parsed.timeBuckets?.afternoon || {}) },
              evening: { ...createEmptyTimeBucket(), ...(parsed.timeBuckets?.evening || {}) },
              night: { ...createEmptyTimeBucket(), ...(parsed.timeBuckets?.night || {}) },
            },
            artistGenres: parsed.artistGenres || {},
            fileMetaCache: parsed.fileMetaCache || {},
            librarySeededArtists: parsed.librarySeededArtists || {},
            librarySeededGenres: parsed.librarySeededGenres || {},
          };
        }
      }
    } catch {
      profile = createEmptyProfile();
    }
  }

  function flushSaveSync() {
    if (!dirty) return;
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(tasteFile), { recursive: true });
      const tmp = `${tasteFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(profile, null, 2), 'utf8');
      fs.renameSync(tmp, tasteFile);
    } catch {
      // Ignore write errors gracefully
    }
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer || disposed) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSaveSync();
    }, 2000);
    saveTimer.unref?.();
  }

  function setYtmCache(key, tracks) {
    if (ytmCache.size >= YTM_CACHE_MAX) {
      const oldest = ytmCache.keys().next().value;
      if (oldest) ytmCache.delete(oldest);
    }
    ytmCache.set(key, { expiresAt: Date.now() + YTM_CACHE_TTL_MS, tracks });
  }

  function applySeededArtist(artistName, weight = 0.35) {
    const prim = primaryArtist(artistName);
    const key = normText(prim);
    if (!key || key === 'unknown artist') return;
    if (!profile.librarySeededArtists[key]) {
      profile.librarySeededArtists[key] = { name: prim, count: 0 };
    }
    profile.librarySeededArtists[key].count += 1;
    if (!profile.artists[key]) {
      profile.artists[key] = {
        name: prim,
        score: weight,
        listens: 0,
        skips: 0,
        lastPlayedAt: 0,
      };
    } else if (profile.artists[key].listens === 0) {
      profile.artists[key].score = Math.min(3.5, profile.artists[key].score + weight * 0.45);
    }
  }

  function applySeededGenres(genres, weight = 0.35) {
    for (const g of normalizeGenres(genres)) {
      const key = normText(g);
      if (!key) continue;
      if (!profile.librarySeededGenres[key]) {
        profile.librarySeededGenres[key] = { name: g, count: 0 };
      }
      profile.librarySeededGenres[key].count += 1;
      if (!profile.genres[key]) {
        profile.genres[key] = { name: g, score: weight, count: 0, lastPlayedAt: 0 };
      } else if (profile.genres[key].count === 0) {
        profile.genres[key].score = Math.min(4.0, profile.genres[key].score + weight * 0.45);
      }
    }
  }

  async function resolveArtistGenres(artistName) {
    const prim = primaryArtist(artistName);
    const key = normText(prim);
    if (!key || key === 'unknown artist') return [];
    if (Array.isArray(profile.artistGenres[key]) && profile.artistGenres[key].length > 0) {
      return profile.artistGenres[key];
    }

    // Check fileMetaCache first
    const foundLocal = new Set();
    for (const entry of Object.values(profile.fileMetaCache)) {
      if (normText(primaryArtist(entry.artist)) === key && Array.isArray(entry.genre)) {
        for (const g of entry.genre) foundLocal.add(g);
      }
    }
    if (foundLocal.size > 0) {
      const arr = Array.from(foundLocal).slice(0, 4);
      profile.artistGenres[key] = arr;
      scheduleSave();
      return arr;
    }

    if (genreLookupInflight.has(key)) return genreLookupInflight.get(key);

    const task = (async () => {
      try {
        const searchRes = await fetch(
          `https://api.deezer.com/search/artist?q=${encodeURIComponent(prim)}&limit=1`,
          { signal: AbortSignal.timeout(2500) }
        );
        if (!searchRes.ok) return [];
        const sj = await searchRes.json();
        const artistObj = sj?.data?.[0];
        if (!artistObj?.id) return [];

        const albRes = await fetch(
          `https://api.deezer.com/artist/${artistObj.id}/albums?limit=1`,
          { signal: AbortSignal.timeout(2500) }
        );
        if (!albRes.ok) return [];
        const aj = await albRes.json();
        const albumId = aj?.data?.[0]?.id;
        if (!albumId) return [];

        const detRes = await fetch(`https://api.deezer.com/album/${albumId}`, {
          signal: AbortSignal.timeout(2500),
        });
        if (!detRes.ok) return [];
        const dj = await detRes.json();
        const genreNames = normalizeGenres((dj?.genres?.data || []).map((g) => g?.name));
        if (genreNames.length > 0) {
          profile.artistGenres[key] = genreNames;
          scheduleSave();
        }
        return genreNames;
      } catch {
        return [];
      } finally {
        genreLookupInflight.delete(key);
      }
    })();

    genreLookupInflight.set(key, task);
    return task;
  }

  async function scanLocalCatalogForTaste() {
    if (libraryScanDone || disposed) return;
    libraryScanDone = true;
    try {
      await tidarrBridge.ready?.();
      const snapshot = tidarrBridge.getLocalCatalogSnapshot?.() || [];
      const limit = Math.min(250, snapshot.length);
      let updated = false;

      // Reset seeded counters cleanly on fresh scan
      profile.librarySeededArtists = {};
      profile.librarySeededGenres = {};

      for (let i = 0; i < limit && !disposed; i++) {
        const item = snapshot[i];
        const cached = profile.fileMetaCache[item.relPath];
        if (cached && cached.mtimeMs === item.mtimeMs) {
          applySeededArtist(cached.artist, 0.25);
          if (cached.genre?.length) applySeededGenres(cached.genre, 0.25);
          continue;
        }

        let artist = item.artist;
        let title = item.title;
        let album = item.album;
        let genre = [];
        let year = null;

        try {
          const meta = await parseFile(item.absPath, { duration: false, skipCovers: true });
          const c = meta.common;
          if (c.artist) artist = c.artist;
          else if (c.artists?.length) artist = c.artists.join(', ');
          if (c.title) title = c.title;
          if (c.album) album = c.album;
          if (Array.isArray(c.genre)) genre = normalizeGenres(c.genre);
          if (typeof c.year === 'number') year = c.year;
        } catch {
          // Keep path-parsed fallback
        }

        profile.fileMetaCache[item.relPath] = {
          mtimeMs: item.mtimeMs,
          artist,
          title,
          album,
          genre,
          year,
        };
        updated = true;

        applySeededArtist(artist, 0.25);
        if (genre.length > 0) {
          applySeededGenres(genre, 0.25);
          const aKey = normText(primaryArtist(artist));
          if (aKey && !profile.artistGenres[aKey]) {
            profile.artistGenres[aKey] = genre;
          }
        }
      }

      if (updated) scheduleSave();

      // Background enrich top 6 un-genred local artists via Deezer
      const topMissing = Object.entries(profile.librarySeededArtists)
        .sort((a, b) => b[1].count - a[1].count)
        .map(([, val]) => val.name)
        .filter((name) => !profile.artistGenres[normText(primaryArtist(name))])
        .slice(0, 6);

      for (const name of topMissing) {
        if (disposed) break;
        const g = await resolveArtistGenres(name);
        if (g.length > 0) {
          applySeededGenres(g, 0.3);
        }
      }
    } catch {
      // Non-fatal background scan
    }
  }

  function recordEvent(payload = {}) {
    const title = String(payload.title || '').trim();
    const artist = String(payload.artist || '').trim();
    if (!title && !artist) return;

    const action = payload.action || 'play';
    const prim = primaryArtist(artist);
    const aKey = normText(prim);
    const tKey = trackKey(artist, title);
    const now = Date.now();
    const period = getTimePeriod(new Date(now));
    const bucket = profile.timeBuckets[period] || (profile.timeBuckets[period] = createEmptyTimeBucket());

    const explicitGenres = normalizeGenres(payload.genre);
    const cachedGenres = aKey ? profile.artistGenres[aKey] || [] : [];
    const genres = explicitGenres.length > 0 ? explicitGenres : cachedGenres;
    if (explicitGenres.length > 0 && aKey && !profile.artistGenres[aKey]) {
      profile.artistGenres[aKey] = explicitGenres;
    }

    // Weight table by behavioral signal
    let delta = 0;
    let isListen = false;
    let isSkip = false;
    let suppressMs = 0;

    switch (action) {
      case 'complete':
        delta = 1.6;
        isListen = true;
        break;
      case 'play':
        delta = payload.source === 'manual' ? 0.9 : 0.45;
        isListen = true;
        break;
      case 'queue':
        delta = 0.8;
        break;
      case 'skip':
        delta = -0.9;
        isSkip = true;
        suppressMs = SUPPRESS_SKIP_MS;
        break;
      case 'remove-auto':
        delta = -1.2;
        isSkip = true;
        suppressMs = SUPPRESS_REMOVE_MS;
        break;
      default:
        break;
    }

    if (isListen) profile.totalListens += 1;
    if (isSkip) profile.totalSkips += 1;

    if (aKey && aKey !== 'unknown artist') {
      const existing = profile.artists[aKey] || {
        name: prim,
        score: 0,
        listens: 0,
        skips: 0,
        lastPlayedAt: 0,
      };
      const decayed = existing.score * decayWeight(existing.lastPlayedAt, now);
      existing.name = prim;
      existing.score = Math.max(-3, Math.min(20, decayed + delta));
      if (isListen) existing.listens += 1;
      if (isSkip) existing.skips += 1;
      if (delta > 0) existing.lastPlayedAt = now;
      profile.artists[aKey] = existing;

      if (isListen) {
        bucket.listens += 1;
        bucket.artists[prim] = (bucket.artists[prim] || 0) + 1;
      }
    }

    if (tKey && tKey !== '::') {
      const existing = profile.tracks[tKey] || {
        title,
        artist: prim,
        album: String(payload.album || ''),
        score: 0,
        listens: 0,
        skips: 0,
        lastPlayedAt: 0,
        suppressedUntil: 0,
      };
      existing.score = Math.max(-4, Math.min(20, existing.score * 0.95 + delta));
      if (isListen) existing.listens += 1;
      if (isSkip) existing.skips += 1;
      if (delta > 0) existing.lastPlayedAt = now;
      if (suppressMs > 0) existing.suppressedUntil = now + suppressMs;
      profile.tracks[tKey] = existing;
    }

    for (const g of genres) {
      const gKey = normText(g);
      if (!gKey) continue;
      const existing = profile.genres[gKey] || { name: g, score: 0, count: 0, lastPlayedAt: 0 };
      const decayed = existing.score * decayWeight(existing.lastPlayedAt, now);
      existing.name = g;
      existing.score = Math.max(-2, Math.min(25, decayed + delta * 0.8));
      if (isListen) existing.count += 1;
      if (delta > 0) existing.lastPlayedAt = now;
      profile.genres[gKey] = existing;

      if (isListen) {
        bucket.genres[g] = (bucket.genres[g] || 0) + 1;
      }
    }

    // Track artist -> artist transition graph on meaningful listens
    if (
      (action === 'complete' || (action === 'play' && payload.source === 'manual')) &&
      payload.previousArtist
    ) {
      const prevKey = normText(primaryArtist(payload.previousArtist));
      if (prevKey && aKey && prevKey !== aKey && prevKey !== 'unknown artist' && aKey !== 'unknown artist') {
        if (!profile.transitions[prevKey]) profile.transitions[prevKey] = {};
        profile.transitions[prevKey][aKey] = (profile.transitions[prevKey][aKey] || 0) + 1;
      }
    }

    // Lazy enrich artist genre in background when missing
    if (prim && prim !== 'Unknown artist' && cachedGenres.length === 0 && explicitGenres.length === 0) {
      void resolveArtistGenres(prim).then((found) => {
        if (found.length > 0 && isListen) {
          for (const g of found) {
            const gKey = normText(g);
            if (!gKey) continue;
            const existing = profile.genres[gKey] || { name: g, score: 0, count: 0, lastPlayedAt: 0 };
            existing.score = Math.min(25, existing.score + 0.6);
            existing.count += 1;
            existing.lastPlayedAt = Date.now();
            profile.genres[gKey] = existing;
            bucket.genres[g] = (bucket.genres[g] || 0) + 1;
          }
          scheduleSave();
        }
      });
    }

    if (action === 'complete' || action === 'remove-auto' || action === 'skip') {
      forYouCache.clear();
    }
    scheduleSave();
  }

  function extractSearchVideoId(searchJson, targetArtist, targetTitle) {
    const candidates = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.musicResponsiveListItemRenderer) {
        const r = node.musicResponsiveListItemRenderer;
        const videoId =
          r.playlistItemData?.videoId ||
          r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
        if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
          const flex = Array.isArray(r.flexColumns) ? r.flexColumns : [];
          const colText = (idx) =>
            flex[idx]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs
              ?.map((x) => x.text)
              .join('') || '';
          const t = colText(0);
          const sub = colText(1);
          const score =
            tokenOverlap(targetTitle, t) * 2.0 + tokenOverlap(targetArtist, sub) * 1.4;
          candidates.push({ videoId, score, title: t });
        }
      }
      for (const v of Object.values(node)) walk(v);
    };
    walk(searchJson);
    if (candidates.length === 0) {
      const m = JSON.stringify(searchJson).match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
      return m ? m[1] : null;
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].videoId;
  }

  async function fetchYtmAutomix(artist, title, countryCode = 'RO') {
    const cleanA = primaryArtist(artist);
    const cleanT = String(title || '').trim();
    const cacheKey = `${normText(cleanA)}::${normText(cleanT)}`;
    const cached = ytmCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.tracks;
    }

    const ctx = { client: { ...YTM_CLIENT, gl: countryCode || 'RO' } };
    const headers = {
      'Content-Type': 'application/json',
      Origin: 'https://music.youtube.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };

    try {
      const query = cleanA && cleanA !== 'Unknown artist' ? `${cleanA} ${cleanT}` : cleanT;
      const sr = await fetch('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context: ctx,
          query,
          params: 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D',
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!sr.ok) return [];
      const sj = await sr.json();
      const videoId = extractSearchVideoId(sj, cleanA, cleanT);
      if (!videoId) return [];

      const nr = await fetch('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context: ctx,
          videoId,
          playlistId: `RDAMVM${videoId}`,
          isAudioOnly: true,
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (!nr.ok) return [];
      const nj = await nr.json();

      const rawTracks = [];
      const seen = new Set();
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (o.playlistPanelVideoRenderer) {
          const r = o.playlistPanelVideoRenderer;
          const vid = r.videoId || '';
          const t = r.title?.runs?.map((x) => x.text).join('') || '';
          const runs = r.longBylineText?.runs || r.shortBylineText?.runs || [];
          const a = runs[0]?.text || '';
          const album =
            runs.find((x, i) => i >= 2 && x.navigationEndpoint?.browseEndpoint)?.text || '';
          const durText = r.lengthText?.runs?.map((x) => x.text).join('') || '';
          const durSec = parseDurationText(durText);
          const thumbs = r.thumbnail?.thumbnails || [];
          const thumbUrl = thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url || null : null;

          if (t && a) {
            const key = trackKey(a, t);
            if (!seen.has(key) && !isJunkYoutubeUpload(t, a, album, durSec, cleanT)) {
              seen.add(key);
              rawTracks.push({
                videoId: vid,
                title: t,
                artist: a,
                album,
                duration: durSec,
                thumbUrl,
              });
            }
          }
        }
        for (const v of Object.values(o)) walk(v);
      };
      walk(nj);

      const cleaned = rawTracks.slice(0, 45);
      setYtmCache(cacheKey, cleaned);
      return cleaned;
    } catch {
      return [];
    }
  }

  function matchTidalCandidate(cand, tidalResults) {
    if (!Array.isArray(tidalResults) || tidalResults.length === 0) return null;
    const candPrim = primaryArtist(cand.artist);
    const candTitleNorm = normText(cand.title);

    let best = null;
    let bestScore = 0;

    for (const t of tidalResults) {
      const titleSim = Math.max(
        tokenOverlap(cand.title, t.title),
        tokenOverlap(cand.title, t.fullTitle)
      );
      const exactTitle =
        normText(t.title) === candTitleNorm || normText(t.fullTitle) === candTitleNorm;
      const artistSim = Math.max(
        tokenOverlap(candPrim, t.artist),
        tokenOverlap(cand.artist, t.artist)
      );
      const artistSubMatch =
        normText(t.artist).includes(normText(candPrim)) ||
        normText(candPrim).includes(normText(primaryArtist(t.artist)));

      if ((titleSim < 0.6 && !exactTitle) || (artistSim < 0.4 && !artistSubMatch)) {
        continue;
      }

      if (cand.duration > 0 && t.duration > 0 && Math.abs(cand.duration - t.duration) > 25) {
        continue;
      }

      let score = titleSim * 2.2 + artistSim * 1.5 + (exactTitle ? 0.6 : 0) + (artistSubMatch ? 0.4 : 0);
      if (t.localPath) score += 0.35;
      if (t.audioQuality === 'HI_RES_LOSSLESS') score += 0.15;
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    }

    return best;
  }

  function getArtistAffinity(artistName, now = Date.now()) {
    const aKey = normText(primaryArtist(artistName));
    if (!aKey) return 0;
    const rec = profile.artists[aKey];
    if (!rec) return 0;
    return rec.score * (rec.lastPlayedAt ? decayWeight(rec.lastPlayedAt, now) : 0.6);
  }

  function getGenreAffinity(genres, now = Date.now()) {
    if (!Array.isArray(genres) || genres.length === 0) return 0;
    let total = 0;
    let hits = 0;
    for (const g of genres) {
      const gKey = normText(g);
      const rec = profile.genres[gKey];
      if (!rec) continue;
      total += rec.score * (rec.lastPlayedAt ? decayWeight(rec.lastPlayedAt, now) : 0.6);
      hits += 1;
    }
    return hits > 0 ? total / hits : 0;
  }

  function isTrackKnown(artist, title, localPath) {
    if (localPath) return true;
    const tKey = trackKey(artist, title);
    const rec = profile.tracks[tKey];
    return Boolean(rec && rec.listens > 0);
  }

  function isSuppressed(artist, title, now = Date.now()) {
    const tKey = trackKey(artist, title);
    const rec = profile.tracks[tKey];
    return Boolean(rec && rec.suppressedUntil && rec.suppressedUntil > now);
  }

  function selectDiverseCandidates(scored, seedArtist, count) {
    const pool = [...scored].sort((a, b) => b.score - a.score);
    const selected = [];
    const usedKeys = new Set();
    const artistCounts = new Map();
    const seedArtKey = normText(primaryArtist(seedArtist));

    for (let pass = 0; pass < 3 && selected.length < count; pass++) {
      for (const cand of pool) {
        if (selected.length >= count) break;
        const k = trackKey(cand.artist, cand.title);
        if (usedKeys.has(k)) continue;
        const aKey = normText(primaryArtist(cand.artist));
        const aCount = artistCounts.get(aKey) || 0;
        const prevKey =
          selected.length > 0 ? normText(primaryArtist(selected[selected.length - 1].artist)) : '';

        if (pass === 0) {
          if (selected.length === 0 && aKey === seedArtKey) continue;
          if (prevKey && prevKey === aKey) continue;
          if (aKey === seedArtKey && selected.length < 3 && aCount >= 1) continue;
          if (aCount >= 2) continue;
        } else if (pass === 1) {
          if (prevKey && prevKey === aKey) continue;
          if (aCount >= 2) continue;
        } else {
          if (aCount >= 3) continue;
        }

        usedKeys.add(k);
        artistCounts.set(aKey, aCount + 1);
        selected.push(cand);
      }
    }

    return selected;
  }

  function buildReason({ cand, seedArtist, period, isNewDiscovery, hasTransition, isOffline }) {
    const seedShort = primaryArtist(seedArtist);
    if (isOffline) {
      if (hasTransition) return `Often after ${seedShort}`;
      return `${periodLabel(period)} library pick`;
    }
    if (cand.fromBothSeeds) return 'Session match';
    if (hasTransition) return `Often after ${seedShort}`;
    if (cand.periodMatch) return `Matches ${periodLabel(period)} vibe`;
    if (isNewDiscovery) return `Similar to ${seedShort}`;
    if (!isNewDiscovery && cand.onDisk) return `Library · ${seedShort}`;
    return `Similar to ${seedShort}`;
  }

  async function resolveCandidateToTrack(cand, reasonCtx, score) {
    // 1. 0 ms local disk check
    const localPath = tidarrBridge.findLocalFileForTrack?.({
      artist: cand.artist,
      title: cand.title,
      fullTitle: cand.title,
    });
    if (localPath) {
      const id = `rec:local:${crypto.createHash('sha1').update(localPath).digest('hex').slice(0, 12)}`;
      const localReason = buildReason({
        cand: { ...cand, onDisk: true },
        seedArtist: reasonCtx.seedArtist,
        period: reasonCtx.period,
        isNewDiscovery: false,
        hasTransition: cand.hasTransition,
        isOffline: reasonCtx.isOffline,
      });
      return {
        id,
        title: cand.title,
        artist: cand.artist,
        album: cand.album || '',
        duration: cand.duration || 0,
        coverUrl: `/api/library/cover?path=${encodeURIComponent(localPath)}`,
        coverUrlLarge: `/api/library/cover?path=${encodeURIComponent(localPath)}`,
        audioQuality: 'LOSSLESS',
        explicit: false,
        tidalId: null,
        localPath,
        genre: cand.genres || [],
        reason: localReason,
        isNewDiscovery: false,
        score: Number(score.toFixed(3)),
      };
    }

    // 2. Tidal Lossless/Hi-Res resolution via Tidarr search (NEVER Tidal radio!)
    try {
      const searchRes = await tidarrBridge.searchTidalTracks?.(
        `${primaryArtist(cand.artist)} ${cand.title}`,
        'all'
      );
      if (searchRes?.source !== 'tidal' || !searchRes.tracks?.length) return null;
      const matched = matchTidalCandidate(cand, searchRes.tracks);
      if (!matched) return null;
      const isLocalNow = Boolean(matched.localPath);
      const isNew = !isLocalNow && Boolean(cand.isNewDiscovery);
      const resolvedReason = buildReason({
        cand: { ...cand, onDisk: isLocalNow },
        seedArtist: reasonCtx.seedArtist,
        period: reasonCtx.period,
        isNewDiscovery: isNew,
        hasTransition: cand.hasTransition,
        isOffline: reasonCtx.isOffline,
      });
      return {
        id: isLocalNow
          ? `rec:local:${crypto.createHash('sha1').update(matched.localPath).digest('hex').slice(0, 12)}`
          : `rec:tidal:${matched.id}`,
        title: matched.fullTitle || matched.title || cand.title,
        artist: matched.artist || cand.artist,
        album: matched.album || cand.album || '',
        duration: matched.duration || cand.duration || 0,
        coverUrl: matched.coverUrl || cand.thumbUrl || null,
        coverUrlLarge: matched.coverUrlLarge || matched.coverUrl || cand.thumbUrl || null,
        audioQuality: matched.audioQuality || 'LOSSLESS',
        explicit: Boolean(matched.explicit),
        tidalId: isLocalNow ? null : String(matched.id),
        localPath: matched.localPath || null,
        genre: cand.genres || [],
        reason: resolvedReason,
        isNewDiscovery: isNew,
        score: Number(score.toFixed(3)),
      };
    } catch {
      return null;
    }
  }

  function buildOfflineCandidates(seedTrack, excludeSet, now) {
    const seedPrimKey = normText(primaryArtist(seedTrack.artist));
    const seedGenres = normalizeGenres(seedTrack.genre).length
      ? normalizeGenres(seedTrack.genre)
      : profile.artistGenres[seedPrimKey] || [];
    const seedGenreSet = new Set(seedGenres.map(normText));
    const period = getTimePeriod(new Date(now));
    const bucket = profile.timeBuckets[period];
    const transitions = profile.transitions[seedPrimKey] || {};

    const snapshot = tidarrBridge.getLocalCatalogSnapshot?.() || [];
    const out = [];

    for (const f of snapshot) {
      const cached = profile.fileMetaCache[f.relPath];
      const artist = cached?.artist || f.artist;
      const title = cached?.title || f.title;
      const album = cached?.album || f.album;
      const genres = cached?.genre || profile.artistGenres[normText(primaryArtist(artist))] || [];
      const k = trackKey(artist, title);
      if (excludeSet.has(k) || isSuppressed(artist, title, now)) continue;

      const aKey = normText(primaryArtist(artist));
      let score = 0.25;
      const hasGenreMatch = genres.some((g) => seedGenreSet.has(normText(g)));
      if (hasGenreMatch) score += 0.45;
      if (aKey === seedPrimKey) score += 0.2;
      const transCount = transitions[aKey] || 0;
      if (transCount > 0) score += Math.min(0.6, transCount * 0.2);
      score += Math.max(-0.5, Math.min(0.6, getArtistAffinity(artist, now) * 0.12));
      if (bucket?.artists?.[primaryArtist(artist)]) score += 0.18;

      out.push({
        title,
        artist,
        album,
        duration: 0,
        thumbUrl: null,
        genres,
        onDisk: true,
        localPath: f.relPath,
        isNewDiscovery: false,
        hasTransition: transCount > 0,
        periodMatch: Boolean(bucket?.artists?.[primaryArtist(artist)]),
        fromBothSeeds: false,
        score,
      });
    }

    return out;
  }

  async function recommendNext(body = {}) {
    const seedTrack = body.seedTrack || {};
    const seedArtist = String(seedTrack.artist || '').trim();
    const seedTitle = String(seedTrack.title || '').trim();
    if (!seedTitle) {
      return { recommendations: [], source: 'local-offline' };
    }

    const count = Math.max(1, Math.min(12, Number(body.count) || 6));
    const discoveryMode = ['familiar', 'balanced', 'discover'].includes(body.discoveryMode)
      ? body.discoveryMode
      : 'balanced';
    const recentTracks = Array.isArray(body.recentTracks) ? body.recentTracks.slice(-6) : [];
    const excludeRaw = Array.isArray(body.excludeKeys) ? body.excludeKeys : [];

    const now = Date.now();
    const period = getTimePeriod(new Date(now));
    const bucket = profile.timeBuckets[period];
    const countryCode = tidarrBridge.getCountryCode?.() || 'RO';

    const excludeSet = new Set(excludeRaw.map((x) => String(x || '').toLowerCase()));
    excludeSet.add(trackKey(seedArtist, seedTitle));

    const seedPrimKey = normText(primaryArtist(seedArtist));
    const skippedArtistKeys = new Set(
      recentTracks
        .slice(-3)
        .filter((r) => r && r.skipped)
        .map((r) => normText(primaryArtist(r.artist)))
        .filter(Boolean)
    );

    // Find a secondary completed seed by a different primary artist for session momentum blending
    const secondSeed = [...recentTracks]
      .reverse()
      .find(
        (r) =>
          r &&
          !r.skipped &&
          r.title &&
          normText(primaryArtist(r.artist)) &&
          normText(primaryArtist(r.artist)) !== seedPrimKey
      );

    const [primaryList, secondaryList] = await Promise.all([
      fetchYtmAutomix(seedArtist, seedTitle, countryCode),
      secondSeed
        ? fetchYtmAutomix(secondSeed.artist, secondSeed.title, countryCode)
        : Promise.resolve([]),
    ]);

    const usedOffline = primaryList.length === 0 && secondaryList.length === 0;
    const transitions = profile.transitions[seedPrimKey] || {};
    const candMap = new Map();

    const ingestYtm = (list, weight, isSecondary) => {
      list.forEach((item, idx) => {
        const k = trackKey(item.artist, item.title);
        if (excludeSet.has(k) || isSuppressed(item.artist, item.title, now)) return;

        const rankScore = (1.0 - (idx / 45) * 0.65) * weight;
        const existing = candMap.get(k);
        if (existing) {
          existing.ytmScore += rankScore;
          if (isSecondary) existing.fromBothSeeds = true;
          if (!existing.thumbUrl && item.thumbUrl) existing.thumbUrl = item.thumbUrl;
          return;
        }
        candMap.set(k, {
          ...item,
          genres: profile.artistGenres[normText(primaryArtist(item.artist))] || [],
          ytmScore: rankScore,
          fromBothSeeds: false,
          onDisk: Boolean(
            tidarrBridge.findLocalFileForTrack?.({
              artist: item.artist,
              title: item.title,
              fullTitle: item.title,
            })
          ),
        });
      });
    };

    ingestYtm(primaryList, 1.0, false);
    if (secondaryList.length > 0) ingestYtm(secondaryList, 0.55, true);

    let scoredCandidates = [];
    if (!usedOffline) {
      for (const cand of candMap.values()) {
        const aKey = normText(primaryArtist(cand.artist));
        const known = isTrackKnown(cand.artist, cand.title, cand.onDisk);
        const artAff = getArtistAffinity(cand.artist, now);
        const genAff = getGenreAffinity(cand.genres, now);
        const transCount = transitions[aKey] || 0;
        const transBoost = transCount > 0 ? Math.min(0.45, transCount * 0.16) : 0;
        const periodMatch = Boolean(
          bucket?.artists?.[primaryArtist(cand.artist)] ||
            cand.genres.some((g) => bucket?.genres?.[g])
        );

        let discoveryAdj = 0;
        if (discoveryMode === 'familiar') {
          discoveryAdj = known ? 0.42 : -0.1;
        } else if (discoveryMode === 'discover') {
          discoveryAdj = !known && artAff <= 0.6 ? 0.5 : known ? -0.38 : 0.18;
        } else {
          // Balanced: ~65% fresh discoveries + ~35% familiar gems
          discoveryAdj = !known && artAff <= 0.8 ? 0.22 : !known ? 0.1 : 0.04;
        }

        const skipPenalty = skippedArtistKeys.has(aKey) ? -1.5 : 0;
        const bothBonus = cand.fromBothSeeds ? 0.26 : 0;
        const total =
          cand.ytmScore +
          bothBonus +
          Math.max(-0.5, Math.min(0.55, artAff * 0.1 + genAff * 0.08)) +
          transBoost +
          (periodMatch ? 0.18 : 0) +
          discoveryAdj +
          skipPenalty;

        scoredCandidates.push({
          ...cand,
          isNewDiscovery: !known,
          hasTransition: transCount > 0,
          periodMatch,
          score: total,
        });
      }

      // Gently mix up to 2 top matching local favorites when in familiar or balanced mode
      if (discoveryMode !== 'discover') {
        const localExtras = buildOfflineCandidates(seedTrack, excludeSet, now)
          .sort((a, b) => b.score - a.score)
          .slice(0, discoveryMode === 'familiar' ? 4 : 2);
        for (const le of localExtras) {
          const k = trackKey(le.artist, le.title);
          if (!candMap.has(k)) {
            scoredCandidates.push({
              ...le,
              score: le.score + (discoveryMode === 'familiar' ? 0.4 : 0.1),
            });
          }
        }
      }
    } else {
      scoredCandidates = buildOfflineCandidates(seedTrack, excludeSet, now);
    }

    // Over-select candidates so lossless resolution always yields `count` playable tracks
    const targetPool = selectDiverseCandidates(scoredCandidates, seedArtist, Math.min(count * 3, 24));
    const resolved = [];
    const seenResolvedIds = new Set();

    // Resolve in small concurrent batches until we have `count` tracks
    for (let i = 0; i < targetPool.length && resolved.length < count; i += RESOLVE_CONCURRENCY) {
      const slice = targetPool.slice(i, i + RESOLVE_CONCURRENCY);
      const batch = await runWithConcurrency(slice, RESOLVE_CONCURRENCY, async (cand) => {
        return resolveCandidateToTrack(
          cand,
          { seedArtist, period, isOffline: usedOffline },
          cand.score
        );
      });

      for (const item of batch) {
        if (!item || seenResolvedIds.has(item.id)) continue;
        seenResolvedIds.add(item.id);
        resolved.push(item);
        if (resolved.length >= count) break;
      }
    }

    // Guarantee fallback from local catalog if online resolution came up empty
    if (resolved.length === 0 && !usedOffline) {
      const fallbackPool = selectDiverseCandidates(
        buildOfflineCandidates(seedTrack, excludeSet, now),
        seedArtist,
        count
      );
      for (const cand of fallbackPool) {
        const r = await resolveCandidateToTrack(
          cand,
          { seedArtist, period, isOffline: true },
          cand.score
        );
        if (r && !seenResolvedIds.has(r.id)) {
          seenResolvedIds.add(r.id);
          resolved.push(r);
        }
      }
      return { recommendations: resolved, source: 'local-offline' };
    }

    return {
      recommendations: resolved,
      source: usedOffline ? 'local-offline' : 'ytm-hybrid',
    };
  }

  function buildProfileSummary() {
    const now = Date.now();
    const totalAttempts = profile.totalListens + profile.totalSkips;
    const completionRate =
      totalAttempts > 0 ? Math.round((profile.totalListens / totalAttempts) * 100) : 100;

    // Top genres
    const genreEntries = Object.values(profile.genres)
      .map((g) => ({
        name: g.name,
        score: Math.max(0, g.score * (g.lastPlayedAt ? decayWeight(g.lastPlayedAt, now) : 0.7)),
      }))
      .filter((g) => g.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    const maxGenre = genreEntries[0]?.score || 1;
    const topGenres = genreEntries.map((g) => ({
      name: g.name,
      score: Number(g.score.toFixed(2)),
      pct: Math.max(10, Math.round((g.score / maxGenre) * 100)),
    }));

    // Top artists
    const artistEntries = Object.values(profile.artists)
      .map((a) => ({
        name: a.name,
        listens: a.listens,
        score: Math.max(0, a.score * (a.lastPlayedAt ? decayWeight(a.lastPlayedAt, now) : 0.7)),
      }))
      .filter((a) => a.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    const maxArtist = artistEntries[0]?.score || 1;
    const topArtists = artistEntries.map((a) => ({
      name: a.name,
      listens: a.listens,
      score: Number(a.score.toFixed(2)),
      pct: Math.max(10, Math.round((a.score / maxArtist) * 100)),
    }));

    // Time buckets
    const periods = ['morning', 'afternoon', 'evening', 'night'];
    let peakPeriod = getTimePeriod(new Date(now));
    let peakCount = -1;
    const timeBuckets = {};

    for (const p of periods) {
      const b = profile.timeBuckets[p] || createEmptyTimeBucket();
      if (b.listens > peakCount) {
        peakCount = b.listens;
        peakPeriod = p;
      }
      const bGenres = Object.entries(b.genres || {})
        .sort((a, b2) => b2[1] - a[1])
        .slice(0, 2)
        .map(([n]) => n);
      const bArtists = Object.entries(b.artists || {})
        .sort((a, b2) => b2[1] - a[1])
        .slice(0, 2)
        .map(([n]) => n);
      timeBuckets[p] = {
        listens: b.listens || 0,
        topGenres: bGenres,
        topArtists: bArtists,
      };
    }

    // Top learned transitions
    const transList = [];
    for (const [fromKey, targets] of Object.entries(profile.transitions)) {
      const fromName = profile.artists[fromKey]?.name || fromKey;
      for (const [toKey, count] of Object.entries(targets)) {
        const toName = profile.artists[toKey]?.name || toKey;
        transList.push({ from: fromName, to: toName, count });
      }
    }
    transList.sort((a, b) => b.count - a.count);

    // Human-readable vibe summary
    let vibeSummary = 'Play a few tracks so Onda learns your taste';
    if (topArtists.length > 0) {
      const artistStr = topArtists
        .slice(0, 2)
        .map((a) => a.name)
        .join(' & ');
      const genreStr = topGenres.slice(0, 2).map((g) => g.name).join(' / ');
      if (profile.totalListens >= 5 && genreStr) {
        vibeSummary = `Leaning ${genreStr} — anchored by ${artistStr} (${periodLabel(peakPeriod)} peak)`;
      } else if (genreStr) {
        vibeSummary = `Seeded from your library: ${genreStr} · ${artistStr}`;
      } else {
        vibeSummary = `Centered around ${artistStr}`;
      }
    }

    return {
      totalListens: profile.totalListens,
      totalSkips: profile.totalSkips,
      completionRate,
      libraryAnalyzedCount: Object.keys(profile.fileMetaCache).length,
      peakPeriod,
      vibeSummary,
      topGenres,
      topArtists,
      timeBuckets,
      topTransitions: transList.slice(0, 6),
    };
  }

  async function getForYouMix({ refresh = false, discoveryMode = 'balanced' } = {}) {
    const mode = ['familiar', 'balanced', 'discover'].includes(discoveryMode)
      ? discoveryMode
      : 'balanced';
    const cacheKey = `${mode}`;
    const cached = forYouCache.get(cacheKey);
    if (!refresh && cached && Date.now() < cached.expiresAt) {
      return cached.payload;
    }

    const summary = buildProfileSummary();
    const snapshot = tidarrBridge.getLocalCatalogSnapshot?.() || [];

    // Choose 2–3 diverse seed tracks from top artists or local catalog
    const seedArtists = summary.topArtists.slice(0, 3).map((a) => a.name);
    const seedTracks = [];
    for (const aName of seedArtists) {
      const aNorm = normText(primaryArtist(aName));
      const match = snapshot.find((f) => {
        const meta = profile.fileMetaCache[f.relPath];
        return normText(primaryArtist(meta?.artist || f.artist)) === aNorm;
      });
      if (match) {
        const meta = profile.fileMetaCache[match.relPath];
        seedTracks.push({
          title: meta?.title || match.title,
          artist: meta?.artist || match.artist,
          genre: meta?.genre || [],
        });
      } else {
        seedTracks.push({ title: '', artist: aName, genre: [] });
      }
    }

    if (seedTracks.length === 0 && snapshot.length > 0) {
      // Pick up to 2 diverse tracks from local catalog
      const seenA = new Set();
      for (const f of snapshot) {
        const aKey = normText(primaryArtist(f.artist));
        if (seenA.has(aKey)) continue;
        seenA.add(aKey);
        seedTracks.push({ title: f.title, artist: f.artist, genre: [] });
        if (seedTracks.length >= 2) break;
      }
    }

    if (seedTracks.length === 0) {
      return {
        recommendations: [],
        vibeSummary: summary.vibeSummary,
        source: 'local-offline',
      };
    }

    const results = await Promise.all(
      seedTracks.slice(0, 3).map((s) =>
        recommendNext({
          seedTrack: s.title ? s : { artist: s.artist, title: s.artist },
          recentTracks: [],
          excludeKeys: [],
          count: 4,
          discoveryMode: mode,
        })
      )
    );

    const merged = [];
    const seen = new Set();
    const maxLen = Math.max(...results.map((r) => r.recommendations.length), 0);
    for (let i = 0; i < maxLen; i++) {
      for (const r of results) {
        const item = r.recommendations[i];
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
        if (merged.length >= 9) break;
      }
      if (merged.length >= 9) break;
    }

    const payload = {
      recommendations: merged,
      vibeSummary: summary.vibeSummary,
      source: results.some((r) => r.source === 'ytm-hybrid') ? 'ytm-hybrid' : 'local-offline',
    };
    forYouCache.set(cacheKey, { expiresAt: Date.now() + FOR_YOU_CACHE_TTL_MS, payload });
    return payload;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (pathname === '/api/recommend/profile' && req.method === 'GET') {
        sendJson(res, 200, buildProfileSummary());
        return true;
      }

      if (pathname === '/api/recommend/event' && req.method === 'POST') {
        const body = await readJsonBody(req);
        recordEvent(body);
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (pathname === '/api/recommend/bootstrap' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const list = Array.isArray(body.tracks) ? body.tracks.slice(0, 500) : [];
        for (const t of list) {
          if (t?.artist) applySeededArtist(t.artist, 0.25);
          if (Array.isArray(t?.genre) && t.genre.length > 0) applySeededGenres(t.genre, 0.25);
        }
        if (list.length > 0) scheduleSave();
        sendJson(res, 200, { ok: true, count: list.length });
        return true;
      }

      if (pathname === '/api/recommend/next' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await recommendNext(body);
        sendJson(res, 200, result);
        return true;
      }

      if (pathname === '/api/recommend/for-you' && req.method === 'GET') {
        const refresh = url.searchParams.get('refresh') === '1';
        const discoveryMode = url.searchParams.get('discoveryMode') || 'balanced';
        const result = await getForYouMix({ refresh, discoveryMode });
        sendJson(res, 200, result);
        return true;
      }

      if (pathname === '/api/recommend/similar-artists' && req.method === 'GET') {
        const name = (url.searchParams.get('name') || '').trim();
        const trackTitle = (url.searchParams.get('trackTitle') || '').trim();
        if (!name) {
          sendJson(res, 200, { artists: [] });
          return true;
        }
        const seedNorm = normText(primaryArtist(name));
        const countryCode = tidarrBridge.getCountryCode?.() || 'RO';
        const ytmTracks = await fetchYtmAutomix(name, trackTitle || name, countryCode);
        const counts = new Map();

        // Learned transitions get strong boost
        const trans = profile.transitions[seedNorm] || {};
        for (const [toKey, cnt] of Object.entries(trans)) {
          if (toKey === seedNorm) continue;
          const displayName = profile.artists[toKey]?.name || toKey;
          counts.set(toKey, { name: displayName, score: cnt * 2.5 });
        }

        for (const t of ytmTracks) {
          const prim = primaryArtist(t.artist);
          const k = normText(prim);
          if (!k || k === seedNorm || k === 'unknown artist' || k.length < 2) continue;
          const prev = counts.get(k);
          if (prev) prev.score += 1;
          else counts.set(k, { name: prim, score: 1 });
        }

        const artists = Array.from(counts.values())
          .sort((a, b) => b.score - a.score)
          .slice(0, 10)
          .map((item) => ({ name: item.name, source: 'ytm' }));
        sendJson(res, 200, { artists });
        return true;
      }

      if (pathname === '/api/recommend/reset' && req.method === 'POST') {
        const fileCacheBackup = profile.fileMetaCache;
        const genreCacheBackup = profile.artistGenres;
        profile = createEmptyProfile();
        profile.fileMetaCache = fileCacheBackup;
        profile.artistGenres = genreCacheBackup;
        libraryScanDone = false;
        ytmCache.clear();
        forYouCache.clear();
        dirty = true;
        flushSaveSync();
        void scanLocalCatalogForTaste();
        sendJson(res, 200, buildProfileSummary());
        return true;
      }

      return false;
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Recommendation error' });
      return true;
    }
  }

  function dispose() {
    disposed = true;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    flushSaveSync();
  }

  // Boot profile and schedule non-blocking Day-1 local library scan
  loadProfileSync();
  const bootTimer = setTimeout(() => {
    void scanLocalCatalogForTaste();
  }, 800);
  bootTimer.unref?.();

  return {
    handleRequest,
    dispose,
    recordEvent,
    recommendNext,
    getProfileSummary: buildProfileSummary,
  };
}
