export type CrossfadeCurve = 'equal-power' | 's-curve' | 'linear';
export type RepeatMode = 'off' | 'all' | 'one';
export type DeckId = 'A' | 'B';
export type StorageMode = 'handle' | 'blob' | 'memory' | 'local-server';
export type TidarrQuality = 'max' | 'high' | 'normal';
export type DiscoveryMode = 'familiar' | 'balanced' | 'discover';

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const DEFAULT_EQ_GAINS: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

export type EqFilterType = 'peaking' | 'lowshelf' | 'highshelf' | 'lowpass' | 'highpass';
export type EqMode = 'graphic' | 'parametric';

export interface EqBand {
  freq: number;
  gain: number;
  q: number;
  type: EqFilterType;
}

export interface EqProfile {
  id: string;
  name: string;
  genreTags: string[];
  preampDb: number;
  autoPreamp: boolean;
  mode: EqMode;
  bands: EqBand[];
  builtIn?: boolean;
  updatedAt: number;
}

export interface SyncedLyricLine {
  timeMs: number;
  text: string;
}

export type LyricsSource = 'embedded' | 'local-lrc' | 'lrclib' | 'plain-fallback' | 'none';

export interface LyricsResponse {
  status: 'synced' | 'plain' | 'instrumental' | 'not-found';
  source: LyricsSource;
  syncedLines: SyncedLyricLine[];
  plainLyrics: string | null;
  cached: boolean;
  trackTitle: string;
  artistName: string;
}

export interface Track {
  id: string;
  fileName: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  format: string;
  codec: string;
  sampleRate: number;
  bitsPerSample: number | null;
  bitrate: number | null;
  channels: number;
  lossless: boolean;
  fileSize: number;
  artworkUrl: string | null;
  waveformPeaks: number[];
  addedAt: number;
  storageMode: StorageMode;
  trackNo?: number | null;
  discNo?: number | null;
  genre?: string[];
  year?: number | null;
  replayGainDb?: number | null;
  estimatedGainDb?: number | null;
  leadInSeconds?: number;
  trailOutSeconds?: number;
  accentColor?: string | null;
  serverFilePath?: string | null;
  tidalId?: string | null;
  streamUrl?: string | null;
  downloadState?: 'downloading' | 'streaming' | 'stream-only' | 'ready' | 'error';
  embeddedLyrics?: string | null;
}

export interface TidalSearchTrack {
  id: string;
  title: string;
  version: string | null;
  fullTitle: string;
  artist: string;
  album: string;
  albumId?: string | null;
  trackNo?: number | null;
  discNo?: number | null;
  duration: number;
  explicit: boolean;
  audioQuality: string;
  coverUrl: string | null;
  coverUrlLarge: string | null;
  tidalUrl: string;
  localPath: string | null;
  downloadStatus: 'downloading' | 'streaming' | 'ready' | 'error' | null;
}

export interface TidarrConfig {
  tidarrUrl: string;
  tidarrDataDir: string;
  musicDir: string;
  apiKey?: string;
  quality: TidarrQuality;
  instantStream: boolean;
  autoDownload: boolean;
  hasApiKey?: boolean;
  apiKeySource?: 'custom' | 'auto' | 'none';
}

export interface TidalDownloadJob {
  jobId: string;
  tidalId: string;
  title: string;
  artist: string;
  mode: 'play' | 'queue' | 'play-next' | 'download-only';
  status: 'downloading' | 'streaming' | 'ready' | 'error';
  streamUrl: string | null;
  localPath: string | null;
  startedAt: number;
  finishedAt?: number | null;
  error?: string | null;
  audioUrl?: string | null;
  trackMeta?: LocalTrackMeta | null;
}

export interface TidarrStatus {
  online: boolean;
  tidarrUrl: string;
  tidarrDataDir: string;
  musicDir: string;
  quality: TidarrQuality;
  instantStream: boolean;
  autoDownload: boolean;
  hasApiKey: boolean;
  apiKeySource: 'custom' | 'auto' | 'none';
  countryCode: string | null;
  version: string | null;
  error: string | null;
  localFileCount: number;
  activeJobs: TidalDownloadJob[];
}

export interface LocalTrackMeta {
  fileName: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  format: string;
  codec: string;
  sampleRate: number;
  bitsPerSample: number | null;
  bitrate: number | null;
  channels: number;
  lossless: boolean;
  fileSize: number;
  trackNo: number | null;
  discNo: number | null;
  genre?: string[];
  year?: number | null;
  replayGainDb: number | null;
  serverFilePath: string;
  hasCover: boolean;
}

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface QueueItem {
  uid: string;
  trackId: string;
  isAutoplay?: boolean;
  reason?: string;
  isNewDiscovery?: boolean;
}

export interface RecommendedTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  coverUrl: string | null;
  coverUrlLarge: string | null;
  audioQuality: string;
  explicit: boolean;
  tidalId: string | null;
  localPath: string | null;
  genre: string[];
  reason: string;
  isNewDiscovery: boolean;
  score: number;
}

export interface ListeningEventPayload {
  title: string;
  artist: string;
  album?: string;
  genre?: string[];
  duration?: number;
  listenedSeconds?: number;
  completionRatio?: number;
  source: 'manual' | 'autoplay' | 'queue';
  action: 'play' | 'complete' | 'skip' | 'queue' | 'remove-auto';
  previousArtist?: string | null;
  previousTitle?: string | null;
}

export type TimePeriodKey = 'morning' | 'afternoon' | 'evening' | 'night';

export interface TasteProfileSummary {
  totalListens: number;
  totalSkips: number;
  completionRate: number;
  libraryAnalyzedCount: number;
  peakPeriod: TimePeriodKey;
  vibeSummary: string;
  topGenres: Array<{ name: string; score: number; pct: number }>;
  topArtists: Array<{ name: string; score: number; listens: number; pct: number }>;
  timeBuckets: Record<TimePeriodKey, { listens: number; topGenres: string[]; topArtists: string[] }>;
  topTransitions: Array<{ from: string; to: string; count: number }>;
}

export interface CrossfadeState {
  active: boolean;
  progress: number;
  outgoingTrackId: string | null;
  incomingTrackId: string | null;
  outgoingDeck: DeckId;
  incomingDeck: DeckId;
  duration: number;
}

export interface VuLevels {
  left: number;
  right: number;
}

export interface EngineSnapshot {
  isPlaying: boolean;
  isLoading: boolean;
  currentTrackId: string | null;
  currentTime: number;
  duration: number;
  activeDeck: DeckId;
  crossfade: CrossfadeState;
  vu: VuLevels;
  audioContextSampleRate: number | null;
  audioContextState: AudioContextState | 'uninitialized';
  isGaplessArmed: boolean;
  activeGainDb: number;
  eqEnabled: boolean;
  eqEffectivePreampDb: number;
  outputDeviceId: string;
}

export interface PersistedSettings {
  volume: number;
  muted: boolean;
  crossfadeEnabled: boolean;
  crossfadeDuration: number;
  crossfadeCurve: CrossfadeCurve;
  shuffle: boolean;
  repeat: RepeatMode;
  queue: QueueItem[];
  currentQueueUid: string | null;
  activeView: string;
  silenceAwareCrossfade: boolean;
  autoGaplessAlbum: boolean;
  autoGaplessUserToggled?: boolean;
  replayGainEnabled: boolean;
  eqEnabled: boolean;
  eqGains: number[];
  eqBands?: EqBand[];
  eqPreampDb?: number;
  eqAutoPreamp?: boolean;
  eqMode?: EqMode;
  eqActiveProfileId?: string | null;
  eqAutoSwitchGenre?: boolean;
  favoriteTrackKeys?: string[];
  coverAccentEnabled: boolean;
  outputDeviceId: string;
  autoplayEnabled?: boolean;
  discoveryMode?: DiscoveryMode;
}

export interface ToastItem {
  id: string;
  message: string;
  tone?: 'info' | 'warn' | 'error';
  actionLabel?: string;
  onAction?: () => void;
}

export interface UpnpDevice {
  udn: string;
  friendlyName: string;
  manufacturer: string;
  modelName: string;
  host: string;
  location: string;
  hasRenderingControl: boolean;
  hiResCapable: boolean;
  formats: string[];
  manual: boolean;
  lastSeen: number;
}

export type UpnpCastMode = 'live-mix' | 'direct-file';

export interface UpnpState {
  connected: boolean;
  mode?: UpnpCastMode;
  activeUdn: string | null;
  deviceName: string | null;
  deviceModel: string | null;
  transportState: string;
  currentTrackId: string | null;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  gaplessArmed: boolean;
  streamFormat: string | null;
  mediaBaseUrl: string;
  error: string | null;
}

export interface UpnpTrackPayload {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  format: string;
  sampleRate: number;
  bitsPerSample: number | null;
  bitrate: number | null;
  channels: number;
  fileSize: number;
  artworkUrl: string | null;
  serverFilePath?: string | null;
  tidalId?: string | null;
}

export interface ArtistOpenRequest {
  name: string;
  artistId?: string | null;
  trackTitle?: string | null;
  tidalId?: string | null;
}

export interface ArtistAlbumSummary {
  id: string;
  title: string;
  year: string | null;
  type: 'ALBUM' | 'EP' | 'SINGLE';
  coverUrl: string | null;
  coverUrlLarge: string | null;
  audioQuality: string;
  numberOfTracks: number;
}

export interface SimilarArtistSummary {
  id: string | null;
  name: string;
  pictureUrl: string | null;
  source: 'tidal' | 'ytm';
}

export interface ArtistPageData {
  id: string | null;
  name: string;
  pictureUrl: string | null;
  bio: string | null;
  online: boolean;
  topTracks: TidalSearchTrack[];
  localTracks: TidalSearchTrack[];
  albums: ArtistAlbumSummary[];
  similarArtists: SimilarArtistSummary[];
}
