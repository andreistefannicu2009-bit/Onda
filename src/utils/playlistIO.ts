import type { Playlist, Track } from '../types/audio';

function sanitizeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').trim() || 'playlist';
}

function triggerDownload(content: string, fileName: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportPlaylistM3U8(playlist: Playlist, tracksById: Map<string, Track>): void {
  const lines: string[] = ['#EXTM3U', `#PLAYLIST:${playlist.name}`];
  for (const id of playlist.trackIds) {
    const track = tracksById.get(id);
    if (!track) continue;
    const secs = Math.round(track.duration || 0);
    lines.push(`#EXTINF:${secs},${track.artist} - ${track.title}`);
    lines.push(track.fileName);
  }
  triggerDownload(lines.join('\n') + '\n', `${sanitizeFileName(playlist.name)}.m3u8`, 'audio/x-mpegurl;charset=utf-8');
}

export function exportPlaylistJSON(playlist: Playlist, tracksById: Map<string, Track>): void {
  const payload = {
    app: 'Onda',
    version: 1,
    exportedAt: new Date().toISOString(),
    playlist: {
      name: playlist.name,
      tracks: playlist.trackIds
        .map((id) => tracksById.get(id))
        .filter((t): t is Track => Boolean(t))
        .map((t) => ({
          fileName: t.fileName,
          fileSize: t.fileSize,
          title: t.title,
          artist: t.artist,
          album: t.album,
        })),
    },
  };
  triggerDownload(
    JSON.stringify(payload, null, 2),
    `${sanitizeFileName(playlist.name)}.onda.json`,
    'application/json;charset=utf-8'
  );
}

export interface ImportedPlaylistResult {
  name: string;
  matchedTrackIds: string[];
  unmatchedCount: number;
}

export async function parseImportedPlaylist(
  file: File,
  libraryTracks: Track[]
): Promise<ImportedPlaylistResult> {
  const text = await file.text();
  const baseName = file.name.replace(/\.(onda\.json|json|m3u8|m3u)$/i, '').trim() || 'Imported playlist';

  const byFileName = new Map<string, Track>();
  const byTitleArtist = new Map<string, Track>();
  for (const t of libraryTracks) {
    byFileName.set(t.fileName.toLowerCase(), t);
    byTitleArtist.set(`${t.artist.toLowerCase()}::${t.title.toLowerCase()}`, t);
  }

  const matchedTrackIds: string[] = [];
  let unmatchedCount = 0;

  if (file.name.toLowerCase().endsWith('.json')) {
    try {
      const parsed = JSON.parse(text) as {
        playlist?: {
          name?: string;
          tracks?: Array<{ fileName?: string; title?: string; artist?: string }>;
        };
      };
      const name = parsed.playlist?.name?.trim() || baseName;
      for (const entry of parsed.playlist?.tracks || []) {
        const match =
          (entry.fileName && byFileName.get(entry.fileName.toLowerCase())) ||
          (entry.artist && entry.title
            ? byTitleArtist.get(`${entry.artist.toLowerCase()}::${entry.title.toLowerCase()}`)
            : undefined);
        if (match) matchedTrackIds.push(match.id);
        else unmatchedCount++;
      }
      return { name, matchedTrackIds, unmatchedCount };
    } catch {
      return { name: baseName, matchedTrackIds: [], unmatchedCount: 0 };
    }
  }

  // M3U / M3U8 parsing
  let name = baseName;
  const lines = text.split(/\r?\n/);
  let pendingArtistTitle: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#PLAYLIST:')) {
      name = line.slice('#PLAYLIST:'.length).trim() || name;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const commaIdx = line.indexOf(',');
      pendingArtistTitle = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : null;
      continue;
    }
    if (line.startsWith('#')) continue;

    // Strip any directory path to match against library fileName
    const fileNameOnly = line.split(/[/\\]/).pop()?.toLowerCase() || '';
    let match = byFileName.get(fileNameOnly);
    if (!match && pendingArtistTitle) {
      const dashIdx = pendingArtistTitle.indexOf(' - ');
      if (dashIdx > 0) {
        const a = pendingArtistTitle.slice(0, dashIdx).trim().toLowerCase();
        const t = pendingArtistTitle.slice(dashIdx + 3).trim().toLowerCase();
        match = byTitleArtist.get(`${a}::${t}`);
      }
    }
    pendingArtistTitle = null;
    if (match) matchedTrackIds.push(match.id);
    else unmatchedCount++;
  }

  return { name, matchedTrackIds, unmatchedCount };
}
