import type {
  ArtistOpenRequest,
  ArtistPageData,
  LocalTrackMeta,
  TidalDownloadJob,
  TidalSearchTrack,
  TidarrConfig,
  TidarrQuality,
  TidarrStatus,
} from '../types/audio';

export interface TidalSearchResponse {
  online: boolean;
  source: 'tidal' | 'local';
  error?: string;
  tracks: TidalSearchTrack[];
}

export interface TidalDownloadResponse {
  status: 'ready' | 'downloading' | 'streaming' | 'stream-only' | 'error';
  alreadyExisted: boolean;
  tidalId: string;
  jobId?: string;
  mode?: 'play' | 'queue' | 'play-next' | 'download-only';
  localPath?: string | null;
  audioUrl?: string | null;
  streamUrl?: string | null;
  trackMeta?: LocalTrackMeta | null;
  saveError?: string | null;
  error?: string | null;
}

export function buildTidalPlayUrl(tidalId: string): string {
  return `/api/tidal/play/${encodeURIComponent(tidalId)}`;
}

export function buildLocalAudioUrl(relPath: string): string {
  return `/api/library/audio?path=${encodeURIComponent(relPath)}`;
}

export function buildLocalCoverUrl(relPath: string): string {
  return `/api/library/cover?path=${encodeURIComponent(relPath)}`;
}

export async function getTidarrStatus(force = false): Promise<TidarrStatus> {
  const res = await fetch(`/api/tidal/status${force ? '?force=1' : ''}`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Status check failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as TidarrStatus;
}

export async function getTidalArtist(
  req: ArtistOpenRequest,
  signal?: AbortSignal
): Promise<ArtistPageData> {
  const params = new URLSearchParams();
  if (req.name) params.set('name', req.name);
  if (req.artistId) params.set('artistId', req.artistId);
  if (req.trackTitle) params.set('trackTitle', req.trackTitle);
  if (req.tidalId) params.set('tidalId', req.tidalId);
  const res = await fetch(`/api/tidal/artist?${params.toString()}`, {
    signal,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load artist (HTTP ${res.status}).`);
  }
  return data as ArtistPageData;
}

export async function getTidalAlbumTracks(
  albumId: string,
  signal?: AbortSignal
): Promise<TidalSearchTrack[]> {
  const res = await fetch(`/api/tidal/album/${encodeURIComponent(albumId)}/tracks`, {
    signal,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load album tracks (HTTP ${res.status}).`);
  }
  return Array.isArray(data?.tracks) ? (data.tracks as TidalSearchTrack[]) : [];
}

export async function saveTidarrConfig(patch: Partial<TidarrConfig>): Promise<TidarrStatus> {
  const res = await fetch('/api/tidal/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Failed to save config (HTTP ${res.status}).`);
  }
  return data as TidarrStatus;
}

export async function searchTidal(
  query: string,
  mode: 'all' | 'local',
  signal?: AbortSignal
): Promise<TidalSearchResponse> {
  const params = new URLSearchParams({ q: query, mode });
  const res = await fetch(`/api/tidal/search?${params.toString()}`, { signal, cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Search failed (HTTP ${res.status}).`);
  }
  return data as TidalSearchResponse;
}

export async function startTidalDownload(
  track: TidalSearchTrack,
  mode: 'play' | 'queue' | 'play-next' | 'download-only',
  opts?: { quality?: TidarrQuality; forceDownload?: boolean }
): Promise<TidalDownloadResponse> {
  const res = await fetch('/api/tidal/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      track,
      mode,
      quality: opts?.quality,
      forceDownload: opts?.forceDownload === true,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Download request failed (HTTP ${res.status}).`);
  }
  return data as TidalDownloadResponse;
}

export async function scanLocalLibrary(): Promise<{
  musicDir: string;
  files: Array<{ relPath: string; fileName: string; fileSize: number; mtimeMs: number }>;
}> {
  const res = await fetch('/api/library/scan', { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Library scan failed (HTTP ${res.status}).`);
  }
  return data;
}

export async function probeLocalBatch(paths: string[]): Promise<LocalTrackMeta[]> {
  const res = await fetch('/api/library/probe-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Metadata probe failed (HTTP ${res.status}).`);
  }
  return Array.isArray(data?.tracks) ? (data.tracks as LocalTrackMeta[]) : [];
}

export function subscribeTidalEvents(handlers: {
  onJobs?: (jobs: TidalDownloadJob[]) => void;
  onJobUpdate?: (job: TidalDownloadJob) => void;
  onJobReady?: (job: TidalDownloadJob) => void;
  onJobError?: (job: TidalDownloadJob) => void;
}): () => void {
  const es = new EventSource('/api/tidal/events');

  const safeParse = <T,>(ev: MessageEvent): T | null => {
    try {
      return JSON.parse(ev.data) as T;
    } catch {
      return null;
    }
  };

  if (handlers.onJobs) {
    es.addEventListener('jobs', (ev) => {
      const parsed = safeParse<TidalDownloadJob[]>(ev as MessageEvent);
      if (parsed) handlers.onJobs?.(parsed);
    });
  }
  if (handlers.onJobUpdate) {
    es.addEventListener('job-update', (ev) => {
      const parsed = safeParse<TidalDownloadJob>(ev as MessageEvent);
      if (parsed) handlers.onJobUpdate?.(parsed);
    });
  }
  if (handlers.onJobReady) {
    es.addEventListener('job-ready', (ev) => {
      const parsed = safeParse<TidalDownloadJob>(ev as MessageEvent);
      if (parsed) handlers.onJobReady?.(parsed);
    });
  }
  if (handlers.onJobError) {
    es.addEventListener('job-error', (ev) => {
      const parsed = safeParse<TidalDownloadJob>(ev as MessageEvent);
      if (parsed) handlers.onJobError?.(parsed);
    });
  }

  return () => {
    es.close();
  };
}
