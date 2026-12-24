import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseFile } from 'music-metadata';

const CACHE_FILE = 'onda-lyrics-cache.json';
const MAX_CACHE_ENTRIES = 500;
const TTL_FOUND_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TTL_NOT_FOUND_MS = 24 * 60 * 60 * 1000; // 24 hours
const USER_AGENT = 'OndaAudioPlayer/1.0 (https://github.com/onda-audio-player)';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function normalizeStr(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanTrackTitle(title) {
  return String(title || '')
    .replace(/\s*[\(\[]\s*(?:feat|ft|featuring|prod|with)\.?\s+[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?|radio edit|album version|explicit|clean|single version|deluxe|bonus track|live|mono|stereo)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|radio edit|single version|mono|stereo).*$/gi, '')
    .trim();
}

function getPrimaryArtist(artist) {
  const raw = String(artist || '').trim();
  const split = raw.split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b)\s*/i);
  return (split[0] || raw).trim();
}

export function parseLrc(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return [];

  let offsetMs = 0;
  const offsetMatch = /^\s*\[offset:\s*(-?\d+)\s*\]/im.exec(text);
  if (offsetMatch) {
    offsetMs = Number(offsetMatch[1]) || 0;
  }

  const lines = [];
  const timeTagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const metaTagRe = /^\s*\[(ar|ti|al|au|by|length|offset|re|ve):/i;

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || metaTagRe.test(trimmed)) continue;

    const timestamps = [];
    let match;
    timeTagRe.lastIndex = 0;
    while ((match = timeTagRe.exec(trimmed)) !== null) {
      const mins = Number(match[1]) || 0;
      const secs = Number(match[2]) || 0;
      let ms = 0;
      if (match[3]) {
        ms = match[3].length === 1 ? Number(match[3]) * 100 : match[3].length === 2 ? Number(match[3]) * 10 : Number(match[3]);
      }
      const totalMs = Math.max(0, mins * 60_000 + secs * 1000 + ms + offsetMs);
      timestamps.push(totalMs);
    }

    if (timestamps.length === 0) continue;
    const lyricText = trimmed.replace(timeTagRe, '').trim();
    for (const timeMs of timestamps) {
      lines.push({ timeMs, text: lyricText });
    }
  }

  lines.sort((a, b) => a.timeMs - b.timeMs);
  // Drop pure trailing/leading blank lines while keeping meaningful instrumental gaps inside
  while (lines.length > 0 && !lines[0].text) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1].text) lines.pop();
  return lines;
}

function findSidecarLrc(audioAbsPath) {
  if (!audioAbsPath) return null;
  const dir = path.dirname(audioAbsPath);
  const ext = path.extname(audioAbsPath);
  const base = path.basename(audioAbsPath, ext);
  const direct = path.join(dir, `${base}.lrc`);
  if (fs.existsSync(direct)) return direct;
  const upper = path.join(dir, `${base}.LRC`);
  if (fs.existsSync(upper)) return upper;

  try {
    const targetLower = `${base}.lrc`.toLowerCase();
    for (const entry of fs.readdirSync(dir)) {
      if (entry.toLowerCase() === targetLower) {
        return path.join(dir, entry);
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return null;
}

async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, json: null };
    const json = await res.json();
    return { ok: true, status: res.status, json };
  } catch {
    return { ok: false, status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

export function createLyricsManager({ dataDir, tidarrBridge }) {
  const cachePath = path.join(dataDir, CACHE_FILE);
  const cache = new Map();
  let saveTimer = null;

  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object') cache.set(k, v);
        }
      }
    }
  } catch {
    // start with empty cache
  }

  function scheduleSaveCache() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const obj = {};
      for (const [k, v] of cache.entries()) {
        obj[k] = v;
      }
      fsp.mkdir(dataDir, { recursive: true })
        .then(() => fsp.writeFile(cachePath, JSON.stringify(obj), 'utf8'))
        .catch(() => {});
    }, 600);
    saveTimer.unref?.();
  }

  function setCache(key, payload) {
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, {
      ...payload,
      savedAt: Date.now(),
    });
    scheduleSaveCache();
  }

  function resolveAudioAbsPath({ localPath, tidalId, title, artist, album }) {
    if (localPath && tidarrBridge?.resolveLocalFilePath) {
      const abs = tidarrBridge.resolveLocalFilePath(localPath);
      if (abs && fs.existsSync(abs)) return abs;
    }
    if (tidalId && tidarrBridge?.getMappedLocalPath) {
      const rel = tidarrBridge.getMappedLocalPath(tidalId);
      if (rel) {
        const abs = tidarrBridge.resolveLocalFilePath(rel);
        if (abs && fs.existsSync(abs)) return abs;
      }
    }
    if (title && artist && tidarrBridge?.findLocalFileForTrack) {
      const rel = tidarrBridge.findLocalFileForTrack({
        title,
        fullTitle: title,
        artist,
        album: album || '',
      });
      if (rel) {
        const abs = tidarrBridge.resolveLocalFilePath(rel);
        if (abs && fs.existsSync(abs)) return abs;
      }
    }
    return null;
  }

  function scoreLrclibCandidate(item, cleanArtistNorm, cleanTitleNorm, durationSec) {
    if (!item || typeof item !== 'object') return -1;
    const itemTitle = normalizeStr(cleanTrackTitle(item.trackName || item.name || ''));
    const itemArtist = normalizeStr(getPrimaryArtist(item.artistName || ''));
    if (!itemTitle) return -1;

    let score = 0;
    if (itemArtist === cleanArtistNorm) score += 50;
    else if (itemArtist && cleanArtistNorm && (itemArtist.includes(cleanArtistNorm) || cleanArtistNorm.includes(itemArtist))) {
      score += 25;
    } else {
      return -1;
    }

    if (itemTitle === cleanTitleNorm) score += 50;
    else if (itemTitle.includes(cleanTitleNorm) || cleanTitleNorm.includes(itemTitle)) score += 22;
    else return -1;

    if (durationSec > 0 && typeof item.duration === 'number' && item.duration > 0) {
      const diff = Math.abs(item.duration - durationSec);
      if (diff <= 5) score += 25;
      else if (diff <= 15) score += 12;
      else if (diff > 45) score -= 25;
    }

    if (typeof item.syncedLyrics === 'string' && item.syncedLyrics.trim()) score += 20;
    else if (typeof item.plainLyrics === 'string' && item.plainLyrics.trim()) score += 6;
    else if (item.instrumental) score += 4;
    else return -1;

    return score;
  }

  async function lookupLyrics({ title, artist, album = '', duration = 0, localPath = '', tidalId = '', refresh = false }) {
    const cleanTitle = cleanTrackTitle(title) || String(title || '').trim();
    const primaryArtist = getPrimaryArtist(artist);
    const cacheKey = `${normalizeStr(primaryArtist)}::${normalizeStr(cleanTitle)}`;
    const absPath = resolveAudioAbsPath({ localPath, tidalId, title, artist, album });
    const lrcPath = findSidecarLrc(absPath);

    // 1. Check disk cache (invalidate if a local .lrc sidecar was modified after cache save)
    if (!refresh && cacheKey && cache.has(cacheKey)) {
      const entry = cache.get(cacheKey);
      const ttl = entry.status === 'not-found' ? TTL_NOT_FOUND_MS : TTL_FOUND_MS;
      let staleByLocalLrc = false;
      if (lrcPath) {
        try {
          const st = fs.statSync(lrcPath);
          if (entry.source !== 'local-lrc' || st.mtimeMs > (entry.savedAt || 0)) {
            staleByLocalLrc = true;
          }
        } catch {
          // ignore
        }
      }
      if (!staleByLocalLrc && Date.now() - (entry.savedAt || 0) < ttl) {
        const { savedAt: _omit, ...rest } = entry;
        return { ...rest, cached: true, trackTitle: title, artistName: artist };
      }
    }

    // 2a. Local .lrc sidecar (highest priority, 100% offline)
    if (lrcPath) {
      try {
        const raw = await fsp.readFile(lrcPath, 'utf8');
        const syncedLines = parseLrc(raw);
        if (syncedLines.length > 0) {
          const result = {
            status: 'synced',
            source: 'local-lrc',
            syncedLines,
            plainLyrics: syncedLines.map((l) => l.text).join('\n'),
            cached: false,
            trackTitle: title,
            artistName: artist,
          };
          if (cacheKey) setCache(cacheKey, result);
          return result;
        }
        if (raw.trim()) {
          const result = {
            status: 'plain',
            source: 'local-lrc',
            syncedLines: [],
            plainLyrics: raw.trim(),
            cached: false,
            trackTitle: title,
            artistName: artist,
          };
          if (cacheKey) setCache(cacheKey, result);
          return result;
        }
      } catch {
        // continue cascade
      }
    }

    // 2b. Embedded lyrics inside local audio file tags (USLT/SYLT/FLAC LYRICS)
    if (absPath) {
      try {
        const meta = await parseFile(absPath, { duration: false, skipCovers: true });
        const lyricsArr = meta?.common?.lyrics;
        if (Array.isArray(lyricsArr) && lyricsArr.length > 0) {
          for (const entry of lyricsArr) {
            if (entry && typeof entry === 'object' && Array.isArray(entry.syncText) && entry.syncText.length > 0) {
              const syncedLines = entry.syncText
                .filter((s) => s && typeof s.timestamp === 'number')
                .map((s) => ({
                  timeMs: Math.max(0, Math.round(s.timestamp)),
                  text: String(s.text || '').trim(),
                }))
                .sort((a, b) => a.timeMs - b.timeMs);
              if (syncedLines.length > 0) {
                const result = {
                  status: 'synced',
                  source: 'embedded',
                  syncedLines,
                  plainLyrics: syncedLines.map((l) => l.text).join('\n'),
                  cached: false,
                  trackTitle: title,
                  artistName: artist,
                };
                if (cacheKey) setCache(cacheKey, result);
                return result;
              }
            }
            const rawText = typeof entry === 'string' ? entry : typeof entry?.text === 'string' ? entry.text : '';
            if (rawText.trim()) {
              const syncedLines = parseLrc(rawText);
              if (syncedLines.length > 0) {
                const result = {
                  status: 'synced',
                  source: 'embedded',
                  syncedLines,
                  plainLyrics: syncedLines.map((l) => l.text).join('\n'),
                  cached: false,
                  trackTitle: title,
                  artistName: artist,
                };
                if (cacheKey) setCache(cacheKey, result);
                return result;
              }
              const result = {
                status: 'plain',
                source: 'embedded',
                syncedLines: [],
                plainLyrics: rawText.trim(),
                cached: false,
                trackTitle: title,
                artistName: artist,
              };
              if (cacheKey) setCache(cacheKey, result);
              return result;
            }
          }
        }
      } catch {
        // continue cascade
      }
    }

    // 3. LRCLIB API (exact /get, then scored /search)
    let plainFallbackCandidate = null;
    if (cleanTitle && primaryArtist) {
      const qs = new URLSearchParams({
        artist_name: primaryArtist,
        track_name: cleanTitle,
      });
      if (album) qs.set('album_name', album);
      if (duration > 0) qs.set('duration', String(Math.round(duration)));

      const exact = await fetchJsonWithTimeout(`https://lrclib.net/api/get?${qs.toString()}`, 4500);
      if (exact.ok && exact.json) {
        if (typeof exact.json.syncedLyrics === 'string' && exact.json.syncedLyrics.trim()) {
          const syncedLines = parseLrc(exact.json.syncedLyrics);
          if (syncedLines.length >= 2) {
            const result = {
              status: 'synced',
              source: 'lrclib',
              syncedLines,
              plainLyrics: typeof exact.json.plainLyrics === 'string' && exact.json.plainLyrics.trim()
                ? exact.json.plainLyrics.trim()
                : syncedLines.map((l) => l.text).join('\n'),
              cached: false,
              trackTitle: title,
              artistName: artist,
            };
            if (cacheKey) setCache(cacheKey, result);
            return result;
          }
        }
        if (exact.json.instrumental === true) {
          const result = {
            status: 'instrumental',
            source: 'lrclib',
            syncedLines: [],
            plainLyrics: null,
            cached: false,
            trackTitle: title,
            artistName: artist,
          };
          if (cacheKey) setCache(cacheKey, result);
          return result;
        }
        if (typeof exact.json.plainLyrics === 'string' && exact.json.plainLyrics.trim()) {
          plainFallbackCandidate = {
            status: 'plain',
            source: 'lrclib',
            syncedLines: [],
            plainLyrics: exact.json.plainLyrics.trim(),
          };
        }
      }

      // Search LRCLIB to locate synced lyrics if /get missed or only returned plain text
      const cleanArtistNorm = normalizeStr(primaryArtist);
      const cleanTitleNorm = normalizeStr(cleanTitle);
      const searchQueries = [
        `https://lrclib.net/api/search?track_name=${encodeURIComponent(cleanTitle)}&artist_name=${encodeURIComponent(primaryArtist)}`,
        `https://lrclib.net/api/search?q=${encodeURIComponent(`${primaryArtist} ${cleanTitle}`)}`,
      ];

      for (const sUrl of searchQueries) {
        const sRes = await fetchJsonWithTimeout(sUrl, 4500);
        if (!sRes.ok || !Array.isArray(sRes.json) || sRes.json.length === 0) continue;

        let best = null;
        let bestScore = -1;
        for (const item of sRes.json) {
          const sc = scoreLrclibCandidate(item, cleanArtistNorm, cleanTitleNorm, duration);
          if (sc > bestScore) {
            bestScore = sc;
            best = item;
          }
        }

        if (best && bestScore >= 65) {
          if (typeof best.syncedLyrics === 'string' && best.syncedLyrics.trim()) {
            const syncedLines = parseLrc(best.syncedLyrics);
            if (syncedLines.length >= 2) {
              const result = {
                status: 'synced',
                source: 'lrclib',
                syncedLines,
                plainLyrics: typeof best.plainLyrics === 'string' && best.plainLyrics.trim()
                  ? best.plainLyrics.trim()
                  : syncedLines.map((l) => l.text).join('\n'),
                cached: false,
                trackTitle: title,
                artistName: artist,
              };
              if (cacheKey) setCache(cacheKey, result);
              return result;
            }
          }
          if (best.instrumental === true && !plainFallbackCandidate) {
            const result = {
              status: 'instrumental',
              source: 'lrclib',
              syncedLines: [],
              plainLyrics: null,
              cached: false,
              trackTitle: title,
              artistName: artist,
            };
            if (cacheKey) setCache(cacheKey, result);
            return result;
          }
          if (typeof best.plainLyrics === 'string' && best.plainLyrics.trim() && !plainFallbackCandidate) {
            plainFallbackCandidate = {
              status: 'plain',
              source: 'lrclib',
              syncedLines: [],
              plainLyrics: best.plainLyrics.trim(),
            };
          }
        }
      }
    }

    // 4. Plain text fallback (LRCLIB plain first, then lyrics.ovh)
    if (plainFallbackCandidate) {
      const result = {
        ...plainFallbackCandidate,
        cached: false,
        trackTitle: title,
        artistName: artist,
      };
      if (cacheKey) setCache(cacheKey, result);
      return result;
    }

    if (cleanTitle && primaryArtist) {
      const ovh = await fetchJsonWithTimeout(
        `https://api.lyrics.ovh/v1/${encodeURIComponent(primaryArtist)}/${encodeURIComponent(cleanTitle)}`,
        3500
      );
      if (ovh.ok && typeof ovh.json?.lyrics === 'string' && ovh.json.lyrics.trim()) {
        const result = {
          status: 'plain',
          source: 'plain-fallback',
          syncedLines: [],
          plainLyrics: ovh.json.lyrics.trim(),
          cached: false,
          trackTitle: title,
          artistName: artist,
        };
        if (cacheKey) setCache(cacheKey, result);
        return result;
      }
    }

    const notFound = {
      status: 'not-found',
      source: 'none',
      syncedLines: [],
      plainLyrics: null,
      cached: false,
      trackTitle: title,
      artistName: artist,
    };
    if (cacheKey) setCache(cacheKey, notFound);
    return notFound;
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return true;
    }

    if (url.pathname !== '/api/lyrics' || req.method !== 'GET') {
      return false;
    }

    const title = (url.searchParams.get('title') || '').trim();
    const artist = (url.searchParams.get('artist') || '').trim();
    const album = (url.searchParams.get('album') || '').trim();
    const duration = Number(url.searchParams.get('duration') || '0') || 0;
    const localPath = (url.searchParams.get('localPath') || '').trim();
    const tidalId = (url.searchParams.get('tidalId') || '').trim();
    const refresh = url.searchParams.get('refresh') === '1';

    if (!title && !localPath) {
      sendJson(res, 400, { error: 'Missing title or localPath' });
      return true;
    }

    const result = await lookupLyrics({
      title,
      artist,
      album,
      duration,
      localPath,
      tidalId,
      refresh,
    });
    sendJson(res, 200, result);
    return true;
  }

  function dispose() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      try {
        const obj = {};
        for (const [k, v] of cache.entries()) obj[k] = v;
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(cachePath, JSON.stringify(obj), 'utf8');
      } catch {
        // ignore write errors on shutdown
      }
    }
  }

  return { handleRequest, dispose, lookupLyrics };
}
