import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { parseFile } from 'music-metadata';

const DEFAULT_CONFIG = {
  tidarrUrl: 'http://127.0.0.1:8484',
  tidarrDataDir: path.join(os.homedir(), 'Downloads', 'tidarr_data'),
  musicDir: path.join(os.homedir(), 'Music'),
  apiKey: '',
  quality: 'max',
  instantStream: true,
  autoDownload: false,
};

const AUDIO_EXTENSIONS = new Set([
  '.flac',
  '.wav',
  '.aiff',
  '.aif',
  '.alac',
  '.m4a',
  '.mp3',
  '.ogg',
  '.opus',
  '.aac',
  '.webm',
]);

const MIME_TYPES = {
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.webm': 'audio/webm',
};

const SEARCH_CACHE_TTL_MS = 60_000;
const STATUS_CACHE_TTL_MS = 10_000;
const SIGNED_STREAM_CACHE_TTL_MS = 180_000;
const JOB_MAX_WAIT_MS = 180_000;
const MIN_STABLE_BYTES = 4096;
const MAX_PROBE_BATCH = 50;

function normalizeText(str) {
  return String(str || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripExt(fileName) {
  const idx = fileName.lastIndexOf('.');
  return idx > 0 ? fileName.slice(0, idx) : fileName;
}

function inferFormatFromPath(fileName, container, codec) {
  const ext = path.extname(fileName).slice(1).toUpperCase();
  const c = String(codec || '').toUpperCase();
  const cont = String(container || '').toUpperCase();
  if (c.includes('FLAC') || ext === 'FLAC') return 'FLAC';
  if (c.includes('ALAC') || ext === 'ALAC') return 'ALAC';
  if (ext === 'AIFF' || ext === 'AIF' || cont.includes('AIFF')) return 'AIFF';
  if (ext === 'WAV' || c.includes('PCM')) return 'WAV';
  if (c.includes('OPUS') || ext === 'OPUS') return 'OPUS';
  if (c.includes('VORBIS') || ext === 'OGG') return 'OGG';
  if (c.includes('AAC') || ext === 'AAC') return 'AAC';
  if (ext === 'M4A' || cont.includes('MP4')) return 'M4A';
  if (ext === 'MP3' || c.includes('MPEG')) return 'MP3';
  return ext || 'AUDIO';
}

function isLosslessFormat(format, metaLossless) {
  if (metaLossless === true) return true;
  return ['FLAC', 'WAV', 'AIFF', 'ALAC'].includes(format);
}

function normalizeTidarrUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return DEFAULT_CONFIG.tidarrUrl;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return DEFAULT_CONFIG.tidarrUrl;
    }
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_CONFIG.tidarrUrl;
  }
}

function sendJson(res, statusCode, payload) {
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
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function tidalImageUrl(uuid, size = 320) {
  if (!uuid || typeof uuid !== 'string') return null;
  const clean = uuid.trim();
  if (!clean) return null;
  return `https://resources.tidal.com/images/${clean.replace(/-/g, '/')}/${size}x${size}.jpg`;
}

function tidalArtistImageUrl(uuid, size = 750) {
  return tidalImageUrl(uuid, size);
}

function cleanTidalBio(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\[wimpLink[^\]]*\]([\s\S]*?)\[\/wimpLink\]/gi, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned || null;
}

function qualityRank(q) {
  if (q === 'HI_RES_LOSSLESS') return 3;
  if (q === 'LOSSLESS') return 2;
  if (q === 'HIGH') return 1;
  return 0;
}

function parseMetaFromRelPath(relPath) {
  const parts = relPath.split(/[/\\]+/).filter(Boolean);
  const fileName = parts[parts.length - 1] || relPath;
  const baseName = stripExt(fileName);
  const cleanTitle = baseName.replace(/^\d{1,3}[\s._-]+/, '').trim() || baseName;

  let artist = 'Unknown artist';
  let album = '';
  if (parts.length >= 3) {
    artist = parts[parts.length - 3];
    album = parts[parts.length - 2].replace(/^\d{4}\s*-\s*/, '').trim();
  } else if (parts.length === 2) {
    artist = parts[0];
  } else {
    const dashIdx = cleanTitle.indexOf(' - ');
    if (dashIdx > 0) {
      return {
        fileName,
        title: cleanTitle.slice(dashIdx + 3).trim() || cleanTitle,
        artist: cleanTitle.slice(0, dashIdx).trim() || 'Unknown artist',
        album: '',
      };
    }
  }

  return { fileName, title: cleanTitle, artist, album };
}

function mapQualityBadge(audioQuality, mediaTags) {
  const tags = Array.isArray(mediaTags) ? mediaTags.map((t) => String(t).toUpperCase()) : [];
  const q = String(audioQuality || '').toUpperCase();
  if (tags.includes('HIRES_LOSSLESS') || q === 'HI_RES_LOSSLESS' || q === 'HI_RES') {
    return 'HI_RES_LOSSLESS';
  }
  if (tags.includes('LOSSLESS') || q === 'LOSSLESS') {
    return 'LOSSLESS';
  }
  if (q === 'HIGH') return 'HIGH';
  return q || 'LOSSLESS';
}

export function createTidarrBridge({
  rootDir,
  configFile = path.join(rootDir, 'onda-tidarr.config.json'),
  indexFile = path.join(rootDir, 'onda-tidarr.index.json'),
  defaultConfig = DEFAULT_CONFIG,
} = {}) {
  let config = { ...defaultConfig };
  let byTidalId = {};

  /** @type {Map<string, { relPath: string, absPath: string, size: number, mtimeMs: number, normPath: string, normName: string, fileName: string }>} */
  const localFiles = new Map();
  let scanningPromise = null;
  let watcher = null;
  let watchDebounceTimer = null;

  /** @type {Map<string, { expiresAt: number, payload: any }>} */
  const searchCache = new Map();
  /** @type {Map<string, { expiresAt: number, payload: any }>} */
  const artistCache = new Map();
  /** @type {Map<string, { expiresAt: number, tracks: any[] }>} */
  const albumTracksCache = new Map();
  const ARTIST_CACHE_TTL_MS = 15 * 60 * 1000;
  const ARTIST_CACHE_MAX = 80;
  const ALBUM_TRACKS_CACHE_MAX = 100;
  /** @type {Map<string, { url: string, expiresAt: number }>} */
  const signedStreamCache = new Map();
  let cachedSearchRoute = null;
  let cachedCountryCode = null;
  let cachedStatus = null;

  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {Map<string, { stop: () => void, checkNow: () => void }>} */
  const jobWatchers = new Map();

  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set();
  let sseKeepaliveTimer = null;

  function loadConfigSync() {
    try {
      if (fs.existsSync(configFile)) {
        const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        config = {
          tidarrUrl: normalizeTidarrUrl(parsed.tidarrUrl ?? defaultConfig.tidarrUrl),
          tidarrDataDir: String(parsed.tidarrDataDir ?? defaultConfig.tidarrDataDir).trim(),
          musicDir: String(parsed.musicDir ?? defaultConfig.musicDir).trim(),
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
          quality: ['max', 'high', 'normal'].includes(parsed.quality)
            ? parsed.quality
            : defaultConfig.quality,
          instantStream:
            typeof parsed.instantStream === 'boolean'
              ? parsed.instantStream
              : defaultConfig.instantStream,
          autoDownload:
            typeof parsed.autoDownload === 'boolean'
              ? parsed.autoDownload
              : Boolean(defaultConfig.autoDownload),
        };
      }
    } catch {
      config = { ...defaultConfig };
    }
  }

  async function saveConfig() {
    const tmp = `${configFile}.tmp`;
    await fsp.mkdir(path.dirname(configFile), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(config, null, 2), 'utf8');
    await fsp.rename(tmp, configFile);
  }

  function loadIndexSync() {
    try {
      if (fs.existsSync(indexFile)) {
        const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
        if (parsed && typeof parsed.byTidalId === 'object' && parsed.byTidalId) {
          byTidalId = { ...parsed.byTidalId };
        }
      }
    } catch {
      byTidalId = {};
    }
  }

  let saveIndexTimer = null;
  function scheduleSaveIndex() {
    if (saveIndexTimer) return;
    saveIndexTimer = setTimeout(async () => {
      saveIndexTimer = null;
      try {
        const tmp = `${indexFile}.tmp`;
        await fsp.mkdir(path.dirname(indexFile), { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify({ byTidalId }, null, 2), 'utf8');
        await fsp.rename(tmp, indexFile);
      } catch {
        // Ignore index write failure
      }
    }, 150);
  }

  function resolveApiKey() {
    if (config.apiKey && config.apiKey.trim().length > 0) {
      return { key: config.apiKey.trim(), source: 'custom' };
    }
    if (config.tidarrDataDir) {
      const keyPath = path.join(config.tidarrDataDir, '.tidarr-api-key');
      try {
        if (fs.existsSync(keyPath)) {
          const val = fs.readFileSync(keyPath, 'utf8').trim();
          if (val.length > 0) {
            return { key: val, source: 'auto' };
          }
        }
      } catch {
        // Ignore unreadable key file
      }
    }
    return { key: '', source: 'none' };
  }

  function getAuthHeaders(extra = {}) {
    const { key } = resolveApiKey();
    const headers = { ...extra };
    if (key) {
      headers['X-Api-Key'] = key;
    }
    return headers;
  }

  function getPublicConfig() {
    const { source } = resolveApiKey();
    return {
      tidarrUrl: config.tidarrUrl,
      tidarrDataDir: config.tidarrDataDir,
      musicDir: config.musicDir,
      quality: config.quality,
      instantStream: config.instantStream,
      autoDownload: config.autoDownload,
      hasApiKey: source !== 'none',
      apiKeySource: source,
    };
  }

  function safeResolveMusicPath(relPath) {
    if (!config.musicDir) return null;
    if (!relPath || typeof relPath !== 'string') return null;
    if (relPath.includes('\0')) return null;

    const rootAbs = path.resolve(config.musicDir);
    const cleaned = relPath.replace(/^[/\\]+/, '');
    const candidate = path.resolve(rootAbs, cleaned);
    const rootWithSep = rootAbs.endsWith(path.sep) ? rootAbs : rootAbs + path.sep;

    if (candidate !== rootAbs && !candidate.startsWith(rootWithSep)) {
      return null;
    }
    // Check case-insensitive match on Windows
    if (process.platform === 'win32') {
      const lowerRoot = rootWithSep.toLowerCase();
      const lowerCand = candidate.toLowerCase();
      if (lowerCand !== rootAbs.toLowerCase() && !lowerCand.startsWith(lowerRoot)) {
        return null;
      }
    }
    return candidate;
  }

  async function walkAudioFiles(dir, rootAbs, out) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'avchd' || entry.name.toLowerCase() === 'bdmv') {
          continue;
        }
        await walkAudioFiles(full, rootAbs, out);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!AUDIO_EXTENSIONS.has(ext)) continue;
        try {
          const st = await fsp.stat(full);
          const relPath = path.relative(rootAbs, full).split(path.sep).join('/');
          out.set(relPath, {
            relPath,
            absPath: full,
            fileName: entry.name,
            size: st.size,
            mtimeMs: st.mtimeMs,
            normPath: normalizeText(stripExt(relPath)),
            normName: normalizeText(stripExt(entry.name)),
          });
        } catch {
          // File may have been deleted mid-scan
        }
      }
    }
  }

  async function scanLocalFiles() {
    if (scanningPromise) return scanningPromise;
    scanningPromise = (async () => {
      const next = new Map();
      if (config.musicDir) {
        const rootAbs = path.resolve(config.musicDir);
        await walkAudioFiles(rootAbs, rootAbs, next);
      }
      localFiles.clear();
      for (const [k, v] of next.entries()) {
        localFiles.set(k, v);
      }
      for (const w of jobWatchers.values()) {
        w.checkNow();
      }
    })().finally(() => {
      scanningPromise = null;
    });
    return scanningPromise;
  }

  function startMusicWatcher() {
    stopMusicWatcher();
    if (!config.musicDir) return;
    try {
      if (!fs.existsSync(config.musicDir)) return;
      watcher = fs.watch(config.musicDir, { recursive: true }, (_event, filename) => {
        if (!filename) {
          scheduleRescan();
          return;
        }
        const ext = path.extname(String(filename)).toLowerCase();
        if (!ext || AUDIO_EXTENSIONS.has(ext)) {
          scheduleRescan();
        }
      });
      watcher.on('error', () => {
        // Silently degrade to polling if fs.watch errors
      });
    } catch {
      watcher = null;
    }
  }

  function stopMusicWatcher() {
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
  }

  function scheduleRescan() {
    if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      void scanLocalFiles();
    }, 120);
  }

  function broadcastEvent(eventName, data) {
    if (sseClients.size === 0) return;
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(chunk);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function serializeJob(job) {
    return {
      jobId: job.jobId,
      tidalId: job.tidalId,
      title: job.title,
      artist: job.artist,
      mode: job.mode,
      status: job.status,
      streamUrl: job.streamUrl,
      localPath: job.localPath,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt || null,
      error: job.error || null,
    };
  }

  function findLocalFileForTrack(track) {
    const id = track?.id !== undefined ? String(track.id) : '';
    if (id && byTidalId[id]) {
      const mapped = byTidalId[id];
      const abs = safeResolveMusicPath(mapped);
      if (abs && fs.existsSync(abs)) {
        return mapped;
      }
      delete byTidalId[id];
      scheduleSaveIndex();
    }

    const titleNorm = normalizeText(track?.title || '');
    const fullTitleNorm = normalizeText(track?.fullTitle || track?.title || '');
    const artistNorm = normalizeText(track?.artist || '');
    const albumNorm = normalizeText(track?.album || '');

    if (!titleNorm && !fullTitleNorm) return null;

    let bestPath = null;
    let bestScore = 0;

    for (const info of localFiles.values()) {
      const nameClean = info.normName.replace(/^\d+\s+/, '').trim();
      const titleHit =
        (fullTitleNorm && (nameClean === fullTitleNorm || info.normName.includes(fullTitleNorm))) ||
        (titleNorm && (nameClean === titleNorm || info.normName.includes(titleNorm)));

      if (!titleHit) continue;

      let score = 0;
      if (fullTitleNorm && nameClean === fullTitleNorm) score += 60;
      else if (titleNorm && nameClean === titleNorm) score += 50;
      else score += 30;

      if (artistNorm) {
        const artistTokens = artistNorm.split(' ').filter((t) => t.length >= 2);
        const pathTokens = info.normPath;
        if (pathTokens.includes(artistNorm)) score += 35;
        else if (artistTokens.length > 0 && artistTokens.every((t) => pathTokens.includes(t))) {
          score += 25;
        } else {
          // If artist doesn't match at all, avoid false positives for common titles
          score -= 20;
        }
      }

      if (albumNorm && albumNorm.length >= 3 && info.normPath.includes(albumNorm)) {
        score += 18;
      }

      if (score >= 45 && score > bestScore) {
        bestScore = score;
        bestPath = info.relPath;
      }
    }

    return bestPath;
  }

  async function probeLocalAudioFile(relPath) {
    const absPath = safeResolveMusicPath(relPath);
    if (!absPath) {
      const err = new Error('Forbidden path');
      err.statusCode = 403;
      throw err;
    }

    const st = await fsp.stat(absPath);
    const normalizedRel = path.relative(path.resolve(config.musicDir), absPath).split(path.sep).join('/');
    const parsedFromPath = parseMetaFromRelPath(normalizedRel);

    let title = parsedFromPath.title;
    let artist = parsedFromPath.artist;
    let album = parsedFromPath.album;
    let duration = 0;
    let format = inferFormatFromPath(parsedFromPath.fileName);
    let codec = format;
    let sampleRate = 44100;
    let bitsPerSample = null;
    let bitrate = null;
    let channels = 2;
    let lossless = isLosslessFormat(format);
    let trackNo = null;
    let discNo = null;
    let genre = [];
    let year = null;
    let replayGainDb = null;
    let hasCover = false;

    try {
      const meta = await parseFile(absPath, { duration: true, skipCovers: false });
      const { common, format: fmt } = meta;
      if (common.title) title = common.title;
      if (common.artist) artist = common.artist;
      else if (common.artists?.length) artist = common.artists.join(', ');
      if (common.album) album = common.album;
      if (typeof common.track?.no === 'number') trackNo = common.track.no;
      if (typeof common.disk?.no === 'number') discNo = common.disk.no;
      if (Array.isArray(common.genre) && common.genre.length > 0) {
        genre = Array.from(
          new Set(
            common.genre
              .flatMap((g) => String(g).split(/[,;/]/))
              .map((s) => s.trim())
              .filter(Boolean)
          )
        );
      }
      if (typeof common.year === 'number' && Number.isFinite(common.year)) {
        year = common.year;
      }
      if (common.picture && common.picture.length > 0) hasCover = true;

      if (typeof common.replaygain_track_gain?.dB === 'number') {
        replayGainDb = common.replaygain_track_gain.dB;
      } else if (typeof common.replaygain_album_gain?.dB === 'number') {
        replayGainDb = common.replaygain_album_gain.dB;
      }

      if (fmt.duration && Number.isFinite(fmt.duration)) duration = fmt.duration;
      format = inferFormatFromPath(parsedFromPath.fileName, fmt.container, fmt.codec);
      codec = fmt.codec || format;
      if (fmt.sampleRate) sampleRate = fmt.sampleRate;
      if (typeof fmt.bitsPerSample === 'number') bitsPerSample = fmt.bitsPerSample;
      if (typeof fmt.bitrate === 'number') bitrate = Math.round(fmt.bitrate / 1000);
      if (typeof fmt.numberOfChannels === 'number') channels = fmt.numberOfChannels;
      lossless = isLosslessFormat(format, fmt.lossless);
    } catch {
      // Fallback cleanly to path-derived metadata
    }

    return {
      fileName: parsedFromPath.fileName,
      title,
      artist,
      album,
      duration,
      format,
      codec,
      sampleRate,
      bitsPerSample,
      bitrate,
      channels,
      lossless,
      fileSize: st.size,
      trackNo,
      discNo,
      genre,
      year,
      replayGainDb,
      serverFilePath: normalizedRel,
      hasCover,
    };
  }

  async function extractCoverBuffer(relPath) {
    const absPath = safeResolveMusicPath(relPath);
    if (!absPath) {
      const err = new Error('Forbidden path');
      err.statusCode = 403;
      throw err;
    }
    const meta = await parseFile(absPath, { duration: false, skipCovers: false });
    const pic = meta.common.picture?.[0];
    if (!pic || !pic.data?.length) return null;
    return {
      data: Buffer.from(pic.data),
      format: pic.format || 'image/jpeg',
    };
  }

  async function fetchTidarrJson(urlPath, timeoutMs = 4000) {
    const target = `${config.tidarrUrl}${urlPath}`;
    const res = await fetch(target, {
      method: 'GET',
      headers: getAuthHeaders({ Accept: 'application/json' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json, text };
  }

  async function checkTidarrStatus(force = false) {
    if (!force && cachedStatus && Date.now() < cachedStatus.expiresAt) {
      return {
        ...cachedStatus.value,
        localFileCount: localFiles.size,
        activeJobs: Array.from(jobs.values())
          .filter((j) => j.status === 'downloading' || j.status === 'streaming')
          .map(serializeJob),
      };
    }

    const publicCfg = getPublicConfig();
    let online = false;
    let error = null;
    let version = null;
    let countryCode = cachedCountryCode;

    try {
      const res = await fetchTidarrJson('/api/settings', 2200);
      if (res.ok && res.json && typeof res.json === 'object') {
        online = true;
        version = res.json.version || res.json.tidarrVersion || null;
        const cc =
          res.json.tiddl_config?.auth?.country_code ||
          res.json.country_code ||
          res.json.countryCode;
        if (typeof cc === 'string' && cc.trim().length === 2) {
          countryCode = cc.trim().toUpperCase();
          cachedCountryCode = countryCode;
        }
      } else if (res.status === 401 || res.status === 403) {
        online = true;
        error = 'Tidarr API key was rejected (HTTP ' + res.status + ').';
      } else {
        // Fallback probe on root or /api/health
        const health = await fetch(`${config.tidarrUrl}/`, {
          method: 'GET',
          signal: AbortSignal.timeout(1500),
        });
        if (health.status < 500) {
          online = true;
        } else {
          error = `Tidarr returned HTTP ${res.status}.`;
        }
      }
    } catch (err) {
      online = false;
      error = `Tidarr is not reachable at ${config.tidarrUrl}.`;
    }

    const value = {
      online,
      tidarrUrl: publicCfg.tidarrUrl,
      tidarrDataDir: publicCfg.tidarrDataDir,
      musicDir: publicCfg.musicDir,
      quality: publicCfg.quality,
      instantStream: publicCfg.instantStream,
      autoDownload: publicCfg.autoDownload,
      hasApiKey: publicCfg.hasApiKey,
      apiKeySource: publicCfg.apiKeySource,
      countryCode: countryCode || null,
      version,
      error,
    };

    cachedStatus = {
      expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
      value,
    };

    return {
      ...value,
      localFileCount: localFiles.size,
      activeJobs: Array.from(jobs.values())
        .filter((j) => j.status === 'downloading' || j.status === 'streaming')
        .map(serializeJob),
    };
  }

  async function resolveCountryCode() {
    if (cachedCountryCode) return cachedCountryCode;
    try {
      const res = await fetchTidarrJson('/api/settings', 2000);
      if (res.ok && res.json) {
        const cc =
          res.json.tiddl_config?.auth?.country_code ||
          res.json.country_code ||
          res.json.countryCode;
        if (typeof cc === 'string' && cc.trim().length === 2) {
          cachedCountryCode = cc.trim().toUpperCase();
          return cachedCountryCode;
        }
      }
    } catch {
      // Fallback below
    }
    return 'RO';
  }

  function extractTidalTrackItems(json) {
    if (!json || typeof json !== 'object') return null;
    if (Array.isArray(json.items)) return json.items;
    if (json.tracks && Array.isArray(json.tracks.items)) return json.tracks.items;
    if (json.data && Array.isArray(json.data.items)) return json.data.items;
    return null;
  }

  function mapTidalTrack(item) {
    const id = String(item.id);
    const title = String(item.title || 'Untitled');
    const version = item.version ? String(item.version).trim() : '';
    const fullTitle = version && !title.toLowerCase().includes(version.toLowerCase())
      ? `${title} (${version})`
      : title;
    const artistsArr = Array.isArray(item.artists)
      ? item.artists.map((a) => a?.name).filter(Boolean)
      : [];
    const artist = artistsArr.length > 0
      ? artistsArr.join(', ')
      : item.artist?.name || 'Unknown artist';
    const album = item.album?.title || '';
    const coverUuid = item.album?.cover || item.cover || null;
    const quality = mapQualityBadge(item.audioQuality, item.mediaMetadata?.tags);

    const mapped = {
      id,
      title,
      version: version || null,
      fullTitle,
      artist,
      album,
      albumId: item.album?.id != null ? String(item.album.id) : null,
      trackNo: typeof item.trackNumber === 'number' ? item.trackNumber : null,
      discNo: typeof item.volumeNumber === 'number' ? item.volumeNumber : null,
      duration: Number(item.duration) || 0,
      explicit: Boolean(item.explicit),
      audioQuality: quality,
      coverUrl: tidalImageUrl(coverUuid, 320),
      coverUrlLarge: tidalImageUrl(coverUuid, 640),
      tidalUrl: item.url
        ? String(item.url)
        : `https://tidal.com/browse/track/${id}`,
      localPath: null,
      downloadStatus: null,
    };

    mapped.localPath = findLocalFileForTrack(mapped);
    const existingJob = jobs.get(id);
    if (mapped.localPath) {
      mapped.downloadStatus = 'ready';
    } else if (existingJob && (existingJob.status === 'downloading' || existingJob.status === 'streaming')) {
      mapped.downloadStatus = existingJob.status;
    }
    return mapped;
  }

  function searchLocalFilesFast(query, limit = 40) {
    const qNorm = normalizeText(query);
    const tokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];
    const results = [];

    for (const info of localFiles.values()) {
      if (tokens.length > 0 && !tokens.every((t) => info.normPath.includes(t))) {
        continue;
      }
      const parsed = parseMetaFromRelPath(info.relPath);
      const ext = path.extname(info.fileName).slice(1).toUpperCase();
      const audioQuality = ['FLAC', 'WAV', 'AIFF', 'ALAC'].includes(ext) ? 'LOSSLESS' : 'HIGH';
      const existingTidalId = Object.keys(byTidalId).find((k) => byTidalId[k] === info.relPath);
      const id = existingTidalId || `local:${crypto.createHash('sha1').update(info.relPath).digest('hex').slice(0, 12)}`;

      const numMatch = /^(\d{1,3})[\s._-]+/.exec(info.fileName || '');
      const parsedTrackNo = numMatch ? Number(numMatch[1]) : null;
      results.push({
        id,
        title: parsed.title,
        version: null,
        fullTitle: parsed.title,
        artist: parsed.artist,
        album: parsed.album,
        albumId: null,
        trackNo: Number.isFinite(parsedTrackNo) ? parsedTrackNo : null,
        discNo: null,
        duration: 0,
        explicit: false,
        audioQuality,
        coverUrl: `/api/library/cover?path=${encodeURIComponent(info.relPath)}`,
        coverUrlLarge: `/api/library/cover?path=${encodeURIComponent(info.relPath)}`,
        tidalUrl: existingTidalId ? `https://tidal.com/browse/track/${existingTidalId}` : '',
        localPath: info.relPath,
        downloadStatus: 'ready',
      });
      if (results.length >= limit) break;
    }

    return results;
  }

  async function searchTidalTracks(query, mode = 'all') {
    const q = String(query || '').trim();
    if (mode === 'local') {
      const status = await checkTidarrStatus(false);
      return {
        online: status.online,
        source: 'local',
        tracks: searchLocalFilesFast(q, 50),
      };
    }

    if (!q) {
      return {
        online: cachedStatus ? cachedStatus.value.online : false,
        source: 'tidal',
        tracks: [],
      };
    }

    const cacheKey = `${config.tidarrUrl}|${q.toLowerCase()}`;
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      // Refresh localPath & downloadStatus dynamically
      const refreshed = cached.payload.tracks.map((t) => {
        const localPath = findLocalFileForTrack(t);
        const existingJob = jobs.get(String(t.id));
        return {
          ...t,
          localPath,
          downloadStatus: localPath
            ? 'ready'
            : existingJob && (existingJob.status === 'downloading' || existingJob.status === 'streaming')
              ? existingJob.status
              : null,
        };
      });
      return { ...cached.payload, tracks: refreshed };
    }

    let cc = await resolveCountryCode();
    const buildRoutes = (countryCode) => [
      {
        name: 'proxy-search-tracks',
        build: (term) => `/proxy/tidal/v1/search/tracks?query=${encodeURIComponent(term)}&limit=25&countryCode=${countryCode}`,
      },
      {
        name: 'proxy-search',
        build: (term) => `/proxy/tidal/v1/search?query=${encodeURIComponent(term)}&types=TRACKS&limit=25&countryCode=${countryCode}`,
      },
      {
        name: 'api-proxy-search-tracks',
        build: (term) => `/api/proxy/tidal/v1/search/tracks?query=${encodeURIComponent(term)}&limit=25&countryCode=${countryCode}`,
      },
      {
        name: 'api-tidal-search-tracks',
        build: (term) => `/api/tidal/v1/search/tracks?query=${encodeURIComponent(term)}&limit=25&countryCode=${countryCode}`,
      },
    ];

    let routes = buildRoutes(cc);
    if (cachedSearchRoute) {
      routes = [
        cachedSearchRoute,
        ...routes.filter((r) => r.name !== cachedSearchRoute.name),
      ];
    }

    let networkFailed = false;
    let lastError = null;

    for (const route of routes) {
      try {
        const res = await fetchTidarrJson(route.build(q), 5000);
        if (res.ok && res.json) {
          const items = extractTidalTrackItems(res.json);
          if (items !== null) {
            cachedSearchRoute = route;
            const tracks = items.filter((it) => it && it.id !== undefined).map(mapTidalTrack);
            const payload = { online: true, source: 'tidal', tracks };
            searchCache.set(cacheKey, {
              expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
              payload,
            });
            return payload;
          }
        } else if (res.status === 401 || res.status === 403) {
          lastError = `Tidarr returned HTTP ${res.status} (check API key or Tidal login).`;
          break;
        } else if (res.status === 400 && cc === 'RO') {
          cc = 'US';
          const retryRes = await fetchTidarrJson(
            route.build(q).replace('countryCode=RO', 'countryCode=US'),
            5000
          );
          if (retryRes.ok && retryRes.json) {
            const items = extractTidalTrackItems(retryRes.json);
            if (items !== null) {
              cachedCountryCode = 'US';
              cachedSearchRoute = {
                name: route.name,
                build: (term) => route.build(term).replace('countryCode=RO', 'countryCode=US'),
              };
              const tracks = items.filter((it) => it && it.id !== undefined).map(mapTidalTrack);
              const payload = { online: true, source: 'tidal', tracks };
              searchCache.set(cacheKey, {
                expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
                payload,
              });
              return payload;
            }
          }
        } else {
          lastError = `Tidarr route ${route.name} returned HTTP ${res.status}.`;
        }
      } catch (err) {
        networkFailed = true;
        lastError = `Tidarr is not reachable at ${config.tidarrUrl}.`;
        break;
      }
    }

    const fallbackLocal = searchLocalFilesFast(q, 40);
    return {
      online: !networkFailed,
      source: 'local',
      error: lastError || 'No compatible Tidal search endpoint responded on Tidarr.',
      tracks: fallbackLocal,
    };
  }

  function refreshTracksLiveStatus(tracks) {
    return (tracks || []).map((t) => {
      const localPath = findLocalFileForTrack(t);
      const existingJob = jobs.get(String(t.id));
      return {
        ...t,
        localPath,
        downloadStatus: localPath
          ? 'ready'
          : existingJob && (existingJob.status === 'downloading' || existingJob.status === 'streaming')
            ? existingJob.status
            : null,
      };
    });
  }

  function setLruCache(map, key, val, maxEntries) {
    if (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  }

  function findLocalTracksByArtist(artistName, limit = 150) {
    const targetNorm = normalizeText(artistName);
    if (!targetNorm) return [];
    const results = [];
    for (const f of localFiles.values()) {
      const parsed = parseMetaFromRelPath(f.relPath);
      const artNorm = normalizeText(parsed.artist);
      if (!artNorm) continue;
      const matches =
        artNorm === targetNorm ||
        artNorm.split(/\s*(?:,|&|feat|ft|x)\s*/i).some((part) => normalizeText(part) === targetNorm) ||
        (targetNorm.length >= 3 && artNorm.includes(targetNorm));
      if (!matches) continue;
      const ext = path.extname(f.fileName).slice(1).toUpperCase();
      const audioQuality = ['FLAC', 'WAV', 'AIFF', 'ALAC'].includes(ext) ? 'LOSSLESS' : 'HIGH';
      const existingTidalId = Object.keys(byTidalId).find((k) => byTidalId[k] === f.relPath);
      const id =
        existingTidalId ||
        `local:${crypto.createHash('sha1').update(f.relPath).digest('hex').slice(0, 12)}`;
      const numMatch = /^(\d{1,3})[\s._-]+/.exec(f.fileName || '');
      const parsedTrackNo = numMatch ? Number(numMatch[1]) : null;
      results.push({
        id,
        title: parsed.title,
        version: null,
        fullTitle: parsed.title,
        artist: parsed.artist,
        album: parsed.album,
        albumId: null,
        trackNo: Number.isFinite(parsedTrackNo) ? parsedTrackNo : null,
        discNo: null,
        duration: 0,
        explicit: false,
        audioQuality,
        coverUrl: `/api/library/cover?path=${encodeURIComponent(f.relPath)}`,
        coverUrlLarge: `/api/library/cover?path=${encodeURIComponent(f.relPath)}`,
        tidalUrl: existingTidalId ? `https://tidal.com/browse/track/${existingTidalId}` : '',
        localPath: f.relPath,
        downloadStatus: 'ready',
      });
      if (results.length >= limit) break;
    }
    return results;
  }

  async function getArtistProfile({ name = '', artistId = '', trackTitle = '', tidalId = '' } = {}) {
    const cleanName = String(name || '').trim();
    const cleanArtistId = String(artistId || '').trim();
    const cleanTidalId = String(tidalId || '').trim();
    const targetNorm = normalizeText(cleanName);

    const localTracks = cleanName ? findLocalTracksByArtist(cleanName, 150) : [];
    const cacheKey = `${cleanArtistId}|${targetNorm}|${cleanTidalId}`;
    const cached = artistCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return {
        ...cached.payload,
        localTracks,
        topTracks: refreshTracksLiveStatus(cached.payload.topTracks),
      };
    }

    const cc = await resolveCountryCode();
    let resolvedId = cleanArtistId || null;
    let resolvedName = cleanName || 'Artist';
    let pictureUrl = null;
    let online = true;

    try {
      // Resolve via track's tidalId first when available (disambiguates homonyms!)
      if (!resolvedId && cleanTidalId && /^\d+$/.test(cleanTidalId)) {
        try {
          const trRes = await fetchTidarrJson(
            `/proxy/tidal/v1/tracks/${encodeURIComponent(cleanTidalId)}?countryCode=${cc}`,
            3000
          );
          if (trRes.ok && trRes.json) {
            const artistsArr = Array.isArray(trRes.json.artists) ? trRes.json.artists : [];
            const match =
              artistsArr.find((a) => normalizeText(a?.name) === targetNorm) ||
              (artistsArr.length > 0 && !targetNorm ? artistsArr[0] : null) ||
              (trRes.json.artist &&
              (!targetNorm || normalizeText(trRes.json.artist.name) === targetNorm)
                ? trRes.json.artist
                : null);
            if (match?.id) {
              resolvedId = String(match.id);
              if (match.name) resolvedName = String(match.name);
              if (match.picture) pictureUrl = tidalArtistImageUrl(match.picture, 750);
            }
          }
        } catch {
          // Fallback to search below
        }
      }

      // Resolve via Tidal artist search
      if (!resolvedId && cleanName) {
        try {
          const sRes = await fetchTidarrJson(
            `/proxy/tidal/v1/search/artists?query=${encodeURIComponent(cleanName)}&limit=6&countryCode=${cc}`,
            4000
          );
          if (sRes.ok && sRes.json) {
            const items = Array.isArray(sRes.json.items)
              ? sRes.json.items
              : Array.isArray(sRes.json.artists?.items)
                ? sRes.json.artists.items
                : [];
            if (items.length > 0) {
              const exactWithPic = items.find(
                (a) => normalizeText(a?.name) === targetNorm && a?.picture
              );
              const exact = items.find((a) => normalizeText(a?.name) === targetNorm);
              const withPic = items.find((a) => a?.picture);
              const picked = exactWithPic || exact || withPic || items[0];
              if (picked?.id) {
                resolvedId = String(picked.id);
                if (picked.name) resolvedName = String(picked.name);
                if (picked.picture) pictureUrl = tidalArtistImageUrl(picked.picture, 750);
              }
            }
          }
        } catch {
          online = false;
        }
      }

      if (!resolvedId) {
        return {
          id: null,
          name: resolvedName,
          pictureUrl: localTracks[0]?.coverUrlLarge || localTracks[0]?.coverUrl || null,
          bio: null,
          online,
          topTracks: [],
          localTracks,
          albums: [],
          similarArtists: [],
        };
      }

      const [detailRes, topRes, albRes, epRes, bioRes, simRes] = await Promise.all([
        fetchTidarrJson(`/proxy/tidal/v1/artists/${encodeURIComponent(resolvedId)}?countryCode=${cc}`, 4500).catch(() => null),
        fetchTidarrJson(`/proxy/tidal/v1/artists/${encodeURIComponent(resolvedId)}/toptracks?limit=15&countryCode=${cc}`, 4500).catch(() => null),
        fetchTidarrJson(`/proxy/tidal/v1/artists/${encodeURIComponent(resolvedId)}/albums?limit=25&countryCode=${cc}`, 4500).catch(() => null),
        fetchTidarrJson(`/proxy/tidal/v1/artists/${encodeURIComponent(resolvedId)}/albums?filter=EPSANDSINGLES&limit=20&countryCode=${cc}`, 4500).catch(() => null),
        fetchTidarrJson(`/proxy/tidal/v1/artists/${encodeURIComponent(resolvedId)}/bio?countryCode=${cc}`, 4500).catch(() => null),
        fetchTidarrJson(`/proxy/tidal/v1/artists/${encodeURIComponent(resolvedId)}/similar?limit=10&countryCode=${cc}`, 4500).catch(() => null),
      ]);

      if (detailRes?.ok && detailRes.json) {
        if (detailRes.json.name) resolvedName = String(detailRes.json.name);
        if (detailRes.json.picture) pictureUrl = tidalArtistImageUrl(detailRes.json.picture, 750);
      }

      const topTracksRaw =
        topRes?.ok && Array.isArray(topRes.json?.items) ? topRes.json.items : [];
      const topTracks = topTracksRaw.filter((it) => it && it.id !== undefined).map(mapTidalTrack);

      const rawAlbums = [
        ...(albRes?.ok && Array.isArray(albRes.json?.items) ? albRes.json.items : []),
        ...(epRes?.ok && Array.isArray(epRes.json?.items) ? epRes.json.items : []),
      ];

      const albumMap = new Map();
      for (const al of rawAlbums) {
        if (!al?.id || !al?.title) continue;
        const tNorm = normalizeText(al.title);
        if (!tNorm) continue;
        const rawType = String(al.type || 'ALBUM').toUpperCase();
        const type = rawType === 'SINGLE' ? 'SINGLE' : rawType === 'EP' ? 'EP' : 'ALBUM';
        const q = mapQualityBadge(al.audioQuality, al.mediaMetadata?.tags);
        const year =
          typeof al.releaseDate === 'string' && al.releaseDate.length >= 4
            ? al.releaseDate.slice(0, 4)
            : null;
        const candidate = {
          id: String(al.id),
          title: String(al.title),
          year,
          type,
          coverUrl: tidalImageUrl(al.cover, 320),
          coverUrlLarge: tidalImageUrl(al.cover, 640),
          audioQuality: q,
          numberOfTracks: Number(al.numberOfTracks) || 0,
        };
        const existing = albumMap.get(tNorm);
        if (!existing || qualityRank(candidate.audioQuality) > qualityRank(existing.audioQuality)) {
          albumMap.set(tNorm, candidate);
        }
      }

      const albums = Array.from(albumMap.values()).sort((a, b) => {
        const ya = Number(a.year) || 0;
        const yb = Number(b.year) || 0;
        if (yb !== ya) return yb - ya;
        return a.title.localeCompare(b.title);
      });

      const bio = bioRes?.ok && bioRes.json?.text ? cleanTidalBio(bioRes.json.text) : null;

      const simItems =
        simRes?.ok && Array.isArray(simRes.json?.items) ? simRes.json.items : [];
      const similarArtists = simItems
        .filter((s) => s?.id && s?.name)
        .map((s) => ({
          id: String(s.id),
          name: String(s.name),
          pictureUrl: tidalArtistImageUrl(s.picture, 320),
          source: 'tidal',
        }));

      const payload = {
        id: resolvedId,
        name: resolvedName,
        pictureUrl: pictureUrl || topTracks[0]?.coverUrlLarge || localTracks[0]?.coverUrl || null,
        bio,
        online: true,
        topTracks,
        localTracks,
        albums,
        similarArtists,
      };

      setLruCache(
        artistCache,
        cacheKey,
        { expiresAt: Date.now() + ARTIST_CACHE_TTL_MS, payload },
        ARTIST_CACHE_MAX
      );

      // Keep trackTitle referenced cleanly (reserved for future disambiguation)
      void trackTitle;
      return payload;
    } catch {
      return {
        id: resolvedId,
        name: resolvedName,
        pictureUrl: localTracks[0]?.coverUrl || null,
        bio: null,
        online: false,
        topTracks: [],
        localTracks,
        albums: [],
        similarArtists: [],
      };
    }
  }

  async function getAlbumTracks(albumId) {
    const cleanId = String(albumId || '').trim();
    if (!cleanId) return { albumId: '', tracks: [] };
    const cached = albumTracksCache.get(cleanId);
    if (cached && Date.now() < cached.expiresAt) {
      return { albumId: cleanId, tracks: refreshTracksLiveStatus(cached.tracks) };
    }

    const cc = await resolveCountryCode();
    const res = await fetchTidarrJson(
      `/proxy/tidal/v1/albums/${encodeURIComponent(cleanId)}/tracks?limit=60&countryCode=${cc}`,
      5000
    );
    if (!res.ok || !res.json) {
      return { albumId: cleanId, tracks: [] };
    }
    const items = Array.isArray(res.json.items) ? res.json.items : [];
    const tracks = items
      .filter((it) => it && it.id !== undefined)
      .map(mapTidalTrack)
      .map((t, idx) => ({ t, idx }))
      .sort((a, b) => {
        const dA = typeof a.t.discNo === 'number' ? a.t.discNo : 1;
        const dB = typeof b.t.discNo === 'number' ? b.t.discNo : 1;
        if (dA !== dB) return dA - dB;
        const tA = typeof a.t.trackNo === 'number' ? a.t.trackNo : 9999;
        const tB = typeof b.t.trackNo === 'number' ? b.t.trackNo : 9999;
        if (tA !== tB) return tA - tB;
        return a.idx - b.idx;
      })
      .map((x) => x.t);
    setLruCache(
      albumTracksCache,
      cleanId,
      { expiresAt: Date.now() + ARTIST_CACHE_TTL_MS, tracks },
      ALBUM_TRACKS_CACHE_MAX
    );
    return { albumId: cleanId, tracks };
  }

  function readQueueJsonEntry(tidalId) {
    if (!config.tidarrDataDir) return null;
    const queuePath = path.join(config.tidarrDataDir, 'queue.json');
    try {
      if (!fs.existsSync(queuePath)) return null;
      const list = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
      if (!Array.isArray(list)) return null;
      // Search from end to catch the latest entry for this tidalId
      for (let i = list.length - 1; i >= 0; i--) {
        if (String(list[i]?.id) === String(tidalId)) {
          return list[i];
        }
      }
    } catch {
      // queue.json may be mid-write
    }
    return null;
  }

  async function waitForStableFile(absPath) {
    try {
      const s1 = await fsp.stat(absPath);
      if (!s1.isFile() || s1.size <= MIN_STABLE_BYTES) return false;
      await new Promise((r) => setTimeout(r, 200));
      const s2 = await fsp.stat(absPath);
      return s2.isFile() && s2.size === s1.size && s2.size > MIN_STABLE_BYTES;
    } catch {
      return false;
    }
  }

  function startJobWatcher(job, track) {
    if (jobWatchers.has(job.tidalId)) {
      jobWatchers.get(job.tidalId).stop();
    }

    let stopped = false;
    let checking = false;
    let lastQueueFinishedSeen = false;
    let intervalId = null;

    const cleanup = () => {
      stopped = true;
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
      jobWatchers.delete(job.tidalId);
    };

    const failJob = (msg) => {
      if (stopped) return;
      cleanup();
      job.status = 'error';
      job.error = msg;
      job.finishedAt = Date.now();
      broadcastEvent('job-error', serializeJob(job));
    };

    const finalizeJob = async (relPath) => {
      if (stopped) return;
      const absPath = safeResolveMusicPath(relPath);
      if (!absPath) return;
      const stable = await waitForStableFile(absPath);
      if (!stable || stopped) return;

      cleanup();
      byTidalId[job.tidalId] = relPath;
      scheduleSaveIndex();

      let trackMeta = null;
      try {
        trackMeta = await probeLocalAudioFile(relPath);
      } catch {
        trackMeta = null;
      }

      job.status = 'ready';
      job.localPath = relPath;
      job.finishedAt = Date.now();
      job.error = null;

      broadcastEvent('job-ready', {
        ...serializeJob(job),
        audioUrl: `/api/library/audio?path=${encodeURIComponent(relPath)}`,
        trackMeta,
      });
    };

    const checkNow = async () => {
      if (stopped || checking) return;
      checking = true;
      try {
        if (Date.now() - job.startedAt > JOB_MAX_WAIT_MS) {
          failJob(`Timed out waiting for Tidarr to finish downloading "${job.title}".`);
          return;
        }

        // 1. Check queue.json status
        const qEntry = readQueueJsonEntry(job.tidalId);
        if (qEntry && (qEntry.status === 'error' || qEntry.error === true)) {
          failJob(`Tidarr failed to download "${job.title}".`);
          return;
        }
        const justFinished = Boolean(qEntry && qEntry.status === 'finished');
        if (justFinished && !lastQueueFinishedSeen) {
          lastQueueFinishedSeen = true;
          await scanLocalFiles();
        }

        // 2. Look for matched file in localFiles
        let candidate = findLocalFileForTrack(track);
        if (!candidate) {
          // Check newly written files since job started
          const recent = [];
          for (const info of localFiles.values()) {
            if (info.mtimeMs >= job.startedAt - 3000 && info.size > MIN_STABLE_BYTES) {
              recent.push(info);
            }
          }
          if (recent.length > 0) {
            const titleNorm = normalizeText(track.title || '');
            const fullNorm = normalizeText(track.fullTitle || '');
            const nameMatch = recent.find((f) => {
              const nm = f.normName.replace(/^\d+\s+/, '').trim();
              return (fullNorm && nm.includes(fullNorm)) || (titleNorm && nm.includes(titleNorm));
            });
            if (nameMatch) {
              candidate = nameMatch.relPath;
            } else if (justFinished && recent.length === 1) {
              candidate = recent[0].relPath;
            }
          }
        }

        if (candidate) {
          await finalizeJob(candidate);
        }
      } finally {
        checking = false;
      }
    };

    intervalId = setInterval(() => {
      void checkNow();
    }, 350);

    jobWatchers.set(job.tidalId, {
      stop: cleanup,
      checkNow: () => void checkNow(),
    });
  }

  async function getOrSignStreamUrl(tidalId, forceRefresh = false) {
    const id = String(tidalId);
    if (!forceRefresh) {
      const cached = signedStreamCache.get(id);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.url;
      }
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const signRes = await fetchTidarrJson(`/api/stream/sign/${encodeURIComponent(id)}`, 8000);
        if (!signRes.ok) {
          const err = new Error(`Tidarr /api/stream/sign returned HTTP ${signRes.status}.`);
          err.statusCode = 502;
          if (attempt === 0 && signRes.status >= 500) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          throw err;
        }
        const signedUrl = signRes.json?.url ? String(signRes.json.url) : '';
        if (!signedUrl.startsWith('/api/stream/play/')) {
          const err = new Error('Tidarr did not return a valid signed stream URL.');
          err.statusCode = 502;
          throw err;
        }
        signedStreamCache.set(id, {
          url: signedUrl,
          expiresAt: Date.now() + SIGNED_STREAM_CACHE_TTL_MS,
        });
        return signedUrl;
      } catch (err) {
        lastErr = err;
        signedStreamCache.delete(id);
        if (attempt === 0 && err?.statusCode !== 502) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        if (attempt === 0 && /HTTP 5\d\d/.test(String(err?.message || ''))) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        break;
      }
    }
    signedStreamCache.delete(id);
    throw lastErr || new Error('Failed to sign stream URL.');
  }

  async function startDownloadJob({ track, mode = 'queue', quality, forceDownload = false }) {
    if (!track || track.id === undefined || track.id === null) {
      const err = new Error('Missing track payload.');
      err.statusCode = 400;
      throw err;
    }

    const tidalId = String(track.id);
    const chosenQuality = ['max', 'high', 'normal'].includes(quality)
      ? quality
      : config.quality;

    // 0 ms local fast-path
    const existingLocal = findLocalFileForTrack(track);
    if (existingLocal) {
      let trackMeta = null;
      try {
        trackMeta = await probeLocalAudioFile(existingLocal);
      } catch {
        trackMeta = null;
      }
      if (!tidalId.startsWith('local:')) {
        byTidalId[tidalId] = existingLocal;
        scheduleSaveIndex();
      }
      return {
        status: 'ready',
        alreadyExisted: true,
        tidalId,
        localPath: existingLocal,
        audioUrl: `/api/library/audio?path=${encodeURIComponent(existingLocal)}`,
        trackMeta,
      };
    }

    if (tidalId.startsWith('local:')) {
      const err = new Error('Local file could not be found on disk.');
      err.statusCode = 404;
      throw err;
    }

    const shouldDownload = forceDownload === true || config.autoDownload === true;
    const playProxyUrl = `/api/tidal/play/${encodeURIComponent(tidalId)}`;

    // Stream-only fast path when auto-download is disabled and user didn't force download
    if (!shouldDownload) {
      if (mode === 'play') {
        try {
          await getOrSignStreamUrl(tidalId);
        } catch (err) {
          const e = new Error(
            err?.message || `Tidarr is not reachable at ${config.tidarrUrl}.`
          );
          e.statusCode = 502;
          throw e;
        }
      }
      return {
        status: 'stream-only',
        alreadyExisted: false,
        tidalId,
        mode,
        streamUrl: playProxyUrl,
      };
    }

    // Reuse active job if already downloading/streaming
    const existingJob = jobs.get(tidalId);
    if (existingJob && (existingJob.status === 'downloading' || existingJob.status === 'streaming')) {
      if (mode === 'play' && existingJob.mode !== 'play') {
        existingJob.mode = 'play';
        // Attempt instant stream sign if upgraded to play and not already streaming
        if (config.instantStream && !existingJob.streamUrl) {
          try {
            await getOrSignStreamUrl(tidalId);
            existingJob.streamUrl = playProxyUrl;
            existingJob.status = 'streaming';
            broadcastEvent('job-update', serializeJob(existingJob));
          } catch {
            // Continue waiting for local file
          }
        }
      }
      return {
        ...serializeJob(existingJob),
        alreadyExisted: false,
      };
    }

    const job = {
      jobId: crypto.randomUUID(),
      tidalId,
      title: String(track.fullTitle || track.title || 'Untitled'),
      artist: String(track.artist || 'Unknown artist'),
      mode,
      status: 'downloading',
      streamUrl: null,
      localPath: null,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
    };
    jobs.set(tidalId, job);

    const savePromise = fetch(`${config.tidarrUrl}/api/save`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        item: {
          id: tidalId,
          url: `https://tidal.com/browse/track/${tidalId}`,
          type: 'track',
          title: job.title,
          artist: job.artist,
          quality: chosenQuality,
          status: 'queue_download',
        },
        quality: chosenQuality,
      }),
      signal: AbortSignal.timeout(5000),
    });

    const wantInstantStream = mode === 'play' && config.instantStream;
    const signPromise = wantInstantStream
      ? getOrSignStreamUrl(tidalId)
      : Promise.resolve(null);

    const [saveResult, signResult] = await Promise.allSettled([savePromise, signPromise]);

    let saveOk = false;
    let saveError = null;
    if (saveResult.status === 'fulfilled') {
      if (saveResult.value.ok) {
        saveOk = true;
      } else {
        saveError = `Tidarr /api/save returned HTTP ${saveResult.value.status}.`;
      }
    } else {
      saveError = `Tidarr is not reachable at ${config.tidarrUrl}.`;
    }

    if (signResult.status === 'fulfilled' && signResult.value) {
      job.streamUrl = playProxyUrl;
      job.status = 'streaming';
    }

    if (!saveOk && !job.streamUrl) {
      job.status = 'error';
      job.error = saveError || 'Could not start Tidarr download.';
      job.finishedAt = Date.now();
      broadcastEvent('job-error', serializeJob(job));
      const err = new Error(job.error);
      err.statusCode = 502;
      throw err;
    }

    broadcastEvent('job-update', serializeJob(job));
    startJobWatcher(job, track);

    return {
      ...serializeJob(job),
      alreadyExisted: false,
      saveError: saveOk ? null : saveError,
    };
  }

  async function handleLocalAudioStream(req, res, url, explicitRelPath = null) {
    const relPath = explicitRelPath !== null ? explicitRelPath : (url.searchParams.get('path') || '');
    const absPath = safeResolveMusicPath(relPath);
    if (!absPath) {
      sendJson(res, 403, { error: 'Forbidden path' });
      return;
    }

    let st;
    try {
      st = await fsp.stat(absPath);
    } catch {
      sendJson(res, 404, { error: 'Audio file not found' });
      return;
    }
    if (!st.isFile()) {
      sendJson(res, 404, { error: 'Audio file not found' });
      return;
    }

    const ext = path.extname(absPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const total = st.size;
    const rangeHeader = req.headers.range;

    if (rangeHeader && typeof rangeHeader === 'string') {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!m) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      let start = m[1] === '' ? 0 : Number(m[1]);
      let end = m[2] === '' ? total - 1 : Number(m[2]);
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, total - Number(m[2]));
        end = total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      end = Math.min(end, total - 1);
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': chunkSize,
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(absPath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      res.on('close', () => {
        if (!res.writableEnded) stream.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(absPath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    stream.pipe(res);
  }

  async function proxyUpstreamStream(req, res, targetPath) {
    const upstreamUrl = `${config.tidarrUrl}${targetPath}`;
    const headers = getAuthHeaders();
    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    const controller = new AbortController();
    const onResponseClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.on('close', onResponseClose);

    try {
      const upstream = await fetch(upstreamUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        signal: controller.signal,
      });

      const respHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      };
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
        const val = upstream.headers.get(h);
        if (val) respHeaders[h] = val;
      }
      res.writeHead(upstream.status, respHeaders);
      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return upstream.status;
      }
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          controller.abort();
          nodeStream.destroy();
        }
      });
      nodeStream.pipe(res);
      return upstream.status;
    } catch {
      if (res.writableEnded || res.destroyed) return 0;
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'Stream proxy failed.' });
      } else {
        res.end();
      }
      return 502;
    }
  }

  async function handleTidalStreamProxy(req, res, url) {
    const target = url.searchParams.get('target') || '';
    if (!target.startsWith('/api/stream/play/')) {
      sendJson(res, 400, { error: 'Invalid stream target' });
      return;
    }
    await proxyUpstreamStream(req, res, target);
  }

  async function handleTidalPlayById(req, res, url, tidalId) {
    const mapped = byTidalId[tidalId];
    if (mapped) {
      const abs = safeResolveMusicPath(mapped);
      if (abs && fs.existsSync(abs)) {
        await handleLocalAudioStream(req, res, url, mapped);
        return;
      }
    }

    const forceRefresh = url.searchParams.get('refresh') === '1';
    if (forceRefresh) {
      signedStreamCache.delete(tidalId);
    }

    let signedUrl;
    try {
      signedUrl = await getOrSignStreamUrl(tidalId, forceRefresh);
    } catch (err) {
      sendJson(res, err?.statusCode || 502, {
        error: err?.message || `Tidarr is not reachable at ${config.tidarrUrl}.`,
      });
      return;
    }

    const headers = getAuthHeaders();
    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    const RETRYABLE_STATUSES = new Set([401, 403, 404, 410, 500, 502, 503, 504]);
    let clientClosed = false;
    let activeController = null;
    let activeNodeStream = null;

    const onResponseClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        activeController?.abort();
        activeNodeStream?.destroy();
      }
    };
    res.on('close', onResponseClose);

    const fetchUpstreamWithConnectTimeout = async (targetUrl) => {
      const attemptController = new AbortController();
      activeController = attemptController;
      const connectTimer = setTimeout(() => {
        attemptController.abort(new Error('Upstream connect timeout'));
      }, 15_000);
      try {
        return await fetch(targetUrl, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          signal: attemptController.signal,
        });
      } finally {
        clearTimeout(connectTimer);
      }
    };

    try {
      let upstream = null;
      let firstErr = null;
      try {
        upstream = await fetchUpstreamWithConnectTimeout(`${config.tidarrUrl}${signedUrl}`);
      } catch (err) {
        if (clientClosed) return;
        firstErr = err;
      }

      // Retry once with a fresh signature if the cached URL expired, hit a 5xx/404, or an idle socket reset
      if (!clientClosed && (!upstream || RETRYABLE_STATUSES.has(upstream.status))) {
        upstream?.body?.cancel?.().catch(() => {});
        signedStreamCache.delete(tidalId);
        try {
          const freshUrl = await getOrSignStreamUrl(tidalId, true);
          if (clientClosed) return;
          upstream = await fetchUpstreamWithConnectTimeout(`${config.tidarrUrl}${freshUrl}`);
        } catch (retryErr) {
          if (clientClosed) return;
          throw retryErr || firstErr;
        }
      }

      if (!upstream) {
        throw firstErr || new Error('Upstream stream request failed.');
      }

      const respHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      };
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
        const val = upstream.headers.get(h);
        if (val) respHeaders[h] = val;
      }
      res.writeHead(upstream.status, respHeaders);
      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }
      const nodeStream = Readable.fromWeb(upstream.body);
      activeNodeStream = nodeStream;
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (res.writableEnded || res.destroyed || clientClosed) return;
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'Stream proxy failed.' });
      } else {
        res.end();
      }
    } finally {
      if (res.writableEnded || res.destroyed) {
        res.off('close', onResponseClose);
      }
    }
  }

  function handleSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const snapshot = Array.from(jobs.values()).map(serializeJob);
    res.write(`event: jobs\ndata: ${JSON.stringify(snapshot)}\n\n`);
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
  }

  async function handleRequest(req, res) {
    const rawUrl = req.url || '/';
    let url;
    try {
      url = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'Malformed URL' });
      return true;
    }

    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) {
      return false;
    }

    if (
      req.method === 'OPTIONS' &&
      (pathname === '/api/library/audio' ||
        pathname === '/api/tidal/stream' ||
        pathname.startsWith('/api/tidal/play/'))
    ) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      res.end();
      return true;
    }

    try {
      if (pathname === '/api/tidal/status' && req.method === 'GET') {
        const force = url.searchParams.get('force') === '1';
        sendJson(res, 200, await checkTidarrStatus(force));
        return true;
      }

      if (pathname === '/api/tidal/config' && req.method === 'GET') {
        sendJson(res, 200, getPublicConfig());
        return true;
      }

      if (pathname === '/api/tidal/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const musicDirChanged =
          typeof body.musicDir === 'string' && body.musicDir.trim() !== config.musicDir;
        const urlChanged =
          typeof body.tidarrUrl === 'string' && normalizeTidarrUrl(body.tidarrUrl) !== config.tidarrUrl;

        if (typeof body.tidarrUrl === 'string') {
          config.tidarrUrl = normalizeTidarrUrl(body.tidarrUrl);
        }
        if (typeof body.tidarrDataDir === 'string') {
          config.tidarrDataDir = body.tidarrDataDir.trim();
        }
        if (typeof body.musicDir === 'string') {
          config.musicDir = body.musicDir.trim();
        }
        if (typeof body.apiKey === 'string') {
          config.apiKey = body.apiKey.trim();
        }
        if (['max', 'high', 'normal'].includes(body.quality)) {
          config.quality = body.quality;
        }
        if (typeof body.instantStream === 'boolean') {
          config.instantStream = body.instantStream;
        }
        if (typeof body.autoDownload === 'boolean') {
          config.autoDownload = body.autoDownload;
        }

        await saveConfig();
        searchCache.clear();
        cachedStatus = null;
        if (urlChanged) {
          cachedSearchRoute = null;
          cachedCountryCode = null;
          signedStreamCache.clear();
        }
        if (musicDirChanged) {
          await scanLocalFiles();
          startMusicWatcher();
        }
        sendJson(res, 200, await checkTidarrStatus(true));
        return true;
      }

      if (pathname === '/api/tidal/search' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const mode = url.searchParams.get('mode') === 'local' ? 'local' : 'all';
        sendJson(res, 200, await searchTidalTracks(q, mode));
        return true;
      }

      if (pathname === '/api/tidal/artist' && req.method === 'GET') {
        const name = url.searchParams.get('name') || '';
        const artistId = url.searchParams.get('artistId') || '';
        const trackTitle = url.searchParams.get('trackTitle') || '';
        const tidalId = url.searchParams.get('tidalId') || '';
        sendJson(
          res,
          200,
          await getArtistProfile({ name, artistId, trackTitle, tidalId })
        );
        return true;
      }

      const albumTracksMatch = /^\/api\/tidal\/album\/([^/]+)\/tracks$/.exec(pathname);
      if (albumTracksMatch && req.method === 'GET') {
        const albumId = decodeURIComponent(albumTracksMatch[1]);
        sendJson(res, 200, await getAlbumTracks(albumId));
        return true;
      }

      if (pathname === '/api/tidal/download' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await startDownloadJob({
          track: body.track,
          mode: ['play', 'queue', 'play-next', 'download-only'].includes(body.mode)
            ? body.mode
            : 'queue',
          quality: body.quality,
          forceDownload: body.forceDownload === true,
        });
        sendJson(res, 200, result);
        return true;
      }

      const playMatch = /^\/api\/tidal\/play\/([^/]+)$/.exec(pathname);
      if (playMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const tidalId = decodeURIComponent(playMatch[1]);
        await handleTidalPlayById(req, res, url, tidalId);
        return true;
      }

      if (pathname === '/api/tidal/stream' && (req.method === 'GET' || req.method === 'HEAD')) {
        await handleTidalStreamProxy(req, res, url);
        return true;
      }

      if (pathname === '/api/tidal/events' && req.method === 'GET') {
        handleSse(req, res);
        return true;
      }

      if (pathname === '/api/library/audio' && (req.method === 'GET' || req.method === 'HEAD')) {
        await handleLocalAudioStream(req, res, url);
        return true;
      }

      if (pathname === '/api/library/cover' && req.method === 'GET') {
        const relPath = url.searchParams.get('path') || '';
        try {
          const cover = await extractCoverBuffer(relPath);
          if (!cover) {
            res.writeHead(404);
            res.end();
            return true;
          }
          res.writeHead(200, {
            'Content-Type': cover.format,
            'Content-Length': cover.data.length,
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(cover.data);
        } catch (err) {
          sendJson(res, err?.statusCode || 404, { error: 'Cover not found' });
        }
        return true;
      }

      if (pathname === '/api/library/probe' && req.method === 'GET') {
        const relPath = url.searchParams.get('path') || '';
        try {
          sendJson(res, 200, await probeLocalAudioFile(relPath));
        } catch (err) {
          sendJson(res, err?.statusCode || 404, { error: err?.message || 'Probe failed' });
        }
        return true;
      }

      if (pathname === '/api/library/scan' && req.method === 'GET') {
        await scanLocalFiles();
        const files = Array.from(localFiles.values())
          .map((f) => ({
            relPath: f.relPath,
            fileName: f.fileName,
            fileSize: f.size,
            mtimeMs: f.mtimeMs,
          }))
          .sort((a, b) => a.relPath.localeCompare(b.relPath));
        sendJson(res, 200, { musicDir: config.musicDir, files });
        return true;
      }

      if (pathname === '/api/library/probe-batch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const paths = Array.isArray(body.paths) ? body.paths.slice(0, MAX_PROBE_BATCH) : [];
        const results = [];
        for (const relPath of paths) {
          try {
            results.push(await probeLocalAudioFile(relPath));
          } catch {
            // Skip unreadable or forbidden entries
          }
        }
        sendJson(res, 200, { tracks: results });
        return true;
      }

      sendJson(res, 404, { error: 'API route not found' });
      return true;
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err?.statusCode || 500, { error: err?.message || 'Internal bridge error' });
      } else {
        res.end();
      }
      return true;
    }
  }

  function dispose() {
    stopMusicWatcher();
    if (sseKeepaliveTimer) {
      clearInterval(sseKeepaliveTimer);
      sseKeepaliveTimer = null;
    }
    if (saveIndexTimer) {
      clearTimeout(saveIndexTimer);
      saveIndexTimer = null;
    }
    for (const w of jobWatchers.values()) {
      w.stop();
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  }

  // Boot bridge
  loadConfigSync();
  loadIndexSync();
  void scanLocalFiles();
  startMusicWatcher();

  sseKeepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20_000);
  sseKeepaliveTimer.unref?.();

  function getMappedLocalPath(tidalId) {
    const id = tidalId !== undefined && tidalId !== null ? String(tidalId) : '';
    if (!id) return null;
    const mapped = byTidalId[id];
    if (!mapped) return null;
    const abs = safeResolveMusicPath(mapped);
    if (abs && fs.existsSync(abs)) {
      return mapped;
    }
    return null;
  }

  async function getStreamProxyTarget(tidalId, forceRefresh = false) {
    const signedUrl = await getOrSignStreamUrl(tidalId, forceRefresh);
    return {
      upstreamUrl: `${config.tidarrUrl}${signedUrl}`,
      headers: getAuthHeaders(),
    };
  }

  function getLocalCatalogSnapshot() {
    return Array.from(localFiles.values()).map((f) => ({
      relPath: f.relPath,
      absPath: f.absPath,
      fileName: f.fileName,
      mtimeMs: f.mtimeMs,
      ...parseMetaFromRelPath(f.relPath),
    }));
  }

  function getCountryCode() {
    return cachedCountryCode || 'RO';
  }

  return {
    handleRequest,
    dispose,
    ready: () => scanLocalFiles(),
    resolveLocalFilePath: safeResolveMusicPath,
    getMappedLocalPath,
    extractCoverBuffer,
    getStreamProxyTarget,
    searchTidalTracks,
    findLocalFileForTrack,
    getLocalCatalogSnapshot,
    getCountryCode,
    probeLocalAudioFile,
  };
}
