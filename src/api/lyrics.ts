import type { LyricsResponse, SyncedLyricLine } from '../types/audio';

export function parseLrcText(raw: string): SyncedLyricLine[] {
  const text = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return [];

  let offsetMs = 0;
  const offsetMatch = /^\s*\[offset:\s*(-?\d+)\s*\]/im.exec(text);
  if (offsetMatch) offsetMs = Number(offsetMatch[1]) || 0;

  const lines: SyncedLyricLine[] = [];
  const timeTagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const metaTagRe = /^\s*\[(ar|ti|al|au|by|length|offset|re|ve):/i;

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || metaTagRe.test(trimmed)) continue;
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    timeTagRe.lastIndex = 0;
    while ((match = timeTagRe.exec(trimmed)) !== null) {
      const mins = Number(match[1]) || 0;
      const secs = Number(match[2]) || 0;
      let ms = 0;
      if (match[3]) {
        ms =
          match[3].length === 1
            ? Number(match[3]) * 100
            : match[3].length === 2
              ? Number(match[3]) * 10
              : Number(match[3]);
      }
      timestamps.push(Math.max(0, mins * 60_000 + secs * 1000 + ms + offsetMs));
    }
    if (timestamps.length === 0) continue;
    const lyricText = trimmed.replace(timeTagRe, '').trim();
    for (const timeMs of timestamps) {
      lines.push({ timeMs, text: lyricText });
    }
  }

  lines.sort((a, b) => a.timeMs - b.timeMs);
  while (lines.length > 0 && !lines[0].text) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1].text) lines.pop();
  return lines;
}

export async function fetchTrackLyrics(
  params: {
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    localPath?: string | null;
    tidalId?: string | null;
    refresh?: boolean;
  },
  signal?: AbortSignal
): Promise<LyricsResponse> {
  const qs = new URLSearchParams();
  if (params.title) qs.set('title', params.title);
  if (params.artist) qs.set('artist', params.artist);
  if (params.album) qs.set('album', params.album);
  if (params.duration && params.duration > 0) qs.set('duration', String(Math.round(params.duration)));
  if (params.localPath) qs.set('localPath', params.localPath);
  if (params.tidalId) qs.set('tidalId', params.tidalId);
  if (params.refresh) qs.set('refresh', '1');

  const res = await fetch(`/api/lyrics?${qs.toString()}`, { signal });
  if (!res.ok) {
    throw new Error(`Lyrics request failed (${res.status})`);
  }
  return (await res.json()) as LyricsResponse;
}
