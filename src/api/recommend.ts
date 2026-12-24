import type {
  DiscoveryMode,
  ListeningEventPayload,
  RecommendedTrack,
  TasteProfileSummary,
} from '../types/audio';

export async function getTasteProfile(): Promise<TasteProfileSummary> {
  const res = await fetch('/api/recommend/profile', { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Failed to load taste profile (HTTP ${res.status}).`);
  }
  return (await res.json()) as TasteProfileSummary;
}

export function recordListeningEvent(payload: ListeningEventPayload): void {
  void fetch('/api/recommend/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {
    // Non-fatal telemetry; never surface UI errors
  });
}

export function bootstrapTasteLibrary(
  tracks: Array<{ title: string; artist: string; album: string; genre?: string[] }>
): void {
  if (tracks.length === 0) return;
  void fetch('/api/recommend/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tracks }),
  }).catch(() => {
    // Non-fatal background sync
  });
}

export async function fetchAutoplayNext(
  params: {
    seedTrack: {
      title: string;
      artist: string;
      album?: string;
      genre?: string[];
      duration?: number;
      tidalId?: string | null;
      localPath?: string | null;
    };
    recentTracks: Array<{
      title: string;
      artist: string;
      skipped?: boolean;
      completionRatio?: number;
    }>;
    excludeKeys: string[];
    count?: number;
    discoveryMode: DiscoveryMode;
  },
  signal?: AbortSignal
): Promise<{ recommendations: RecommendedTrack[]; source: 'ytm-hybrid' | 'local-offline' }> {
  const res = await fetch('/api/recommend/next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `Autoplay request failed (HTTP ${res.status}).`);
  }
  return {
    recommendations: Array.isArray(data?.recommendations)
      ? (data.recommendations as RecommendedTrack[])
      : [],
    source: data?.source === 'ytm-hybrid' ? 'ytm-hybrid' : 'local-offline',
  };
}

export async function fetchForYouMix(
  opts?: { refresh?: boolean; discoveryMode?: DiscoveryMode },
  signal?: AbortSignal
): Promise<{
  recommendations: RecommendedTrack[];
  vibeSummary: string;
  source: 'ytm-hybrid' | 'local-offline';
}> {
  const params = new URLSearchParams();
  if (opts?.refresh) params.set('refresh', '1');
  if (opts?.discoveryMode) params.set('discoveryMode', opts.discoveryMode);
  const res = await fetch(`/api/recommend/for-you?${params.toString()}`, {
    signal,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `For You mix failed (HTTP ${res.status}).`);
  }
  return {
    recommendations: Array.isArray(data?.recommendations)
      ? (data.recommendations as RecommendedTrack[])
      : [],
    vibeSummary: typeof data?.vibeSummary === 'string' ? data.vibeSummary : '',
    source: data?.source === 'ytm-hybrid' ? 'ytm-hybrid' : 'local-offline',
  };
}

export async function resetTasteProfile(): Promise<TasteProfileSummary> {
  const res = await fetch('/api/recommend/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to reset taste profile (HTTP ${res.status}).`);
  }
  return (await res.json()) as TasteProfileSummary;
}

export async function getSimilarArtists(
  name: string,
  trackTitle?: string | null,
  signal?: AbortSignal
): Promise<Array<{ name: string; source: 'ytm' }>> {
  const params = new URLSearchParams({ name });
  if (trackTitle) params.set('trackTitle', trackTitle);
  const res = await fetch(`/api/recommend/similar-artists?${params.toString()}`, {
    signal,
    cache: 'no-store',
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return Array.isArray(data?.artists)
    ? (data.artists as Array<{ name: string; source: 'ytm' }>)
    : [];
}
