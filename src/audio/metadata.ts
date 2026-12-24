import type { StorageMode, Track } from '../types/audio';
import { analyzeAudioFile, deterministicFallback } from './waveform';

let musicMetadataPromise: Promise<typeof import('music-metadata')> | null = null;
function loadMusicMetadata() {
  if (!musicMetadataPromise) {
    musicMetadataPromise = import('music-metadata');
  }
  return musicMetadataPromise;
}

export const AUDIO_EXTENSIONS = [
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
];

export interface DroppedAudioEntry {
  file: File;
  handle: FileSystemFileHandle | null;
  relativePath: string;
}

export function isAudioFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  if (AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    return true;
  }
  return Boolean(file.type && file.type.startsWith('audio/'));
}

function stripExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

function parseFilenameFallback(fileName: string): { artist: string; title: string } {
  const base = stripExtension(fileName)
    .replace(/_/g, ' ')
    .replace(/^\d{1,3}[\s.-]+/, '')
    .trim();
  const dashIdx = base.indexOf(' - ');
  if (dashIdx > 0) {
    return {
      artist: base.slice(0, dashIdx).trim() || 'Unknown artist',
      title: base.slice(dashIdx + 3).trim() || base,
    };
  }
  return {
    artist: 'Unknown artist',
    title: base || fileName,
  };
}

function inferFormatLabel(fileName: string, codec?: string | null, container?: string | null): string {
  const ext = fileName.slice(fileName.lastIndexOf('.') + 1).toUpperCase();
  const c = (codec || '').toUpperCase();
  const cont = (container || '').toUpperCase();

  if (c.includes('FLAC') || ext === 'FLAC') return 'FLAC';
  if (c.includes('ALAC') || ext === 'ALAC') return 'ALAC';
  if (ext === 'WAV' || c.includes('PCM')) return ext === 'AIFF' || ext === 'AIF' ? 'AIFF' : 'WAV';
  if (ext === 'AIFF' || ext === 'AIF' || cont.includes('AIFF')) return 'AIFF';
  if (c.includes('OPUS') || ext === 'OPUS') return 'OPUS';
  if (c.includes('VORBIS') || ext === 'OGG') return 'OGG';
  if (c.includes('AAC') || ext === 'AAC') return 'AAC';
  if (ext === 'M4A' || cont.includes('MP4')) return 'M4A';
  if (ext === 'MP3' || c.includes('MPEG')) return 'MP3';
  return ext || 'AUDIO';
}

function isLosslessFormat(format: string, metaLossless?: boolean): boolean {
  if (metaLossless === true) return true;
  return ['FLAC', 'WAV', 'AIFF', 'ALAC'].includes(format);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h /= 6;
  }
  return [h, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r: number;
  let g: number;
  let b: number;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = (x: number) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function extractAccentColor(ctx: CanvasRenderingContext2D, w: number, h: number): string | null {
  try {
    const data = ctx.getImageData(0, 0, w, h).data;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let weightSum = 0;

    for (let i = 0; i < data.length; i += 16) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const lum = (max + min) / 510;
      const chroma = (max - min) / 255;
      // Ignore near-black, near-white, and neutral grey pixels
      if (lum < 0.14 || lum > 0.88 || chroma < 0.12) continue;
      const weight = 0.25 + chroma;
      rSum += r * weight;
      gSum += g * weight;
      bSum += b * weight;
      weightSum += weight;
    }

    if (weightSum < 1) return null;
    const [hue, sat, lig] = rgbToHsl(rSum / weightSum, gSum / weightSum, bSum / weightSum);
    const clampedSat = Math.max(0.48, Math.min(0.78, sat));
    const clampedLig = Math.max(0.52, Math.min(0.64, lig));
    return hslToHex(hue, clampedSat, clampedLig);
  } catch {
    return null;
  }
}

async function createCompactArtworkAndAccent(picture: {
  data: Uint8Array;
  format: string;
}): Promise<{ artworkUrl: string | null; accentColor: string | null }> {
  try {
    const rawBytes = new Uint8Array(picture.data);
    const blob = new Blob([rawBytes], { type: picture.format || 'image/jpeg' });
    const imgUrl = URL.createObjectURL(blob);

    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });

      const maxDim = 256;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height, 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return { artworkUrl: null, accentColor: null };
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const accentColor = extractAccentColor(ctx, canvas.width, canvas.height);
      return {
        artworkUrl: canvas.toDataURL('image/webp', 0.84),
        accentColor,
      };
    } finally {
      URL.revokeObjectURL(imgUrl);
    }
  } catch {
    return { artworkUrl: null, accentColor: null };
  }
}

function probeAudioDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = 'metadata';

    let done = false;
    const finish = (dur: number) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(dur) && dur > 0 ? dur : 0);
    };

    const timer = window.setTimeout(() => finish(0), 2500);
    audio.addEventListener('loadedmetadata', () => {
      clearTimeout(timer);
      finish(audio.duration);
    });
    audio.addEventListener('error', () => {
      clearTimeout(timer);
      finish(0);
    });
    audio.src = url;
  });
}

export async function parseAudioTrack(
  file: File,
  storageMode: StorageMode,
  options?: { skipAnalysis?: boolean }
): Promise<Track> {
  const fallback = parseFilenameFallback(file.name);
  let title = fallback.title;
  let artist = fallback.artist;
  let album = '';
  let duration = 0;
  let format = inferFormatLabel(file.name);
  let codec = format;
  let sampleRate = 44100;
  let bitsPerSample: number | null = null;
  let bitrate: number | null = null;
  let channels = 2;
  let lossless = isLosslessFormat(format);
  let artworkUrl: string | null = null;
  let accentColor: string | null = null;
  let trackNo: number | null = null;
  let discNo: number | null = null;
  let genre: string[] = [];
  let year: number | null = null;
  let replayGainDb: number | null = null;
  let embeddedLyrics: string | null = null;

  try {
    const { parseBlob } = await loadMusicMetadata();
    const metadata = await parseBlob(file, { duration: true, skipCovers: false });
    const common = metadata.common;
    const fmt = metadata.format;

    if (common.title?.trim()) title = common.title.trim();
    if (common.artist?.trim()) artist = common.artist.trim();
    else if (common.albumartist?.trim()) artist = common.albumartist.trim();
    if (common.album?.trim()) album = common.album.trim();

    if (common.track?.no) trackNo = common.track.no;
    if (common.disk?.no) discNo = common.disk.no;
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

    const rgTrack = common.replaygain_track_gain?.dB;
    const rgAlbum = common.replaygain_album_gain?.dB;
    if (typeof rgTrack === 'number' && Number.isFinite(rgTrack)) {
      replayGainDb = Number(rgTrack.toFixed(1));
    } else if (typeof rgAlbum === 'number' && Number.isFinite(rgAlbum)) {
      replayGainDb = Number(rgAlbum.toFixed(1));
    }

    if (Array.isArray(common.lyrics) && common.lyrics.length > 0) {
      for (const entry of common.lyrics) {
        if (entry && typeof entry === 'object' && Array.isArray(entry.syncText) && entry.syncText.length > 0) {
          const formatted = entry.syncText
            .filter((s) => s && typeof s.timestamp === 'number')
            .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
            .map((s) => {
              const totalMs = Math.max(0, Math.round(s.timestamp || 0));
              const mm = String(Math.floor(totalMs / 60_000)).padStart(2, '0');
              const ss = String(Math.floor((totalMs % 60_000) / 1000)).padStart(2, '0');
              const xx = String(Math.floor((totalMs % 1000) / 10)).padStart(2, '0');
              return `[${mm}:${ss}.${xx}]${String(s.text || '').trim()}`;
            })
            .join('\n');
          if (formatted.trim()) {
            embeddedLyrics = formatted;
            break;
          }
        }
        const rawText = typeof entry === 'string' ? entry : typeof entry?.text === 'string' ? entry.text : '';
        if (rawText.trim()) {
          embeddedLyrics = rawText.trim();
          break;
        }
      }
    }

    if (fmt.duration && Number.isFinite(fmt.duration)) duration = fmt.duration;
    if (fmt.sampleRate) sampleRate = Math.round(fmt.sampleRate);
    if (fmt.bitsPerSample) bitsPerSample = fmt.bitsPerSample;
    if (fmt.bitrate) bitrate = Math.round(fmt.bitrate / 1000);
    if (fmt.numberOfChannels) channels = fmt.numberOfChannels;

    format = inferFormatLabel(file.name, fmt.codec, fmt.container);
    codec = fmt.codec || format;
    lossless = isLosslessFormat(format, fmt.lossless);

    const pic = common.picture?.[0];
    if (pic && pic.data?.length) {
      const art = await createCompactArtworkAndAccent(pic);
      artworkUrl = art.artworkUrl;
      accentColor = art.accentColor;
    }
  } catch {
    // Gracefully keep filename fallback if metadata parsing fails
  }

  if (duration <= 0) {
    duration = await probeAudioDuration(file);
  }

  const analysis = options?.skipAnalysis
    ? deterministicFallback(`${file.name}:${file.size}`)
    : await analyzeAudioFile(file, duration);

  const id = `trk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

  return {
    id,
    fileName: file.name,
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
    fileSize: file.size,
    artworkUrl,
    waveformPeaks: analysis.peaks,
    addedAt: Date.now(),
    storageMode,
    trackNo,
    discNo,
    genre,
    year,
    replayGainDb,
    estimatedGainDb: analysis.estimatedGainDb,
    leadInSeconds: analysis.leadInSeconds,
    trailOutSeconds: analysis.trailOutSeconds,
    accentColor,
    embeddedLyrics,
  };
}

async function collectFromFileSystemHandle(
  handle: FileSystemHandle,
  prefix: string,
  out: DroppedAudioEntry[]
): Promise<void> {
  if (handle.kind === 'file') {
    const fileHandle = handle as FileSystemFileHandle;
    const file = await fileHandle.getFile();
    if (isAudioFile(file)) {
      out.push({
        file,
        handle: fileHandle,
        relativePath: prefix ? `${prefix}/${file.name}` : file.name,
      });
    }
  } else if (handle.kind === 'directory') {
    const dirHandle = handle as FileSystemDirectoryHandle;
    const nextPrefix = prefix ? `${prefix}/${dirHandle.name}` : dirHandle.name;
    for await (const child of dirHandle.values()) {
      await collectFromFileSystemHandle(child, nextPrefix, out);
    }
  }
}

function readAllDirectoryEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve) => {
    const entries: FileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(entries);
          } else {
            entries.push(...batch);
            readBatch();
          }
        },
        () => resolve(entries)
      );
    };
    readBatch();
  });
}

async function collectFromWebkitEntry(
  entry: FileSystemEntry,
  prefix: string,
  out: DroppedAudioEntry[]
): Promise<void> {
  if (entry.isFile) {
    const fileEntry = entry as FileSystemFileEntry;
    const file = await new Promise<File | null>((resolve) => {
      fileEntry.file(
        (f) => resolve(f),
        () => resolve(null)
      );
    });
    if (file && isAudioFile(file)) {
      out.push({
        file,
        handle: null,
        relativePath: prefix ? `${prefix}/${file.name}` : file.name,
      });
    }
  } else if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntry;
    const nextPrefix = prefix ? `${prefix}/${dirEntry.name}` : dirEntry.name;
    const children = await readAllDirectoryEntries(dirEntry.createReader());
    for (const child of children) {
      await collectFromWebkitEntry(child, nextPrefix, out);
    }
  }
}

/**
 * Extract dropped audio files and nested folders from a DragEvent.
 * Prefers FileSystemFileHandle (zero-copy persistence in Chromium) with webkitEntry and FileList fallbacks.
 */
export async function extractDroppedAudio(dataTransfer: DataTransfer): Promise<DroppedAudioEntry[]> {
  const out: DroppedAudioEntry[] = [];
  const items = Array.from(dataTransfer.items || []);

  // IMPORTANT: Capture synchronous handles/entries BEFORE any await clears dataTransfer!
  const handlePromises: Array<Promise<FileSystemHandle | null>> = [];
  const webkitEntries: FileSystemEntry[] = [];
  let hasHandleApi = false;

  for (const item of items) {
    if (item.kind !== 'file') continue;
    if (typeof item.getAsFileSystemHandle === 'function') {
      hasHandleApi = true;
      handlePromises.push(item.getAsFileSystemHandle().catch(() => null));
    }
    const maybeEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.();
    if (maybeEntry) {
      webkitEntries.push(maybeEntry);
    }
  }

  if (hasHandleApi && handlePromises.length > 0) {
    const handles = await Promise.all(handlePromises);
    for (const h of handles) {
      if (h) {
        try {
          await collectFromFileSystemHandle(h, '', out);
        } catch {
          // ignore unreadable handle
        }
      }
    }
  } else if (webkitEntries.length > 0) {
    for (const entry of webkitEntries) {
      try {
        await collectFromWebkitEntry(entry, '', out);
      } catch {
        // ignore unreadable entry
      }
    }
  }

  if (out.length === 0 && dataTransfer.files?.length) {
    for (const file of Array.from(dataTransfer.files)) {
      if (isAudioFile(file)) {
        out.push({ file, handle: null, relativePath: file.name });
      }
    }
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  out.sort((a, b) => collator.compare(a.relativePath, b.relativePath));
  return out;
}
