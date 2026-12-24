import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const AV_TRANSPORT_TYPE = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL_TYPE = 'urn:schemas-upnp-org:service:RenderingControl:1';
const CONNECTION_MANAGER_TYPE = 'urn:schemas-upnp-org:service:ConnectionManager:1';
const STAGE_DIR = path.join(os.tmpdir(), 'onda-upnp-stage');
const MAX_MEDIA_TOKENS = 8;
const MAX_STAGED_FILES = 8;
const MAX_STAGE_BYTES = 400 * 1024 * 1024;
const POLL_INTERVAL_MS = 1000;
const VIRTUAL_IFACE_RE = /(vethernet|wsl|docker|hyper-v|loopback|vmware|virtualbox|vbox)/i;

const EXT_TO_MIME = {
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.alac': 'audio/mp4',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

const FORMAT_TO_EXT = {
  FLAC: '.flac',
  WAV: '.wav',
  AIFF: '.aiff',
  ALAC: '.m4a',
  M4A: '.m4a',
  MP3: '.mp3',
  OGG: '.ogg',
  OPUS: '.opus',
  AAC: '.aac',
  WEBM: '.webm',
};

const DLNA_FLAGS_AUDIO =
  'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
const DLNA_FLAGS_LIVE_LPCM =
  'DLNA.ORG_PN=LPCM;DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
const DLNA_FLAGS_LIVE_WAV =
  'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
const LIVE_WAV_DATA_BYTES = 0x7fffff00;
const LIVE_WAV_TOTAL_BYTES = 44 + LIVE_WAV_DATA_BYTES;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const LIVE_RING_MAX_BYTES = 16 * 1024;
const LIVE_BACKPRESSURE_BYTES = 192 * 1024;

function buildLiveWavHeader(sampleRate, dataBytes = LIVE_WAV_DATA_BYTES) {
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0, 'ascii');
  hdr.writeUInt32LE(36 + dataBytes, 4);
  hdr.write('WAVE', 8, 'ascii');
  hdr.write('fmt ', 12, 'ascii');
  hdr.writeUInt32LE(16, 16); // PCM chunk size
  hdr.writeUInt16LE(1, 20); // PCM format
  hdr.writeUInt16LE(2, 22); // stereo channels
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 4, 28); // byte rate
  hdr.writeUInt16LE(4, 32); // block align
  hdr.writeUInt16LE(16, 34); // bits per sample
  hdr.write('data', 36, 'ascii');
  hdr.writeUInt32LE(dataBytes, 40);
  return hdr;
}

function swap16Copy(buf) {
  const len = buf.length & ~1;
  const copy = Buffer.from(buf.subarray(0, len));
  copy.swap16();
  return copy;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  return String(str ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(xml, tagName) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tagName}>`, 'i');
  const m = re.exec(xml);
  return m ? unescapeXml(m[1].trim()) : '';
}

function formatDlnaDuration(seconds) {
  const total = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const ms = Math.round((total - Math.floor(total)) * 1000);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function formatSeekTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function parseDlnaTime(str) {
  if (!str || typeof str !== 'string') return 0;
  const clean = str.trim().toUpperCase();
  if (clean === 'NOT_IMPLEMENTED' || clean === 'UNKNOWN' || !clean) return 0;
  const m = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/.exec(clean);
  if (!m) return 0;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3]);
  const frac = m[4] ? Number(`0.${m[4]}`) : 0;
  return h * 3600 + min * 60 + s + frac;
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

function getLanInterfaces() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      out.push({ name, address: info.address, netmask: info.netmask || '255.255.255.0' });
    }
  }
  return out;
}

function ipToInt(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function pickLanIpForTarget(targetHost) {
  const ifaces = getLanInterfaces();
  if (ifaces.length === 0) return '127.0.0.1';
  if (targetHost === '127.0.0.1' || targetHost === 'localhost') {
    return '127.0.0.1';
  }
  const targetInt = ipToInt(targetHost);
  if (targetInt !== null) {
    for (const iface of ifaces) {
      const ipInt = ipToInt(iface.address);
      const maskInt = ipToInt(iface.netmask);
      if (ipInt !== null && maskInt !== null && (ipInt & maskInt) === (targetInt & maskInt)) {
        return iface.address;
      }
    }
    const targetPrefix = targetHost.split('.').slice(0, 3).join('.');
    const prefixMatch = ifaces.find((i) => i.address.startsWith(`${targetPrefix}.`));
    if (prefixMatch) return prefixMatch.address;
  }
  return ifaces[0].address;
}

function resolveServiceUrl(baseUrl, urlBase, relUrl) {
  if (!relUrl) return '';
  if (/^https?:\/\//i.test(relUrl)) return relUrl;
  const base = urlBase && /^https?:\/\//i.test(urlBase) ? urlBase : baseUrl;
  try {
    return new URL(relUrl, base).href;
  } catch {
    return '';
  }
}

export function parseDeviceDescriptionXml(xml, locationUrl) {
  if (!xml || typeof xml !== 'string') return null;
  const urlBase = extractXmlTag(xml, 'URLBase');
  const friendlyName = extractXmlTag(xml, 'friendlyName');
  const manufacturer = extractXmlTag(xml, 'manufacturer');
  const modelName = extractXmlTag(xml, 'modelName');
  const udn = extractXmlTag(xml, 'UDN') || locationUrl;

  let avTransportControlUrl = '';
  let avTransportServiceType = AV_TRANSPORT_TYPE;
  let renderingControlUrl = '';
  let renderingControlServiceType = RENDERING_CONTROL_TYPE;
  let connectionManagerUrl = '';
  let connectionManagerServiceType = CONNECTION_MANAGER_TYPE;

  const serviceRe = /<(?:[\w-]+:)?service(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?service>/gi;
  let match;
  while ((match = serviceRe.exec(xml)) !== null) {
    const block = match[1];
    const sType = extractXmlTag(block, 'serviceType');
    const cUrl = extractXmlTag(block, 'controlURL');
    if (!sType || !cUrl) continue;
    const resolved = resolveServiceUrl(locationUrl, urlBase, cUrl);
    if (!resolved) continue;

    if (/service:AVTransport:/i.test(sType)) {
      avTransportControlUrl = resolved;
      avTransportServiceType = sType;
    } else if (/service:RenderingControl:/i.test(sType)) {
      renderingControlControlOrSet();
    } else if (/service:ConnectionManager:/i.test(sType)) {
      connectionManagerUrl = resolved;
      connectionManagerServiceType = sType;
    }

    function renderingControlControlOrSet() {
      renderingControlUrl = resolved;
      renderingControlServiceType = sType;
    }
  }

  if (!avTransportControlUrl) return null;

  let host = '';
  try {
    host = new URL(locationUrl).hostname;
  } catch {
    host = '';
  }

  return {
    udn,
    friendlyName: friendlyName || modelName || host || 'DLNA Receiver',
    manufacturer: manufacturer || '',
    modelName: modelName || '',
    host,
    location: locationUrl,
    avTransportControlUrl,
    avTransportServiceType,
    renderingControlUrl: renderingControlUrl || '',
    renderingControlServiceType,
    connectionManagerUrl: connectionManagerUrl || '',
    connectionManagerServiceType,
    hasRenderingControl: Boolean(renderingControlUrl),
    hiResCapable: true,
    formats: [],
    preferredFlacMime: 'audio/flac',
    preferredWavMime: 'audio/wav',
    manual: false,
    lastSeen: Date.now(),
  };
}

async function sendSoapAction(controlUrl, serviceType, action, bodyXml = '', timeoutMs = 4500) {
  const envelope =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ` +
    `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action} xmlns:u="${serviceType}">${bodyXml}</u:${action}></s:Body>` +
    `</s:Envelope>`;

  const res = await fetch(controlUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPAction: `"${serviceType}#${action}"`,
    },
    body: envelope,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  if (!res.ok) {
    const errDesc = extractXmlTag(text, 'errorDescription');
    const errCode = extractXmlTag(text, 'errorCode');
    const msg = errDesc
      ? `UPnP ${action} failed (${errCode || res.status}): ${errDesc}`
      : `UPnP ${action} failed with HTTP ${res.status}`;
    const err = new Error(msg);
    err.statusCode = res.status;
    err.upnpErrorCode = errCode;
    throw err;
  }
  return text;
}

function buildDidlLite({ track, mediaUrl, coverUrl, mimeType, fileSize }) {
  const title = escapeXml(track?.title || 'Untitled');
  const artist = escapeXml(track?.artist || 'Unknown artist');
  const album = escapeXml(track?.album || '');
  const protocolInfo = `http-get:*:${mimeType}:${DLNA_FLAGS_AUDIO}`;

  const attrs = [`protocolInfo="${escapeXml(protocolInfo)}"`];
  if (fileSize && Number.isFinite(fileSize) && fileSize > 0) {
    attrs.push(`size="${Math.floor(fileSize)}"`);
  }
  if (track?.duration && Number.isFinite(track.duration) && track.duration > 0) {
    attrs.push(`duration="${formatDlnaDuration(track.duration)}"`);
  }
  if (track?.sampleRate && Number.isFinite(track.sampleRate) && track.sampleRate > 0) {
    attrs.push(`sampleFrequency="${Math.floor(track.sampleRate)}"`);
  }
  if (track?.bitsPerSample && Number.isFinite(track.bitsPerSample) && track.bitsPerSample > 0) {
    attrs.push(`bitsPerSample="${Math.floor(track.bitsPerSample)}"`);
  }
  const channels = Number(track?.channels) > 0 ? Math.floor(Number(track.channels)) : 2;
  attrs.push(`nrAudioChannels="${channels}"`);
  if (track?.bitrate && Number.isFinite(track.bitrate) && track.bitrate > 0) {
    attrs.push(`bitrate="${Math.floor(track.bitrate * 125)}"`);
  }

  const artTag = coverUrl
    ? `<upnp:albumArtURI>${escapeXml(coverUrl)}</upnp:albumArtURI>`
    : '';
  const albumTag = album ? `<upnp:album>${album}</upnp:album>` : '';

  return (
    `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
    `xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ` +
    `xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">` +
    `<item id="1" parentID="0" restricted="1">` +
    `<dc:title>${title}</dc:title>` +
    `<upnp:artist>${artist}</upnp:artist>` +
    `<dc:creator>${artist}</dc:creator>` +
    albumTag +
    artTag +
    `<upnp:class>object.item.audioItem.musicTrack</upnp:class>` +
    `<res ${attrs.join(' ')}>${escapeXml(mediaUrl)}</res>` +
    `</item></DIDL-Lite>`
  );
}

function parseProtocolInfoFormats(sinkCsv) {
  const lower = String(sinkCsv || '').toLowerCase();
  const formats = [];
  let preferredFlacMime = 'audio/flac';
  let preferredWavMime = 'audio/wav';
  let hiResCapable = false;

  if (lower.includes('audio/flac')) {
    formats.push('FLAC');
    preferredFlacMime = 'audio/flac';
    hiResCapable = true;
  } else if (lower.includes('audio/x-flac')) {
    formats.push('FLAC');
    preferredFlacMime = 'audio/x-flac';
    hiResCapable = true;
  }

  if (lower.includes('audio/wav')) {
    formats.push('WAV');
    preferredWavMime = 'audio/wav';
    hiResCapable = true;
  } else if (lower.includes('audio/x-wav')) {
    formats.push('WAV');
    preferredWavMime = 'audio/x-wav';
    hiResCapable = true;
  } else if (lower.includes('audio/l16')) {
    formats.push('PCM');
    preferredWavMime = 'audio/wav';
    hiResCapable = true;
  }

  if (lower.includes('audio/aiff') || lower.includes('audio/x-aiff')) {
    formats.push('AIFF');
    hiResCapable = true;
  }
  if (lower.includes('audio/mp4') || lower.includes('audio/m4a')) {
    formats.push('ALAC/AAC');
  }
  if (lower.includes('audio/mpeg')) {
    formats.push('MP3');
  }
  if (lower.includes('audio/dsf') || lower.includes('audio/dsd')) {
    formats.push('DSD');
    hiResCapable = true;
  }

  if (formats.length === 0) {
    hiResCapable = true;
  }

  return { formats, preferredFlacMime, preferredWavMime, hiResCapable };
}

function decodeDataUrlImage(dataUrl) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) return null;
  return {
    format: m[1].toLowerCase(),
    data: Buffer.from(m[2], 'base64'),
  };
}

function sanitizeStageName(trackId, ext) {
  const hash = crypto.createHash('sha1').update(String(trackId)).digest('hex').slice(0, 16);
  const safeExt = EXT_TO_MIME[ext.toLowerCase()] ? ext.toLowerCase() : '.flac';
  return `${hash}${safeExt}`;
}

export function createUpnpManager({
  dataDir,
  tidarrBridge,
  preferredMediaPort = 4188,
} = {}) {
  const configFile = path.join(dataDir, 'onda-upnp.config.json');

  /** @type {Map<string, any>} */
  const devices = new Map();
  let lastConnectedUdn = null;

  /** @type {Map<string, any>} */
  const mediaTokens = new Map();
  /** @type {Map<string, { absPath: string, size: number, ext: string, lastUsed: number }>} */
  const stagedFiles = new Map();

  let activeDevice = null;
  let currentMedia = null; // { trackId, token, mediaUrl, coverUrl, mimeType, streamFormat }
  let nextMedia = null; // { trackId, token, mediaUrl, coverUrl, mimeType, streamFormat }
  let gaplessSupported = true;
  let lastMediaBaseUrl = '';

  const state = {
    connected: false,
    mode: 'live-mix',
    activeUdn: null,
    deviceName: null,
    deviceModel: null,
    transportState: 'STOPPED',
    currentTrackId: null,
    currentTime: 0,
    duration: 0,
    volume: 50,
    muted: false,
    gaplessArmed: false,
    streamFormat: null,
    mediaBaseUrl: '',
    error: null,
  };

  let mediaServer = null;
  let mediaPort = preferredMediaPort;
  let pollTimer = null;
  let pollBusy = false;
  let lastPlayingSeenAt = 0;

  // Live LPCM / WAV broadcast hub for full Dual-Deck crossfade + EQ + ReplayGain on UPnP AVRs & TVs
  let liveToken = null;
  let liveSampleRate = 48000;
  let liveWavMime = 'audio/x-wav';
  let liveLastChunkAt = 0;
  let liveSilenceTimer = null;
  /** @type {Map<import('node:http').ServerResponse, 'lpcm' | 'wav'>} */
  const liveClients = new Map();
  /** @type {Set<import('node:net').Socket>} */
  const liveSockets = new Set();
  /** @type {Buffer[]} */
  let liveRingChunks = [];
  let liveRingBytes = 0;

  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set();

  function pushLivePcmChunk(buf) {
    if (!buf || buf.length === 0) return;
    liveLastChunkAt = Date.now();
    liveRingChunks.push(buf);
    liveRingBytes += buf.length;
    while (liveRingBytes > LIVE_RING_MAX_BYTES && liveRingChunks.length > 1) {
      const dropped = liveRingChunks.shift();
      liveRingBytes -= dropped.length;
    }
    let wavBuf = null;
    for (const [res, fmt] of liveClients.entries()) {
      if (res.writableEnded || res.destroyed) {
        liveClients.delete(res);
        continue;
      }
      if (res.writableLength > LIVE_BACKPRESSURE_BYTES) {
        continue;
      }
      try {
        if (fmt === 'wav') {
          if (!wavBuf) wavBuf = swap16Copy(buf);
          res.write(wavBuf);
        } else {
          res.write(buf);
        }
      } catch {
        liveClients.delete(res);
      }
    }
  }

  function startSilencePacer() {
    if (liveSilenceTimer) return;
    liveSilenceTimer = setInterval(() => {
      if (liveClients.size === 0) return;
      if (Date.now() - liveLastChunkAt <= 70) return;
      const frames = Math.round(liveSampleRate * 0.025);
      const silence = Buffer.alloc(frames * 4);
      for (const res of liveClients.keys()) {
        if (res.writableEnded || res.destroyed) {
          liveClients.delete(res);
          continue;
        }
        if (res.writableLength > LIVE_BACKPRESSURE_BYTES) continue;
        try {
          res.write(silence);
        } catch {
          liveClients.delete(res);
        }
      }
    }, 25);
    liveSilenceTimer.unref?.();
  }

  function stopSilencePacer() {
    if (liveSilenceTimer) {
      clearInterval(liveSilenceTimer);
      liveSilenceTimer = null;
    }
  }

  function stopAllLiveClients() {
    stopSilencePacer();
    liveToken = null;
    liveRingChunks = [];
    liveRingBytes = 0;
    for (const res of liveClients.keys()) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    liveClients.clear();
    for (const sock of liveSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    liveSockets.clear();
  }

  function buildLiveWavDidl({ mediaUrl, sampleRate, mimeType, title, artist, album }) {
    const safeTitle = escapeXml(title || 'Onda Live Mix');
    const safeArtist = escapeXml(artist || 'Onda Lossless');
    const safeAlbum = album ? `<upnp:album>${escapeXml(album)}</upnp:album>` : '';
    const protocolInfo = `http-get:*:${mimeType}:${DLNA_FLAGS_LIVE_WAV}`;
    return (
      `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ` +
      `xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
      `xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ` +
      `xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">` +
      `<item id="live-1" parentID="0" restricted="1">` +
      `<dc:title>${safeTitle}</dc:title>` +
      `<upnp:artist>${safeArtist}</upnp:artist>` +
      `<dc:creator>${safeArtist}</dc:creator>` +
      safeAlbum +
      `<upnp:class>object.item.audioItem.musicTrack</upnp:class>` +
      `<res protocolInfo="${escapeXml(protocolInfo)}" size="${LIVE_WAV_TOTAL_BYTES}" sampleFrequency="${sampleRate}" bitsPerSample="16" nrAudioChannels="2" bitrate="${sampleRate * 4}">${escapeXml(mediaUrl)}</res>` +
      `</item></DIDL-Lite>`
    );
  }

  function buildLiveLpcmDidl({ mediaUrl, sampleRate, title, artist, album }) {
    const safeTitle = escapeXml(title || 'Onda Live Mix');
    const safeArtist = escapeXml(artist || 'Onda Lossless');
    const safeAlbum = album ? `<upnp:album>${escapeXml(album)}</upnp:album>` : '';
    const mime = `audio/L16;rate=${sampleRate};channels=2`;
    const protocolInfo = `http-get:*:${mime}:${DLNA_FLAGS_LIVE_LPCM}`;
    return (
      `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ` +
      `xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
      `xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ` +
      `xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">` +
      `<item id="live-1" parentID="0" restricted="1">` +
      `<dc:title>${safeTitle}</dc:title>` +
      `<upnp:artist>${safeArtist}</upnp:artist>` +
      `<dc:creator>${safeArtist}</dc:creator>` +
      safeAlbum +
      `<upnp:class>object.item.audioItem.musicTrack</upnp:class>` +
      `<res protocolInfo="${escapeXml(protocolInfo)}" sampleFrequency="${sampleRate}" bitsPerSample="16" nrAudioChannels="2" bitrate="${sampleRate * 4}">${escapeXml(mediaUrl)}</res>` +
      `</item></DIDL-Lite>`
    );
  }

  function handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return false;
    }
    if (url.pathname !== '/api/upnp/live-ws') {
      return false;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key || typeof key !== 'string') {
      socket.destroy();
      return true;
    }

    const rateParam = Number(url.searchParams.get('rate'));
    if (rateParam === 44100 || rateParam === 48000) {
      liveSampleRate = rateParam;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key.trim() + WS_GUID)
      .digest('base64');

    socket.setNoDelay(true);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    liveSockets.add(socket);
    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    const parseFrames = () => {
      while (rxBuf.length >= 2) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          const big = rxBuf.readBigUInt64BE(2);
          if (big > BigInt(8 * 1024 * 1024)) {
            socket.destroy();
            return;
          }
          payloadLen = Number(big);
          offset = 10;
        }

        const maskBytes = masked ? 4 : 0;
        const totalFrame = offset + maskBytes + payloadLen;
        if (rxBuf.length < totalFrame) return;

        let payload = Buffer.alloc(payloadLen);
        if (masked) {
          const maskStart = offset;
          const dataStart = offset + 4;
          for (let i = 0; i < payloadLen; i++) {
            payload[i] = rxBuf[dataStart + i] ^ rxBuf[maskStart + (i & 3)];
          }
        } else {
          rxBuf.copy(payload, 0, offset, offset + payloadLen);
        }
        rxBuf = rxBuf.subarray(totalFrame);

        if (opcode === 0x2 || opcode === 0x0) {
          pushLivePcmChunk(payload);
        } else if (opcode === 0x8) {
          try {
            socket.end();
          } catch {
            // ignore
          }
          return;
        } else if (opcode === 0x9) {
          const pongLen = Math.min(125, payload.length);
          const pong = Buffer.alloc(2 + pongLen);
          pong[0] = 0x8a;
          pong[1] = pongLen;
          if (pongLen > 0) payload.copy(pong, 2, 0, pongLen);
          try {
            socket.write(pong);
          } catch {
            // ignore
          }
        }
      }
    };

    if (rxBuf.length > 0) parseFrames();
    socket.on('data', (chunk) => {
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
      parseFrames();
    });
    socket.on('close', () => liveSockets.delete(socket));
    socket.on('error', () => liveSockets.delete(socket));
    return true;
  }

  function loadConfigSync() {
    try {
      if (fs.existsSync(configFile)) {
        const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (Array.isArray(parsed.devices)) {
          for (const d of parsed.devices) {
            if (d && d.udn && d.avTransportControlUrl) {
              devices.set(d.udn, d);
            }
          }
        }
        if (typeof parsed.lastConnectedUdn === 'string') {
          lastConnectedUdn = parsed.lastConnectedUdn;
        }
      }
    } catch {
      // Ignore corrupt config
    }
  }

  let saveTimer = null;
  function scheduleSaveConfig() {
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try {
        await fsp.mkdir(dataDir, { recursive: true });
        const payload = {
          lastConnectedUdn,
          devices: Array.from(devices.values()).map((d) => ({ ...d })),
        };
        const tmp = `${configFile}.tmp`;
        await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
        await fsp.rename(tmp, configFile);
      } catch {
        // Ignore save errors
      }
    }, 150);
  }

  function publicDevice(d) {
    return {
      udn: d.udn,
      friendlyName: d.friendlyName,
      manufacturer: d.manufacturer,
      modelName: d.modelName,
      host: d.host,
      location: d.location,
      hasRenderingControl: Boolean(d.hasRenderingControl),
      hiResCapable: d.hiResCapable !== false,
      formats: Array.isArray(d.formats) ? d.formats : [],
      manual: Boolean(d.manual),
      lastSeen: d.lastSeen || 0,
    };
  }

  function getDevicesList() {
    return Array.from(devices.values())
      .map(publicDevice)
      .sort((a, b) => {
        if (a.udn === state.activeUdn) return -1;
        if (b.udn === state.activeUdn) return 1;
        return (b.lastSeen || 0) - (a.lastSeen || 0);
      });
  }

  function broadcast(eventName, data) {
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

  function emitState() {
    broadcast('state', { ...state });
  }

  function pruneMediaTokens() {
    if (mediaTokens.size <= MAX_MEDIA_TOKENS) return;
    const keep = new Set();
    if (currentMedia?.token) keep.add(currentMedia.token);
    if (nextMedia?.token) keep.add(nextMedia.token);
    const entries = Array.from(mediaTokens.entries()).sort(
      (a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0)
    );
    for (const [tok] of entries) {
      if (mediaTokens.size <= MAX_MEDIA_TOKENS) break;
      if (keep.has(tok)) continue;
      mediaTokens.delete(tok);
    }
  }

  async function pruneStagedFiles() {
    if (stagedFiles.size <= MAX_STAGED_FILES) return;
    const entries = Array.from(stagedFiles.entries()).sort(
      (a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0)
    );
    for (const [trackId, info] of entries) {
      if (stagedFiles.size <= MAX_STAGED_FILES) break;
      stagedFiles.delete(trackId);
      await fsp.unlink(info.absPath).catch(() => {});
    }
  }

  function listenMediaServer(server, port) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '0.0.0.0');
    });
  }

  async function handleDlnaMediaRequest(req, res, url) {
    const pathname = url.pathname;

    // Live lossless WAV broadcast route (Samsung TVs & general renderers): /dlna/live/<token>.wav
    const liveWavMatch = /^\/dlna\/live\/([^/.]+)\.wav$/i.exec(pathname);
    if (liveWavMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!liveToken || liveWavMatch[1] !== liveToken) {
        res.writeHead(404);
        res.end();
        return;
      }
      const wavHeaders = {
        'Content-Type': liveWavMime,
        'Accept-Ranges': 'bytes',
        'transferMode.dlna.org': 'Streaming',
        'contentFeatures.dlna.org': DLNA_FLAGS_LIVE_WAV,
        'Cache-Control': 'no-cache, no-store',
        Connection: 'close',
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...wavHeaders, 'Content-Length': LIVE_WAV_TOTAL_BYTES });
        res.end();
        return;
      }

      const wavHdr = buildLiveWavHeader(liveSampleRate, LIVE_WAV_DATA_BYTES);
      const rangeHeader = req.headers.range;
      let start = 0;
      let hasRange = false;

      if (rangeHeader && typeof rangeHeader === 'string') {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (m) {
          hasRange = true;
          const rStart = m[1] === '' ? 0 : Number(m[1]);
          const hasEnd = m[2] !== '';
          const rEnd = hasEnd ? Math.min(LIVE_WAV_TOTAL_BYTES - 1, Number(m[2])) : LIVE_WAV_TOTAL_BYTES - 1;
          if (!Number.isFinite(rStart) || !Number.isFinite(rEnd) || rStart >= LIVE_WAV_TOTAL_BYTES || rStart > rEnd) {
            res.writeHead(416, { 'Content-Range': `bytes */${LIVE_WAV_TOTAL_BYTES}` });
            res.end();
            return;
          }
          // Fast response for small bounded header/footer probe requests (Samsung AVPlay)
          if (hasEnd && rEnd - rStart <= 262144) {
            const len = rEnd - rStart + 1;
            const slice = Buffer.alloc(len);
            if (rStart < 44) {
              const hdrCopyEnd = Math.min(44, rEnd + 1);
              wavHdr.copy(slice, 0, rStart, hdrCopyEnd);
            }
            res.writeHead(206, {
              ...wavHeaders,
              'Content-Range': `bytes ${rStart}-${rEnd}/${LIVE_WAV_TOTAL_BYTES}`,
              'Content-Length': len,
            });
            res.end(slice);
            return;
          }
          start = rStart;
        }
      }

      if (hasRange) {
        res.writeHead(206, {
          ...wavHeaders,
          'Content-Range': `bytes ${start}-${LIVE_WAV_TOTAL_BYTES - 1}/${LIVE_WAV_TOTAL_BYTES}`,
          'Content-Length': LIVE_WAV_TOTAL_BYTES - start,
        });
      } else {
        res.writeHead(200, {
          ...wavHeaders,
          'Content-Length': LIVE_WAV_TOTAL_BYTES,
        });
      }

      res.socket?.setNoDelay(true);
      if (start < 44) {
        res.write(wavHdr.subarray(start));
      }
      if (liveRingChunks.length > 0 && Date.now() - liveLastChunkAt < 500) {
        for (const chunk of liveRingChunks) {
          res.write(swap16Copy(chunk));
        }
      } else {
        const frames = Math.round(liveSampleRate * 0.08);
        res.write(Buffer.alloc(frames * 4));
      }
      liveClients.set(res, 'wav');
      startSilencePacer();
      const cleanup = () => liveClients.delete(res);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    // Live lossless LPCM broadcast route (Sony BDV / LPCM renderers): /dlna/live/<token>.lpcm
    const liveMatch = /^\/dlna\/live\/([^/.]+)\.lpcm$/i.exec(pathname);
    if (liveMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!liveToken || liveMatch[1] !== liveToken) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': `audio/L16;rate=${liveSampleRate};channels=2`,
        'transferMode.dlna.org': 'Streaming',
        'contentFeatures.dlna.org': DLNA_FLAGS_LIVE_LPCM,
        'Cache-Control': 'no-cache, no-store',
        Connection: 'close',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.socket?.setNoDelay(true);
      if (liveRingChunks.length > 0 && Date.now() - liveLastChunkAt < 500) {
        for (const chunk of liveRingChunks) {
          res.write(chunk);
        }
      } else {
        // Flush ~80ms silence pre-buffer so AVR locks clock immediately
        const frames = Math.round(liveSampleRate * 0.08);
        res.write(Buffer.alloc(frames * 4));
      }
      liveClients.set(res, 'lpcm');
      startSilencePacer();
      const cleanup = () => liveClients.delete(res);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    // Cover art route: /dlna/cover/<token>.<ext>
    const coverMatch = /^\/dlna\/cover\/([^/.]+)\.[a-z0-9]+$/i.exec(pathname);
    if (coverMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const entry = mediaTokens.get(coverMatch[1]);
      if (!entry) {
        res.writeHead(404);
        res.end();
        return;
      }
      try {
        let img = null;
        if (entry.coverRelPath && tidarrBridge?.extractCoverBuffer) {
          img = await tidarrBridge.extractCoverBuffer(entry.coverRelPath);
        }
        if (!img && entry.coverDataUrl) {
          img = decodeDataUrlImage(entry.coverDataUrl);
        }
        if (!img) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': img.format,
          'Content-Length': img.data.length,
          'Cache-Control': 'public, max-age=3600',
          'transferMode.dlna.org': 'Interactive',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(img.data);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    // Audio media route: /dlna/media/<token>.<ext>
    const mediaMatch = /^\/dlna\/media\/([^/.]+)\.[a-z0-9]+$/i.exec(pathname);
    if (!mediaMatch || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404);
      res.end();
      return;
    }

    const entry = mediaTokens.get(mediaMatch[1]);
    if (!entry) {
      res.writeHead(404);
      res.end();
      return;
    }

    const dlnaHeaders = {
      'Accept-Ranges': 'bytes',
      'transferMode.dlna.org': 'Streaming',
      'contentFeatures.dlna.org': DLNA_FLAGS_AUDIO,
      'Cache-Control': 'no-cache',
    };

    if (entry.kind === 'file' && entry.absPath) {
      let st;
      try {
        st = await fsp.stat(entry.absPath);
      } catch {
        res.writeHead(404);
        res.end();
        return;
      }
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
        res.writeHead(206, {
          ...dlnaHeaders,
          'Content-Type': entry.mimeType,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(entry.absPath, { start, end });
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
        ...dlnaHeaders,
        'Content-Type': entry.mimeType,
        'Content-Length': total,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(entry.absPath);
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

    if (entry.kind === 'tidal' && entry.tidalId && tidarrBridge?.getStreamProxyTarget) {
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });

      try {
        let target = await tidarrBridge.getStreamProxyTarget(entry.tidalId, false);
        const headers = { ...target.headers };
        if (req.headers.range) headers.Range = req.headers.range;

        let upstream = await fetch(target.upstreamUrl, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          signal: controller.signal,
        });

        if (upstream.status === 401 || upstream.status === 403 || upstream.status === 410) {
          upstream.body?.cancel?.().catch(() => {});
          target = await tidarrBridge.getStreamProxyTarget(entry.tidalId, true);
          const retryHeaders = { ...target.headers };
          if (req.headers.range) retryHeaders.Range = req.headers.range;
          upstream = await fetch(target.upstreamUrl, {
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            headers: retryHeaders,
            signal: controller.signal,
          });
        }

        const respHeaders = {
          ...dlnaHeaders,
          'Content-Type': upstream.headers.get('content-type') || entry.mimeType,
        };
        for (const h of ['content-length', 'content-range', 'accept-ranges']) {
          const val = upstream.headers.get(h);
          if (val) respHeaders[h] = val;
        }
        res.writeHead(upstream.status, respHeaders);
        if (req.method === 'HEAD' || !upstream.body) {
          res.end();
          return;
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
      } catch {
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) res.writeHead(502);
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end();
  }

  async function ensureMediaServer() {
    if (mediaServer) return mediaPort;
    const srv = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        await handleDlnaMediaRequest(req, res, url);
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });

    try {
      mediaPort = await listenMediaServer(srv, preferredMediaPort);
    } catch {
      mediaPort = await listenMediaServer(srv, 0);
    }
    mediaServer = srv;
    return mediaPort;
  }

  function pickPreferredMime(ext, device) {
    if (ext === '.flac') return device?.preferredFlacMime || 'audio/flac';
    if (ext === '.wav') return device?.preferredWavMime || 'audio/wav';
    return EXT_TO_MIME[ext] || 'audio/flac';
  }

  async function mintMediaEntry(track, device) {
    await ensureMediaServer();
    const lanIp = pickLanIpForTarget(device?.host || '');
    const baseUrl = `http://${lanIp}:${mediaPort}`;
    lastMediaBaseUrl = baseUrl;

    const token = crypto.randomBytes(12).toString('base64url');
    const fmtUpper = String(track?.format || 'FLAC').toUpperCase();
    let ext = FORMAT_TO_EXT[fmtUpper] || '.flac';
    let entry = null;
    let fileSize = Number(track?.fileSize) || 0;

    // 1. Local Tidarr/server file
    if (track?.serverFilePath && tidarrBridge?.resolveLocalFilePath) {
      const absPath = tidarrBridge.resolveLocalFilePath(track.serverFilePath);
      if (absPath && fs.existsSync(absPath)) {
        ext = path.extname(absPath).toLowerCase() || ext;
        try {
          fileSize = (await fsp.stat(absPath)).size;
        } catch {
          // keep hint
        }
        entry = {
          kind: 'file',
          absPath,
          mimeType: pickPreferredMime(ext, device),
          ext,
          fileSize,
          coverRelPath: track.serverFilePath,
          coverDataUrl: track.artworkUrl?.startsWith('data:') ? track.artworkUrl : null,
          createdAt: Date.now(),
        };
      }
    }

    // 2. Tidal track (check mapped local file first, else proxy live stream)
    if (!entry && track?.tidalId && tidarrBridge?.getMappedLocalPath) {
      const mapped = tidarrBridge.getMappedLocalPath(track.tidalId);
      if (mapped && tidarrBridge?.resolveLocalFilePath) {
        const absPath = tidarrBridge.resolveLocalFilePath(mapped);
        if (absPath && fs.existsSync(absPath)) {
          ext = path.extname(absPath).toLowerCase() || ext;
          try {
            fileSize = (await fsp.stat(absPath)).size;
          } catch {
            // keep hint
          }
          entry = {
            kind: 'file',
            absPath,
            mimeType: pickPreferredMime(ext, device),
            ext,
            fileSize,
            coverRelPath: mapped,
            coverDataUrl: track.artworkUrl?.startsWith('data:') ? track.artworkUrl : null,
            createdAt: Date.now(),
          };
        }
      }
      if (!entry) {
        ext = '.flac';
        entry = {
          kind: 'tidal',
          tidalId: String(track.tidalId),
          mimeType: pickPreferredMime('.flac', device),
          ext,
          fileSize: 0,
          coverRelPath: null,
          coverDataUrl: track.artworkUrl?.startsWith('data:') ? track.artworkUrl : null,
          createdAt: Date.now(),
        };
      }
    }

    // 3. Staged browser file
    if (!entry && track?.id && stagedFiles.has(String(track.id))) {
      const staged = stagedFiles.get(String(track.id));
      if (staged && fs.existsSync(staged.absPath)) {
        staged.lastUsed = Date.now();
        ext = staged.ext || ext;
        fileSize = staged.size;
        entry = {
          kind: 'file',
          absPath: staged.absPath,
          mimeType: pickPreferredMime(ext, device),
          ext,
          fileSize,
          coverRelPath: null,
          coverDataUrl: track.artworkUrl?.startsWith('data:') ? track.artworkUrl : null,
          createdAt: Date.now(),
        };
      }
    }

    if (!entry) {
      const err = new Error(`Track "${track?.title || 'Unknown'}" is not staged for UPnP streaming yet.`);
      err.statusCode = 400;
      throw err;
    }

    mediaTokens.set(token, entry);
    pruneMediaTokens();

    const mediaUrl = `${baseUrl}/dlna/media/${token}${entry.ext}`;
    let coverUrl = null;
    if (entry.coverRelPath || entry.coverDataUrl) {
      coverUrl = `${baseUrl}/dlna/cover/${token}.jpg`;
    } else if (track?.artworkUrl && /^https?:\/\//i.test(track.artworkUrl)) {
      coverUrl = track.artworkUrl;
    }

    const bitsLabel = track?.bitsPerSample ? ` ${track.bitsPerSample}-bit` : '';
    const srLabel = track?.sampleRate ? ` ${(track.sampleRate / 1000).toFixed(track.sampleRate % 1000 === 0 ? 0 : 1)} kHz` : '';
    const fmtLabel = entry.ext.slice(1).toUpperCase() || fmtUpper;

    return {
      trackId: String(track.id),
      token,
      mediaUrl,
      coverUrl,
      baseUrl,
      mimeType: entry.mimeType,
      fileSize: entry.fileSize,
      streamFormat: `${fmtLabel}${bitsLabel}${srLabel}`.trim(),
      didl: buildDidlLite({
        track,
        mediaUrl,
        coverUrl,
        mimeType: entry.mimeType,
        fileSize: entry.fileSize,
      }),
    };
  }

  async function fetchAndRegisterDevice(locationUrl, isManual = false) {
    try {
      const res = await fetch(locationUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return null;
      const xml = await res.text();
      const parsed = parseDeviceDescriptionXml(xml, locationUrl);
      if (!parsed) return null;

      const existing = devices.get(parsed.udn);
      const keepFormats = Array.isArray(existing?.formats) && existing.formats.length > 0;
      const merged = {
        ...(existing || {}),
        ...parsed,
        formats: keepFormats ? existing.formats : parsed.formats,
        preferredFlacMime: keepFormats ? existing.preferredFlacMime : parsed.preferredFlacMime,
        preferredWavMime: keepFormats ? existing.preferredWavMime : parsed.preferredWavMime,
        hiResCapable: keepFormats ? existing.hiResCapable : parsed.hiResCapable,
        manual: Boolean(isManual || existing?.manual),
        lastSeen: Date.now(),
      };
      devices.set(merged.udn, merged);
      return merged;
    } catch {
      return null;
    }
  }

  async function scanDevices() {
    const ifaces = getLanInterfaces();
    const bindAddrs = ifaces.length > 0 ? ifaces.map((i) => i.address) : ['0.0.0.0'];
    const locations = new Set();
    const sockets = [];

    const targets = [
      'urn:schemas-upnp-org:device:MediaRenderer:1',
      'urn:schemas-upnp-org:service:AVTransport:1',
    ];

    const sendSearch = (sock) => {
      for (const st of targets) {
        const msg = Buffer.from(
          `M-SEARCH * HTTP/1.1\r\n` +
            `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
            `MAN: "ssdp:discover"\r\n` +
            `MX: 2\r\n` +
            `ST: ${st}\r\n\r\n`,
          'ascii'
        );
        try {
          sock.send(msg, 0, msg.length, SSDP_PORT, SSDP_ADDR);
        } catch {
          // ignore send errors
        }
      }
    };

    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        for (const s of sockets) {
          try {
            s.close();
          } catch {
            // ignore
          }
        }
        resolve();
      };

      for (const addr of bindAddrs) {
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        sock.on('message', (buf) => {
          const text = buf.toString('utf8');
          const m = /^LOCATION:\s*(.+)$/im.exec(text);
          if (m && m[1]) {
            const loc = m[1].trim();
            if (/^https?:\/\//i.test(loc)) {
              locations.add(loc);
            }
          }
        });
        sock.on('error', () => {
          // ignore individual socket failure
        });
        try {
          sock.bind(0, addr, () => {
            sendSearch(sock);
            setTimeout(() => sendSearch(sock), 350);
          });
          sockets.push(sock);
        } catch {
          try {
            sock.close();
          } catch {
            // ignore
          }
        }
      }

      if (sockets.length === 0) {
        done();
        return;
      }
      setTimeout(done, 2200);
    });

    await Promise.allSettled(
      Array.from(locations).map((loc) => fetchAndRegisterDevice(loc, false))
    );

    scheduleSaveConfig();
    const list = getDevicesList();
    broadcast('devices', list);
    return list;
  }

  async function addDeviceByAddress(input) {
    const raw = String(input || '').trim();
    if (!raw) {
      const err = new Error('Enter a receiver IP address or UPnP description URL.');
      err.statusCode = 400;
      throw err;
    }

    let candidates = [];
    if (/^https?:\/\//i.test(raw)) {
      candidates = [raw];
    } else {
      const host = raw.replace(/^[/\\]+|[/\\]+$/g, '');
      candidates = [
        `http://${host}:8080/description.xml`,
        `http://${host}:60006/upnp/desc/aios_device/aios_device.xml`,
        `http://${host}:49154/MediaRenderer/desc.xml`,
        `http://${host}:52323/dmr.xml`,
        `http://${host}:1400/xml/device_description.xml`,
        `http://${host}:8008/ssdp/device-desc.xml`,
        `http://${host}:49152/description.xml`,
      ];
    }

    for (const url of candidates) {
      const found = await fetchAndRegisterDevice(url, true);
      if (found) {
        scheduleSaveConfig();
        const list = getDevicesList();
        broadcast('devices', list);
        return publicDevice(found);
      }
    }

    const err = new Error(`No UPnP MediaRenderer responded at "${raw}".`);
    err.statusCode = 404;
    throw err;
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollOnce() {
    if (!activeDevice || pollBusy) return;
    pollBusy = true;
    const dev = activeDevice;
    try {
      const [transRes, posRes] = await Promise.allSettled([
        sendSoapAction(
          dev.avTransportControlUrl,
          dev.avTransportServiceType,
          'GetTransportInfo',
          '<InstanceID>0</InstanceID>',
          2500
        ),
        sendSoapAction(
          dev.avTransportControlUrl,
          dev.avTransportServiceType,
          'GetPositionInfo',
          '<InstanceID>0</InstanceID>',
          2500
        ),
      ]);

      if (!activeDevice || activeDevice.udn !== dev.udn) return;

      const prevState = state.transportState;
      const prevTime = state.currentTime;
      let changed = false;

      if (transRes.status === 'fulfilled') {
        const nextTransport = extractXmlTag(transRes.value, 'CurrentTransportState') || 'STOPPED';
        if (nextTransport !== state.transportState) {
          state.transportState = nextTransport;
          changed = true;
        }
        if (nextTransport === 'PLAYING') {
          lastPlayingSeenAt = Date.now();
        }
        if (state.error) {
          state.error = null;
          changed = true;
        }
      } else {
        const msg = transRes.reason?.message || 'Lost connection to receiver';
        if (state.error !== msg) {
          state.error = msg;
          changed = true;
        }
      }

      if (posRes.status === 'fulfilled' && state.mode !== 'live-mix') {
        const relTime = parseDlnaTime(extractXmlTag(posRes.value, 'RelTime'));
        const trackDur = parseDlnaTime(extractXmlTag(posRes.value, 'TrackDuration'));
        const trackUri = extractXmlTag(posRes.value, 'TrackURI');

        // Detect gapless advance to pre-queued next track
        if (nextMedia && trackUri && trackUri === nextMedia.mediaUrl && currentMedia?.mediaUrl !== nextMedia.mediaUrl) {
          const advancedTrackId = nextMedia.trackId;
          currentMedia = nextMedia;
          nextMedia = null;
          state.currentTrackId = advancedTrackId;
          state.streamFormat = currentMedia.streamFormat;
          state.gaplessArmed = false;
          state.currentTime = relTime;
          if (trackDur > 0) state.duration = trackDur;
          broadcast('track-advanced', { trackId: advancedTrackId });
          changed = true;
        } else {
          if (Math.abs(relTime - prevTime) >= 0.4) {
            state.currentTime = relTime;
            changed = true;
          }
          if (trackDur > 0 && Math.abs(trackDur - state.duration) >= 0.5) {
            state.duration = trackDur;
            changed = true;
          }
        }
      }

      // Detect natural track end when receiver transitions PLAYING -> STOPPED (direct-file mode only)
      if (
        state.mode !== 'live-mix' &&
        prevState === 'PLAYING' &&
        state.transportState === 'STOPPED' &&
        currentMedia &&
        Date.now() - lastPlayingSeenAt < 4000
      ) {
        const nearEnd = state.duration > 0 && prevTime >= state.duration - 4;
        const resetToZero = state.duration > 5 && state.currentTime <= 1 && prevTime >= state.duration - 6;
        if (nearEnd || resetToZero) {
          broadcast('track-ended', { trackId: currentMedia.trackId });
        }
      }

      if (changed) emitState();
    } finally {
      pollBusy = false;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);
  }

  async function connectDevice(udn) {
    const dev = devices.get(udn);
    if (!dev) {
      const err = new Error('Selected receiver was not found.');
      err.statusCode = 404;
      throw err;
    }

    await ensureMediaServer();
    activeDevice = dev;
    lastConnectedUdn = dev.udn;
    gaplessSupported = true;
    currentMedia = null;
    nextMedia = null;
    const lanIp = pickLanIpForTarget(dev.host);
    lastMediaBaseUrl = `http://${lanIp}:${mediaPort}`;

    // Query capabilities and initial volume/mute in parallel
    const tasks = [];
    if (dev.connectionManagerUrl) {
      tasks.push(
        sendSoapAction(
          dev.connectionManagerUrl,
          dev.connectionManagerServiceType,
          'GetProtocolInfo',
          '',
          3000
        )
          .then((xml) => {
            const sink = extractXmlTag(xml, 'Sink');
            const parsed = parseProtocolInfoFormats(sink);
            dev.formats = parsed.formats;
            dev.preferredFlacMime = parsed.preferredFlacMime;
            dev.preferredWavMime = parsed.preferredWavMime;
            dev.hiResCapable = parsed.hiResCapable;
          })
          .catch(() => {})
      );
    }
    if (dev.renderingControlUrl) {
      tasks.push(
        sendSoapAction(
          dev.renderingControlUrl,
          dev.renderingControlServiceType,
          'GetVolume',
          '<InstanceID>0</InstanceID><Channel>Master</Channel>',
          2500
        )
          .then((xml) => {
            const v = Number(extractXmlTag(xml, 'CurrentVolume'));
            if (Number.isFinite(v)) state.volume = Math.max(0, Math.min(100, v));
          })
          .catch(() => {})
      );
      tasks.push(
        sendSoapAction(
          dev.renderingControlUrl,
          dev.renderingControlServiceType,
          'GetMute',
          '<InstanceID>0</InstanceID><Channel>Master</Channel>',
          2500
        )
          .then((xml) => {
            const m = extractXmlTag(xml, 'CurrentMute');
            state.muted = m === '1' || m.toLowerCase() === 'true';
          })
          .catch(() => {})
      );
    }
    await Promise.allSettled(tasks);

    state.connected = true;
    state.activeUdn = dev.udn;
    state.deviceName = dev.friendlyName;
    state.deviceModel = [dev.manufacturer, dev.modelName].filter(Boolean).join(' ') || dev.host;
    state.transportState = 'STOPPED';
    state.currentTrackId = null;
    state.currentTime = 0;
    state.duration = 0;
    state.gaplessArmed = false;
    state.streamFormat = null;
    state.mediaBaseUrl = lastMediaBaseUrl;
    state.error = null;

    scheduleSaveConfig();
    startPolling();
    broadcast('devices', getDevicesList());
    emitState();
    return { ...state };
  }

  async function disconnectDevice() {
    const dev = activeDevice;
    stopPolling();
    stopAllLiveClients();
    activeDevice = null;
    currentMedia = null;
    nextMedia = null;

    if (dev) {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Stop',
        '<InstanceID>0</InstanceID>',
        2000
      ).catch(() => {});
    }

    state.connected = false;
    state.activeUdn = null;
    state.deviceName = null;
    state.deviceModel = null;
    state.transportState = 'STOPPED';
    state.currentTrackId = null;
    state.currentTime = 0;
    state.duration = 0;
    state.gaplessArmed = false;
    state.streamFormat = null;
    state.error = null;

    broadcast('devices', getDevicesList());
    emitState();
    return { ...state };
  }

  async function setNextTrack(nextTrack) {
    if (!activeDevice || !gaplessSupported) return { armed: false };
    if (!nextTrack) {
      nextMedia = null;
      state.gaplessArmed = false;
      emitState();
      return { armed: false };
    }
    try {
      const minted = await mintMediaEntry(nextTrack, activeDevice);
      await sendSoapAction(
        activeDevice.avTransportControlUrl,
        activeDevice.avTransportServiceType,
        'SetNextAVTransportURI',
        `<InstanceID>0</InstanceID>` +
          `<NextURI>${escapeXml(minted.mediaUrl)}</NextURI>` +
          `<NextURIMetaData>${escapeXml(minted.didl)}</NextURIMetaData>`,
        3500
      );
      nextMedia = minted;
      state.gaplessArmed = true;
      emitState();
      return { armed: true };
    } catch {
      gaplessSupported = false;
      nextMedia = null;
      state.gaplessArmed = false;
      emitState();
      return { armed: false };
    }
  }

  async function startLiveStream({ sampleRate = 48000, title, artist, album } = {}) {
    if (!activeDevice) {
      const err = new Error('No UPnP/DLNA receiver connected.');
      err.statusCode = 409;
      throw err;
    }

    const dev = activeDevice;
    const sr = Number(sampleRate) === 44100 ? 44100 : 48000;
    liveSampleRate = sr;
    await ensureMediaServer();

    const lanIp = pickLanIpForTarget(dev.host);
    const baseUrl = `http://${lanIp}:${mediaPort}`;
    lastMediaBaseUrl = baseUrl;

    // Close previous live stream clients cleanly and mint fresh token
    for (const res of liveClients.keys()) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    liveClients.clear();
    liveToken = crypto.randomBytes(12).toString('base64url');

    const isSony = /sony/i.test(`${dev.manufacturer || ''} ${dev.modelName || ''} ${dev.friendlyName || ''}`);
    const isSamsung = /samsung/i.test(`${dev.manufacturer || ''} ${dev.modelName || ''} ${dev.friendlyName || ''}`);
    const hasWav =
      isSamsung ||
      (Array.isArray(dev.formats) && dev.formats.some((f) => f === 'WAV' || f === 'PCM'));
    const useWav = !isSony && (isSamsung || hasWav || !Array.isArray(dev.formats) || dev.formats.length === 0);

    liveWavMime = isSamsung
      ? 'audio/x-wav'
      : dev.preferredWavMime || 'audio/wav';

    const mediaUrl = useWav
      ? `${baseUrl}/dlna/live/${liveToken}.wav`
      : `${baseUrl}/dlna/live/${liveToken}.lpcm`;
    const didl = useWav
      ? buildLiveWavDidl({
          mediaUrl,
          sampleRate: sr,
          mimeType: liveWavMime,
          title,
          artist,
          album,
        })
      : buildLiveLpcmDidl({ mediaUrl, sampleRate: sr, title, artist, album });

    const setUriBody =
      `<InstanceID>0</InstanceID>` +
      `<CurrentURI>${escapeXml(mediaUrl)}</CurrentURI>` +
      `<CurrentURIMetaData>${escapeXml(didl)}</CurrentURIMetaData>`;

    await sendSoapAction(
      dev.avTransportControlUrl,
      dev.avTransportServiceType,
      'Stop',
      '<InstanceID>0</InstanceID>',
      2500
    ).catch(() => {});
    await sleepMs(120);

    await sendSoapAction(
      dev.avTransportControlUrl,
      dev.avTransportServiceType,
      'SetAVTransportURI',
      setUriBody,
      5000
    );
    await sleepMs(150);

    try {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Play',
        '<InstanceID>0</InstanceID><Speed>1</Speed>',
        4500
      );
    } catch {
      // Retry once for Sony BDV-2013 and AVRs that reject Play while transitioning
      await sleepMs(250);
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Play',
        '<InstanceID>0</InstanceID><Speed>1</Speed>',
        4500
      );
    }

    currentMedia = null;
    nextMedia = null;
    state.mode = 'live-mix';
    state.transportState = 'PLAYING';
    state.currentTrackId = null;
    state.gaplessArmed = false;
    state.streamFormat = `${useWav ? 'WAV' : 'LPCM'} 16-bit ${sr === 44100 ? '44.1' : '48'} kHz`;
    state.mediaBaseUrl = baseUrl;
    state.error = null;
    lastPlayingSeenAt = Date.now();
    startSilencePacer();
    emitState();
    return { ...state, mediaUrl };
  }

  async function castTrack({ track, nextTrack = null, seekSeconds = 0 }) {
    if (!activeDevice) {
      const err = new Error('No UPnP/DLNA receiver connected.');
      err.statusCode = 409;
      throw err;
    }
    stopAllLiveClients();
    const dev = activeDevice;
    const minted = await mintMediaEntry(track, dev);
    const setUriBody =
      `<InstanceID>0</InstanceID>` +
      `<CurrentURI>${escapeXml(minted.mediaUrl)}</CurrentURI>` +
      `<CurrentURIMetaData>${escapeXml(minted.didl)}</CurrentURIMetaData>`;

    if (state.transportState !== 'STOPPED') {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Stop',
        '<InstanceID>0</InstanceID>',
        2500
      ).catch(() => {});
      await sleepMs(200);
    }

    try {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'SetAVTransportURI',
        setUriBody,
        5000
      );
    } catch {
      // Some AVRs require Stop before switching URI
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Stop',
        '<InstanceID>0</InstanceID>',
        2500
      ).catch(() => {});
      await sleepMs(200);
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'SetAVTransportURI',
        setUriBody,
        5000
      );
    }

    await sleepMs(150);

    try {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Play',
        '<InstanceID>0</InstanceID><Speed>1</Speed>',
        4500
      );
    } catch {
      // Sony BDV-2013 501 retry: Stop -> 200ms -> SetAVTransportURI -> 150ms -> Play
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Stop',
        '<InstanceID>0</InstanceID>',
        2500
      ).catch(() => {});
      await sleepMs(200);
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'SetAVTransportURI',
        setUriBody,
        5000
      );
      await sleepMs(150);
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Play',
        '<InstanceID>0</InstanceID><Speed>1</Speed>',
        4500
      );
    }

    if (seekSeconds > 3) {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Seek',
        `<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${formatSeekTime(seekSeconds)}</Target>`,
        3000
      ).catch(() => {});
    }

    currentMedia = minted;
    nextMedia = null;
    state.mode = 'direct-file';
    state.currentTrackId = minted.trackId;
    state.transportState = 'PLAYING';
    state.currentTime = seekSeconds > 3 ? seekSeconds : 0;
    state.duration = Number(track?.duration) || 0;
    state.gaplessArmed = false;
    state.streamFormat = minted.streamFormat;
    state.mediaBaseUrl = minted.baseUrl;
    state.error = null;
    lastPlayingSeenAt = Date.now();
    emitState();

    // Pre-queue next track for gapless playback without blocking Play response
    if (nextTrack) {
      void setNextTrack(nextTrack);
    }

    return { ...state, mediaUrl: minted.mediaUrl };
  }

  async function controlPlayback({ action, value }) {
    if (!activeDevice) {
      const err = new Error('No UPnP/DLNA receiver connected.');
      err.statusCode = 409;
      throw err;
    }
    const dev = activeDevice;

    if (action === 'play') {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Play',
        '<InstanceID>0</InstanceID><Speed>1</Speed>',
        3500
      );
      state.transportState = 'PLAYING';
      lastPlayingSeenAt = Date.now();
    } else if (action === 'pause') {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Pause',
        '<InstanceID>0</InstanceID>',
        3500
      );
      state.transportState = 'PAUSED_PLAYBACK';
    } else if (action === 'stop') {
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Stop',
        '<InstanceID>0</InstanceID>',
        3500
      );
      state.transportState = 'STOPPED';
      state.currentTime = 0;
    } else if (action === 'seek') {
      const targetSec = Math.max(0, Number(value) || 0);
      await sendSoapAction(
        dev.avTransportControlUrl,
        dev.avTransportServiceType,
        'Seek',
        `<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${formatSeekTime(targetSec)}</Target>`,
        3500
      );
      state.currentTime = targetSec;
    } else if (action === 'volume') {
      if (dev.renderingControlUrl) {
        const vol = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
        await sendSoapAction(
          dev.renderingControlUrl,
          dev.renderingControlServiceType,
          'SetVolume',
          `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>${vol}</DesiredVolume>`,
          2500
        );
        state.volume = vol;
      }
    } else if (action === 'mute') {
      if (dev.renderingControlUrl) {
        const muted = Boolean(value);
        await sendSoapAction(
          dev.renderingControlUrl,
          dev.renderingControlServiceType,
          'SetMute',
          `<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${muted ? 1 : 0}</DesiredMute>`,
          2500
        );
        state.muted = muted;
      }
    } else {
      const err = new Error(`Unknown UPnP action "${action}".`);
      err.statusCode = 400;
      throw err;
    }

    emitState();
    return { ...state };
  }

  async function handleStageUpload(req, res, url) {
    const trackId = url.searchParams.get('trackId') || '';
    const fileName = url.searchParams.get('fileName') || 'track.flac';
    const expectedSize = Number(url.searchParams.get('size')) || 0;
    if (!trackId) {
      sendJson(res, 400, { error: 'Missing trackId' });
      return;
    }

    const ext = path.extname(fileName).toLowerCase() || '.flac';
    const existing = stagedFiles.get(trackId);
    if (existing && fs.existsSync(existing.absPath) && expectedSize > 0 && existing.size === expectedSize) {
      existing.lastUsed = Date.now();
      req.resume();
      sendJson(res, 200, { ok: true, reused: true, size: existing.size });
      return;
    }

    await fsp.mkdir(STAGE_DIR, { recursive: true });
    const absPath = path.join(STAGE_DIR, sanitizeStageName(trackId, ext));
    const tmpPath = `${absPath}.part`;

    let written = 0;
    let tooLarge = false;
    const out = fs.createWriteStream(tmpPath);

    await new Promise((resolve, reject) => {
      req.on('data', (chunk) => {
        written += chunk.length;
        if (written > MAX_STAGE_BYTES) {
          tooLarge = true;
          out.destroy();
          req.destroy();
          reject(new Error('File too large for UPnP staging (max 400 MB).'));
          return;
        }
        if (!out.write(chunk)) {
          req.pause();
          out.once('drain', () => req.resume());
        }
      });
      req.on('end', () => {
        out.end(() => resolve());
      });
      req.on('error', (err) => {
        out.destroy();
        reject(err);
      });
      out.on('error', reject);
    }).catch(async (err) => {
      await fsp.unlink(tmpPath).catch(() => {});
      if (!res.headersSent) {
        sendJson(res, tooLarge ? 413 : 500, { error: err?.message || 'Stage upload failed.' });
      }
      return 'failed';
    });

    if (res.headersSent) return;

    await fsp.rename(tmpPath, absPath);
    stagedFiles.set(trackId, { absPath, size: written, ext, lastUsed: Date.now() });
    await pruneStagedFiles();
    sendJson(res, 200, { ok: true, reused: false, size: written });
  }

  function handleSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(`event: devices\ndata: ${JSON.stringify(getDevicesList())}\n\n`);
    res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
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
    if (!pathname.startsWith('/api/upnp/')) {
      return false;
    }

    try {
      if (pathname === '/api/upnp/devices' && req.method === 'GET') {
        const lanIps = getLanInterfaces().map((i) => i.address);
        sendJson(res, 200, {
          devices: getDevicesList(),
          state: { ...state },
          lastConnectedUdn,
          lanIps,
          mediaPort,
        });
        return true;
      }

      if (pathname === '/api/upnp/scan' && req.method === 'POST') {
        const list = await scanDevices();
        sendJson(res, 200, { devices: list, lanIps: getLanInterfaces().map((i) => i.address) });
        return true;
      }

      if (pathname === '/api/upnp/add-device' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const device = await addDeviceByAddress(body.address);
        sendJson(res, 200, { device, devices: getDevicesList() });
        return true;
      }

      if (pathname === '/api/upnp/connect' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const nextState = await connectDevice(body.udn);
        sendJson(res, 200, nextState);
        return true;
      }

      if (pathname === '/api/upnp/disconnect' && req.method === 'POST') {
        const nextState = await disconnectDevice();
        sendJson(res, 200, nextState);
        return true;
      }

      if (pathname === '/api/upnp/stage' && req.method === 'POST') {
        await handleStageUpload(req, res, url);
        return true;
      }

      if (pathname === '/api/upnp/cast' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const nextState = await castTrack({
          track: body.track,
          nextTrack: body.nextTrack || null,
          seekSeconds: Number(body.seekSeconds) || 0,
        });
        sendJson(res, 200, nextState);
        return true;
      }

      if (pathname === '/api/upnp/start-live' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const nextState = await startLiveStream({
          sampleRate: body.sampleRate,
          title: body.title,
          artist: body.artist,
          album: body.album,
        });
        sendJson(res, 200, nextState);
        return true;
      }

      if (pathname === '/api/upnp/next-uri' && req.method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await setNextTrack(body.nextTrack || null));
        return true;
      }

      if (pathname === '/api/upnp/control' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const nextState = await controlPlayback({ action: body.action, value: body.value });
        sendJson(res, 200, nextState);
        return true;
      }

      if (pathname === '/api/upnp/events' && req.method === 'GET') {
        handleSse(req, res);
        return true;
      }

      sendJson(res, 404, { error: 'UPnP API route not found' });
      return true;
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err?.statusCode || 500, { error: err?.message || 'UPnP error' });
      } else {
        res.end();
      }
      return true;
    }
  }

  async function dispose() {
    stopPolling();
    stopAllLiveClients();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    if (mediaServer) {
      const srv = mediaServer;
      mediaServer = null;
      await new Promise((resolve) => {
        try {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        } catch {
          resolve();
        }
      });
    }
    stagedFiles.clear();
    await fsp.rm(STAGE_DIR, { recursive: true, force: true }).catch(() => {});
  }

  loadConfigSync();

  return {
    handleRequest,
    handleUpgrade,
    dispose,
    scanDevices,
    addDeviceByAddress,
    connectDevice,
    disconnectDevice,
    startLiveStream,
    castTrack,
    setNextTrack,
    controlPlayback,
    getDevicesList,
    getState: () => ({ ...state }),
  };
}
