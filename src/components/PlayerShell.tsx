import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  Cast,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Download,
  FolderDown,
  FolderPlus,
  Heart,
  Home,
  Library,
  ListEnd,
  ListMusic,
  ListStart,
  Loader2,
  Menu,
  Mic2,
  Moon,
  Music2,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  Settings2,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { buildLocalCoverUrl, getTidalAlbumTracks, searchTidal } from '../api/tidal';
import { fetchForYouMix } from '../api/recommend';
import type {
  ArtistOpenRequest,
  CrossfadeCurve,
  DiscoveryMode,
  EngineSnapshot,
  EqBand,
  EqMode,
  EqProfile,
  Playlist,
  QueueItem,
  RecommendedTrack,
  RepeatMode,
  TidalDownloadJob,
  TidalSearchTrack,
  TidarrConfig,
  TidarrQuality,
  TidarrStatus,
  Track,
  UpnpState,
} from '../types/audio';
import { formatSampleRate, formatTime, formatTotalDuration } from '../utils/format';
import type { NowPlayingTab } from './NowPlayingOverlay';
import { QueuePanel } from './QueuePanel';
import { ArtistLinks } from './ArtistLinks';

const EqDrawer = lazy(() =>
  import('./EqDrawer').then((m) => ({ default: m.EqDrawer }))
);
const NowPlayingOverlay = lazy(() =>
  import('./NowPlayingOverlay').then((m) => ({ default: m.NowPlayingOverlay }))
);
const ArtistPage = lazy(() =>
  import('./ArtistPage').then((m) => ({ default: m.ArtistPage }))
);

const RECENT_SEARCHES_KEY = 'onda-ytm-recent-searches';
const MAX_RECENT_SEARCHES = 8;

const QUALITY_OPTIONS: Array<{ value: TidarrQuality; label: string }> = [
  { value: 'max', label: 'Max 24-bit' },
  { value: 'high', label: 'High FLAC' },
  { value: 'normal', label: 'Normal' },
];

type HomeFilterChip = 'all' | 'lossless' | 'hires';
type SearchFilterChip = 'all' | 'hires' | 'flac';

interface UnifiedAlbumCard {
  key: string;
  album: string;
  albumId: string | null;
  artist: string;
  coverUrl: string | null;
  trackCount: number;
  libraryTrackIds: string[];
  tidalTracks: TidalSearchTrack[];
}

export interface PlayerShellProps {
  tracks: Track[];
  playlists: Playlist[];
  tracksById: Map<string, Track>;
  currentTrack: Track | null;
  outgoingTrack: Track | null;
  incomingTrack: Track | null;
  snapshot: EngineSnapshot;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  crossfadeEnabled: boolean;
  crossfadeDuration: number;
  crossfadeCurve: CrossfadeCurve;
  eqOpen: boolean;
  eqEnabled: boolean;
  eqBands: EqBand[];
  eqPreampDb: number;
  eqAutoPreamp: boolean;
  eqMode: EqMode;
  eqProfiles: EqProfile[];
  eqActiveProfileId: string | null;
  eqAutoSwitchGenre: boolean;
  getEqFrequencyResponse: (freqHz: Float32Array<ArrayBuffer>) => {
    filterDb: Float32Array;
    totalDb: Float32Array;
    effectivePreampDb: number;
  } | null;
  isCurrentFavorite: boolean;
  onToggleFavoriteCurrent: () => void;
  coverAccentEnabled: boolean;
  upnpState: UpnpState | null;
  queue: QueueItem[];
  currentQueueUid: string | null;
  tidarrStatus: TidarrStatus | null;
  tidalJobs: Record<string, TidalDownloadJob>;
  isImportingFolder: boolean;
  theme: 'dark' | 'light';
  focusSearchTick: number;
  onToggleTheme: () => void;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (timeSeconds: number) => void;
  onVolumeChange: (val: number) => void;
  onToggleMute: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleCrossfade: () => void;
  onCrossfadeDurationChange: (val: number) => void;
  onCrossfadeCurveChange: (curve: CrossfadeCurve) => void;
  onToggleEqDrawer: () => void;
  onToggleEqEnabled: () => void;
  onChangeEqMode: (mode: EqMode) => void;
  onChangeEqBand: (index: number, patch: Partial<EqBand>) => void;
  onChangeEqPreamp: (db: number) => void;
  onToggleAutoPreamp: () => void;
  onSelectEqProfile: (id: string) => void;
  onSaveEqProfile: (name: string, genreTags: string[], overwriteId?: string) => void;
  onDeleteEqProfile: (id: string) => void;
  onToggleAutoSwitchGenre: () => void;
  onResetEq: () => void;
  onPlayTrack: (trackId: string, contextTracks: Track[]) => void;
  onPlaySingleTrack: (trackId: string, contextTracks?: Track[]) => void;
  onPlayRecommended: (rec: RecommendedTrack, mode: 'play' | 'queue' | 'play-next') => void;
  onPlayAll: (list: Track[], opts?: { isAlbum?: boolean; label?: string }) => void;
  onQueueAll: (list: Track[]) => void;
  onPlayNextMany: (trackIds: string[]) => void;
  onAddToQueueMany: (trackIds: string[]) => void;
  onCreatePlaylist: (name: string) => void;
  onRenamePlaylist: (id: string, name: string) => void;
  onDeletePlaylist: (id: string) => void;
  onImportPlaylist: () => void;
  onChooseFiles: () => void;
  onDropFilesOnPlaylist: (playlistId: string, dt: DataTransfer) => void;
  onDropTracksOnPlaylist: (playlistId: string, trackIds: string[]) => void;
  onDropFilesOnStage: (dt: DataTransfer) => void;
  onJumpToQueueItem: (uid: string) => void;
  onRemoveQueueItem: (uid: string) => void;
  onReorderQueue: (fromUid: string, toIndex: number) => void;
  onDropFilesAtIndex: (dt: DataTransfer, index: number) => void;
  onDropTracksAtIndex: (trackIds: string[], index: number) => void;
  onClearQueue: () => void;
  onSaveQueueAsPlaylist: (name: string) => void;
  autoplayEnabled: boolean;
  autoplayPausedForAlbum?: boolean;
  discoveryMode: DiscoveryMode;
  isLoadingAutoplay: boolean;
  onToggleAutoplay: () => void;
  onCycleDiscoveryMode: () => void;
  onRefreshAutoplay: () => void;
  onPromoteAutoplayItem: (uid: string) => void;
  onOpenTasteModal: () => void;
  activeArtist: ArtistOpenRequest | null;
  canArtistGoBack: boolean;
  onOpenArtist: (req: ArtistOpenRequest) => void;
  onArtistBack: () => void;
  onClearArtist: () => void;
  onPlayTidalList: (
    tracks: TidalSearchTrack[],
    opts?: { shuffle?: boolean; radio?: boolean; label?: string; isAlbum?: boolean }
  ) => void;
  onRefreshTidarrStatus: () => Promise<void>;
  onSaveTidarrConfig: (patch: Partial<TidarrConfig>) => Promise<void>;
  onToggleAutoDownload: () => void;
  onTidalAction: (track: TidalSearchTrack, mode: 'play' | 'queue' | 'play-next') => void;
  onManualDownload: (track: TidalSearchTrack) => void;
  onImportFolder: () => void;
  onOpenSignalModal: () => void;
  onOpenUpnpModal: () => void;
  onDisconnectUpnp: () => void;
}

function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_RECENT_SEARCHES)
      : [];
  } catch {
    return [];
  }
}

function saveRecentSearches(items: string[]): void {
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(items.slice(0, MAX_RECENT_SEARCHES)));
  } catch {
    // ignore storage quota errors
  }
}

function libraryTrackToTidalShape(t: Track): TidalSearchTrack {
  const isHiRes =
    t.lossless && ((t.bitsPerSample && t.bitsPerSample > 16) || t.sampleRate > 48000);
  const coverUrl =
    t.artworkUrl || (t.serverFilePath ? buildLocalCoverUrl(t.serverFilePath) : null);
  return {
    id: t.tidalId || `lib:${t.id}`,
    title: t.title,
    version: null,
    fullTitle: t.title,
    artist: t.artist,
    album: t.album,
    albumId: null,
    trackNo: t.trackNo ?? null,
    discNo: t.discNo ?? null,
    duration: t.duration,
    explicit: false,
    audioQuality: isHiRes ? 'HI_RES_LOSSLESS' : t.lossless ? 'LOSSLESS' : 'HIGH',
    coverUrl,
    coverUrlLarge: coverUrl,
    tidalUrl: t.tidalId ? `https://tidal.com/browse/track/${t.tidalId}` : '',
    localPath: t.serverFilePath || null,
    downloadStatus: t.serverFilePath || t.storageMode !== 'memory' ? 'ready' : null,
  };
}

const CoverImage: React.FC<{ src: string | null; iconSize?: number }> = ({
  src,
  iconSize = 18,
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return <Music2 size={iconSize} strokeWidth={1.6} />;
  }

  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
};

export const PlayerShell: React.FC<PlayerShellProps> = ({
  tracks,
  playlists,
  tracksById,
  currentTrack,
  outgoingTrack,
  incomingTrack: _incomingTrack,
  snapshot,
  volume,
  muted,
  shuffle,
  repeat,
  crossfadeEnabled,
  crossfadeDuration,
  crossfadeCurve,
  eqOpen,
  eqEnabled,
  eqBands,
  eqPreampDb,
  eqAutoPreamp,
  eqMode,
  eqProfiles,
  eqActiveProfileId,
  eqAutoSwitchGenre,
  getEqFrequencyResponse,
  isCurrentFavorite,
  onToggleFavoriteCurrent,
  coverAccentEnabled,
  upnpState,
  queue,
  currentQueueUid,
  tidarrStatus,
  tidalJobs,
  isImportingFolder,
  theme,
  focusSearchTick,
  onToggleTheme,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onVolumeChange,
  onToggleMute,
  onToggleShuffle,
  onCycleRepeat,
  onToggleCrossfade,
  onCrossfadeDurationChange,
  onCrossfadeCurveChange,
  onToggleEqDrawer,
  onToggleEqEnabled,
  onChangeEqMode,
  onChangeEqBand,
  onChangeEqPreamp,
  onToggleAutoPreamp,
  onSelectEqProfile,
  onSaveEqProfile,
  onDeleteEqProfile,
  onToggleAutoSwitchGenre,
  onResetEq,
  onPlayTrack,
  onPlaySingleTrack,
  onPlayRecommended,
  onPlayAll,
  onQueueAll,
  onPlayNextMany,
  onAddToQueueMany,
  onCreatePlaylist,
  onRenamePlaylist,
  onDeletePlaylist,
  onImportPlaylist,
  onChooseFiles,
  onDropFilesOnPlaylist,
  onDropTracksOnPlaylist,
  onDropFilesOnStage,
  onJumpToQueueItem,
  onRemoveQueueItem,
  onReorderQueue,
  onDropFilesAtIndex,
  onDropTracksAtIndex,
  onClearQueue,
  onSaveQueueAsPlaylist,
  autoplayEnabled,
  autoplayPausedForAlbum = false,
  discoveryMode,
  isLoadingAutoplay,
  onToggleAutoplay,
  onCycleDiscoveryMode,
  onRefreshAutoplay,
  onPromoteAutoplayItem,
  onOpenTasteModal,
  activeArtist,
  canArtistGoBack,
  onOpenArtist,
  onArtistBack,
  onClearArtist,
  onPlayTidalList,
  onRefreshTidarrStatus,
  onSaveTidarrConfig,
  onToggleAutoDownload,
  onTidalAction,
  onManualDownload,
  onImportFolder,
  onOpenSignalModal,
  onOpenUpnpModal,
  onDisconnectUpnp,
}) => {
  const [ytmSection, setYtmSection] = useState<string>('home');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [nowPlayingTab, setNowPlayingTab] = useState<NowPlayingTab>('lyrics');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [xfadeOpen, setXfadeOpen] = useState(false);

  useEffect(() => {
    if (!currentTrack && nowPlayingOpen) {
      setNowPlayingOpen(false);
    }
  }, [currentTrack, nowPlayingOpen]);

  // Search state
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'local'>('all');
  const [searchChip, setSearchChip] = useState<SearchFilterChip>('all');
  const [results, setResults] = useState<TidalSearchTrack[]>([]);
  const [resultSource, setResultSource] = useState<'tidal' | 'local'>('tidal');
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => loadRecentSearches());

  // Home discovery state
  const [localDiskTracks, setLocalDiskTracks] = useState<TidalSearchTrack[]>([]);
  const [homeChip, setHomeChip] = useState<HomeFilterChip>('all');
  const [collectionFilter, setCollectionFilter] = useState('');
  const [forYouTracks, setForYouTracks] = useState<RecommendedTrack[]>([]);
  const [forYouSummary, setForYouSummary] = useState('');
  const [forYouLoading, setForYouLoading] = useState(false);

  // Playlist creation/editing state
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [editingPlaylistId, setEditingPlaylistId] = useState<string | null>(null);
  const [editPlaylistName, setEditPlaylistName] = useState('');
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // Tidarr settings form state
  const [savingConfig, setSavingConfig] = useState(false);
  const [formUrl, setFormUrl] = useState('');
  const [formMusicDir, setFormMusicDir] = useState('');
  const [formDataDir, setFormDataDir] = useState('');
  const [formApiKey, setFormApiKey] = useState('');
  const [formQuality, setFormQuality] = useState<TidarrQuality>('max');
  const [formInstantStream, setFormInstantStream] = useState(true);
  const [formAutoDownload, setFormAutoDownload] = useState(false);

  // Scrub bar hover state
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const [scrubHoverRatio, setScrubHoverRatio] = useState<number | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchShellRef = useRef<HTMLDivElement | null>(null);
  const xfadePopoverRef = useRef<HTMLDivElement | null>(null);
  const xfadeBtnRef = useRef<HTMLButtonElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const prevFocusTickRef = useRef<number>(focusSearchTick);

  useEffect(() => {
    if (!xfadeOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        xfadePopoverRef.current?.contains(target) ||
        xfadeBtnRef.current?.contains(target)
      ) {
        return;
      }
      setXfadeOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setXfadeOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [xfadeOpen]);

  // Load local disk tracks for Home discovery on mount & when localFileCount changes
  useEffect(() => {
    const controller = new AbortController();
    void searchTidal('', 'local', controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setLocalDiskTracks(res.tracks);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [tidarrStatus?.localFileCount]);

  const loadForYou = useCallback(
    async (refresh = false) => {
      setForYouLoading(true);
      try {
        const res = await fetchForYouMix({ refresh, discoveryMode });
        setForYouTracks(res.recommendations);
        if (res.vibeSummary) setForYouSummary(res.vibeSummary);
      } catch {
        // Non-fatal; home still shows Quick picks & Albums
      } finally {
        setForYouLoading(false);
      }
    },
    [discoveryMode]
  );

  useEffect(() => {
    void loadForYou(false);
  }, [loadForYou]);

  // Sync Tidarr settings form
  useEffect(() => {
    if (!tidarrStatus) return;
    setFormUrl(tidarrStatus.tidarrUrl);
    setFormMusicDir(tidarrStatus.musicDir);
    setFormDataDir(tidarrStatus.tidarrDataDir);
    setFormQuality(tidarrStatus.quality);
    setFormInstantStream(tidarrStatus.instantStream);
    setFormAutoDownload(Boolean(tidarrStatus.autoDownload));
  }, [
    tidarrStatus?.tidarrUrl,
    tidarrStatus?.musicDir,
    tidarrStatus?.tidarrDataDir,
    tidarrStatus?.quality,
    tidarrStatus?.instantStream,
    tidarrStatus?.autoDownload,
  ]);

  // Focus search input when Ctrl+K triggers from App.tsx
  useEffect(() => {
    if (focusSearchTick !== prevFocusTickRef.current) {
      prevFocusTickRef.current = focusSearchTick;
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [focusSearchTick]);

  // Local keyboard shortcuts: '/' to focus search, Escape to close dropdowns/drawers
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (e.key === 'Escape') {
        if (searchFocused) {
          setSearchFocused(false);
          searchInputRef.current?.blur();
        } else if (settingsOpen) {
          setSettingsOpen(false);
        } else if (queueDrawerOpen) {
          setQueueDrawerOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchFocused, settingsOpen, queueDrawerOpen]);

  // Close recent searches popover on outside click
  useEffect(() => {
    if (!searchFocused) return;
    const onMouseDown = (e: MouseEvent) => {
      if (searchShellRef.current && !searchShellRef.current.contains(e.target as Node)) {
        setSearchFocused(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [searchFocused]);

  const recordRecentSearch = useCallback((term: string) => {
    const clean = term.trim();
    if (clean.length < 2) return;
    setRecentSearches((prev) => {
      const next = [clean, ...prev.filter((item) => item.toLowerCase() !== clean.toLowerCase())].slice(
        0,
        MAX_RECENT_SEARCHES
      );
      saveRecentSearches(next);
      return next;
    });
  }, []);

  const removeRecentSearch = useCallback((term: string) => {
    setRecentSearches((prev) => {
      const next = prev.filter((item) => item !== term);
      saveRecentSearches(next);
      return next;
    });
  }, []);

  const clearAllRecentSearches = useCallback(() => {
    setRecentSearches([]);
    saveRecentSearches([]);
  }, []);

  const executeSearch = useCallback(async (q: string, mode: 'all' | 'local') => {
    abortRef.current?.abort();
    const trimmed = q.trim();
    if (mode === 'all' && !trimmed) {
      setResults([]);
      setSearchError(null);
      setHasSearched(false);
      setIsSearching(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsSearching(true);
    setSearchError(null);

    try {
      const data = await searchTidal(trimmed, mode, controller.signal);
      if (controller.signal.aborted) return;
      setResults(data.tracks);
      setResultSource(data.source);
      setSearchError(data.error || null);
      setHasSearched(true);
    } catch (err) {
      if (controller.signal.aborted) return;
      setSearchError(err instanceof Error ? err.message : 'Search failed.');
      setHasSearched(true);
    } finally {
      if (!controller.signal.aborted) setIsSearching(false);
    }
  }, []);

  // Debounced live search
  useEffect(() => {
    const delay = scope === 'local' ? 100 : 250;
    const timer = window.setTimeout(() => {
      void executeSearch(query, scope);
    }, delay);
    return () => clearTimeout(timer);
  }, [query, scope, executeSearch]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const runImmediateSearch = useCallback((term: string, nextScope?: 'all' | 'local') => {
    onClearArtist();
    setQuery(term);
    if (nextScope) setScope(nextScope);
    setSearchFocused(false);
    if (term.trim()) {
      setYtmSection('search');
      recordRecentSearch(term);
    }
  }, [onClearArtist, recordRecentSearch]);

  const handleSearchInputChange = (val: string) => {
    if (activeArtist) onClearArtist();
    setQuery(val);
    if (val.trim()) {
      setYtmSection('search');
    } else if (ytmSection === 'search') {
      setYtmSection('home');
    }
  };

  // Merge matching library tracks when searching On disk or offline
  const mergedSearchResults = useMemo(() => {
    const base = [...results];
    const trimmed = query.trim().toLowerCase();
    if (scope === 'local' || resultSource === 'local') {
      const seenPaths = new Set(base.map((t) => (t.localPath || '').toLowerCase()).filter(Boolean));
      const seenTitles = new Set(
        base.map((t) => `${t.title.toLowerCase()}::${t.artist.toLowerCase()}`)
      );
      for (const lt of tracks) {
        const match =
          !trimmed ||
          lt.title.toLowerCase().includes(trimmed) ||
          lt.artist.toLowerCase().includes(trimmed) ||
          lt.album.toLowerCase().includes(trimmed);
        if (!match) continue;
        const pKey = (lt.serverFilePath || '').toLowerCase();
        const tKey = `${lt.title.toLowerCase()}::${lt.artist.toLowerCase()}`;
        if ((pKey && seenPaths.has(pKey)) || seenTitles.has(tKey)) continue;
        base.unshift(libraryTrackToTidalShape(lt));
        if (pKey) seenPaths.add(pKey);
        seenTitles.add(tKey);
      }
    }
    if (searchChip === 'hires') {
      return base.filter((t) => t.audioQuality === 'HI_RES_LOSSLESS');
    }
    if (searchChip === 'flac') {
      return base.filter(
        (t) => t.audioQuality === 'LOSSLESS' || t.audioQuality === 'HI_RES_LOSSLESS'
      );
    }
    return base;
  }, [results, query, scope, resultSource, tracks, searchChip]);

  // Helper to play a Tidal/disk track and record recent query
  const handleTidalPlay = useCallback(
    (track: TidalSearchTrack, mode: 'play' | 'queue' | 'play-next') => {
      if (query.trim()) recordRecentSearch(query);
      if (track.id.startsWith('lib:')) {
        const libId = track.id.slice(4);
        if (mode === 'play') {
          onPlayTrack(libId, tracks);
        } else if (mode === 'play-next') {
          onPlayNextMany([libId]);
        } else {
          onAddToQueueMany([libId]);
        }
        return;
      }
      onTidalAction(track, mode);
    },
    [query, recordRecentSearch, tracks, onPlayTrack, onPlayNextMany, onAddToQueueMany, onTidalAction]
  );

  // Unified discovery pool for Home Quick Picks & Albums
  const homePool = useMemo(() => {
    const items: Array<{ key: string; libTrack: Track | null; tidalTrack: TidalSearchTrack }> = [];
    const seenPaths = new Set<string>();
    const seenKeys = new Set<string>();

    for (const t of tracks) {
      const pKey = (t.serverFilePath || '').toLowerCase();
      const tKey = `${t.title.toLowerCase()}::${t.artist.toLowerCase()}`;
      if (pKey) seenPaths.add(pKey);
      seenKeys.add(tKey);
      items.push({ key: `lib:${t.id}`, libTrack: t, tidalTrack: libraryTrackToTidalShape(t) });
    }

    for (const dt of localDiskTracks) {
      const pKey = (dt.localPath || '').toLowerCase();
      const tKey = `${dt.title.toLowerCase()}::${dt.artist.toLowerCase()}`;
      if ((pKey && seenPaths.has(pKey)) || seenKeys.has(tKey)) continue;
      if (pKey) seenPaths.add(pKey);
      seenKeys.add(tKey);
      items.push({ key: `disk:${dt.id}`, libTrack: null, tidalTrack: dt });
    }
    return items;
  }, [tracks, localDiskTracks]);

  const topArtists = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of homePool) {
      const raw = item.tidalTrack.artist.split(',')[0]?.trim();
      if (!raw || raw.toLowerCase() === 'unknown artist') continue;
      counts.set(raw, (counts.get(raw) || 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name]) => name);
  }, [homePool]);

  const quickPicks = useMemo(() => {
    const filtered = homePool.filter(({ tidalTrack, libTrack }) => {
      if (homeChip === 'hires') {
        return (
          tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ||
          Boolean(libTrack && libTrack.lossless && ((libTrack.bitsPerSample && libTrack.bitsPerSample > 16) || libTrack.sampleRate > 48000))
        );
      }
      if (homeChip === 'lossless') {
        return (
          tidalTrack.audioQuality === 'LOSSLESS' ||
          tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ||
          Boolean(libTrack?.lossless)
        );
      }
      return true;
    });
    return filtered.slice(0, 16);
  }, [homePool, homeChip]);

  const buildAlbumShelf = useCallback(
    (source: TidalSearchTrack[], libLookup?: Map<string, Track>): UnifiedAlbumCard[] => {
      const map = new Map<string, UnifiedAlbumCard>();
      for (const t of source) {
        const albumName = t.album?.trim();
        if (!albumName || albumName.toLowerCase() === 'unknown album') continue;
        const key = `${albumName.toLowerCase()}::${t.artist.split(',')[0]?.trim().toLowerCase() || ''}`;
        let card = map.get(key);
        if (!card) {
          card = {
            key,
            album: albumName,
            albumId: t.albumId || null,
            artist: t.artist.split(',')[0]?.trim() || t.artist,
            coverUrl: t.coverUrlLarge || t.coverUrl,
            trackCount: 0,
            libraryTrackIds: [],
            tidalTracks: [],
          };
          map.set(key, card);
        }
        if (!card.albumId && t.albumId) {
          card.albumId = t.albumId;
        }
        card.trackCount += 1;
        if (!card.coverUrl && (t.coverUrlLarge || t.coverUrl)) {
          card.coverUrl = t.coverUrlLarge || t.coverUrl;
        }
        card.tidalTracks.push(t);
        if (t.id.startsWith('lib:') && libLookup) {
          card.libraryTrackIds.push(t.id.slice(4));
        }
      }
      return Array.from(map.values()).slice(0, 14);
    },
    []
  );

  const homeAlbums = useMemo(
    () => buildAlbumShelf(homePool.map((p) => p.tidalTrack), tracksById),
    [homePool, buildAlbumShelf, tracksById]
  );

  const searchResultAlbums = useMemo(
    () => buildAlbumShelf(mergedSearchResults, tracksById),
    [mergedSearchResults, buildAlbumShelf, tracksById]
  );

  const visibleJobs = useMemo(() => {
    const now = Date.now();
    return Object.values(tidalJobs)
      .filter((j) => {
        if (j.status === 'downloading' || j.status === 'streaming') return true;
        if (j.finishedAt && now - j.finishedAt < 25_000) return true;
        return false;
      })
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 5);
  }, [tidalJobs]);

  const activePlaylist = useMemo(
    () =>
      ytmSection === 'home' || ytmSection === 'search' || ytmSection === 'library'
        ? null
        : playlists.find((p) => p.id === ytmSection) || null,
    [ytmSection, playlists]
  );

  const collectionTracks = useMemo(() => {
    const base = activePlaylist
      ? activePlaylist.trackIds
          .map((id) => tracksById.get(id))
          .filter((t): t is Track => Boolean(t))
      : tracks;
    const f = collectionFilter.trim().toLowerCase();
    if (!f) return base;
    return base.filter(
      (t) =>
        t.title.toLowerCase().includes(f) ||
        t.artist.toLowerCase().includes(f) ||
        t.album.toLowerCase().includes(f)
    );
  }, [activePlaylist, tracks, tracksById, collectionFilter]);

  const collectionDuration = useMemo(
    () => collectionTracks.reduce((sum, t) => sum + (t.duration || 0), 0),
    [collectionTracks]
  );

  const collectionCovers = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of collectionTracks) {
      if (t.artworkUrl && !seen.has(t.artworkUrl)) {
        seen.add(t.artworkUrl);
        out.push(t.artworkUrl);
        if (out.length === 4) break;
      }
    }
    return out;
  }, [collectionTracks]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const patch: Partial<TidarrConfig> = {
        tidarrUrl: formUrl.trim(),
        musicDir: formMusicDir.trim(),
        tidarrDataDir: formDataDir.trim(),
        quality: formQuality,
        instantStream: formInstantStream,
        autoDownload: formAutoDownload,
      };
      if (formApiKey.trim()) patch.apiKey = formApiKey.trim();
      await onSaveTidarrConfig(patch);
      setFormApiKey('');
      setSettingsOpen(false);
    } finally {
      setSavingConfig(false);
    }
  };

  const handlePlaylistDragOver = (e: React.DragEvent, targetId: string) => {
    const types = Array.from(e.dataTransfer.types);
    if (
      types.includes('Files') ||
      types.includes('application/x-onda-track') ||
      types.includes('application/x-onda-tracks') ||
      types.includes('application/x-onda-queue-item')
    ) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = types.includes('Files') ? 'copy' : 'link';
      setDragOverId(targetId);
    }
  };

  const handlePlaylistDrop = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverId(null);

    const multiRaw = e.dataTransfer.getData('application/x-onda-tracks');
    if (multiRaw) {
      try {
        const parsed = JSON.parse(multiRaw) as string[];
        if (Array.isArray(parsed) && parsed.length > 0 && targetId !== 'library') {
          onDropTracksOnPlaylist(targetId, parsed);
          return;
        }
      } catch {
        // ignore invalid payload
      }
    }

    const trackId = e.dataTransfer.getData('application/x-onda-track');
    if (trackId && targetId !== 'library') {
      onDropTracksOnPlaylist(targetId, [trackId]);
      return;
    }

    const queueRaw = e.dataTransfer.getData('application/x-onda-queue-item');
    if (queueRaw) {
      try {
        const parsed = JSON.parse(queueRaw) as { trackId?: string };
        if (parsed.trackId && targetId !== 'library') {
          onDropTracksOnPlaylist(targetId, [parsed.trackId]);
        }
      } catch {
        // ignore invalid payload
      }
      return;
    }

    if (e.dataTransfer.files?.length || e.dataTransfer.items?.length) {
      onDropFilesOnPlaylist(targetId === 'library' ? 'all' : targetId, e.dataTransfer);
    }
  };

  const handlePlayAlbumCard = async (card: UnifiedAlbumCard) => {
    if (card.albumId && tidarrStatus?.online) {
      const fullTracks = await getTidalAlbumTracks(card.albumId).catch(() => []);
      if (fullTracks.length > 0) {
        onPlayTidalList(fullTracks, { label: card.album, isAlbum: true });
        return;
      }
    }
    if (card.libraryTrackIds.length === card.tidalTracks.length && card.libraryTrackIds.length > 0) {
      const albumTracks = card.libraryTrackIds
        .map((id) => tracksById.get(id))
        .filter((t): t is Track => Boolean(t))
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
      if (albumTracks.length > 0) {
        onPlayAll(albumTracks, { isAlbum: true, label: card.album });
        return;
      }
    }
    const sorted = card.tidalTracks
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
    if (sorted.length > 0) {
      onPlayTidalList(sorted, { label: card.album, isAlbum: true });
    }
  };

  const renderQualityChip = (q: string) => {
    if (q === 'HI_RES_LOSSLESS') return <span className="tidal-badge hires mono-num">HI-RES</span>;
    if (q === 'LOSSLESS') return <span className="tidal-badge lossless mono-num">FLAC</span>;
    return <span className="tidal-badge std mono-num">{q || 'HIGH'}</span>;
  };

  const isTrackPlayingNow = (t: TidalSearchTrack): boolean => {
    if (!currentTrack) return false;
    if (t.id.startsWith('lib:') && t.id.slice(4) === currentTrack.id) return true;
    if (currentTrack.tidalId && currentTrack.tidalId === t.id) return true;
    if (t.localPath && currentTrack.serverFilePath && t.localPath === currentTrack.serverFilePath) return true;
    return false;
  };

  const isOnline = tidarrStatus?.online === true;
  const displayDuration = snapshot.duration > 0 ? snapshot.duration : currentTrack?.duration || 0;
  const progressRatio =
    displayDuration > 0 ? Math.min(1, Math.max(0, snapshot.currentTime / displayDuration)) : 0;
  const ambientColor =
    coverAccentEnabled && currentTrack?.accentColor ? currentTrack.accentColor : undefined;

  const isSearchView = ytmSection === 'search' || query.trim().length > 0;
  const isCollectionView = !isSearchView && (ytmSection === 'library' || activePlaylist !== null);
  const topResult = isSearchView && mergedSearchResults.length > 0 ? mergedSearchResults[0] : null;
  const songRows = isSearchView ? mergedSearchResults : [];

  const getScrubRatio = (clientX: number) => {
    const el = scrubRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };

  const renderTidalRow = (track: TidalSearchTrack) => {
    const job = tidalJobs[track.id];
    const liveStatus = track.localPath
      ? 'ready'
      : job?.status || track.downloadStatus || null;
    const isCurrent = isTrackPlayingNow(track);
    const isLib = track.id.startsWith('lib:');

    return (
      <div
        key={track.id}
        className={`ytm-song-row ${isCurrent ? 'playing' : ''}`}
        onDoubleClick={() => handleTidalPlay(track, 'play')}
      >
        <button
          type="button"
          className="ytm-cover-wrap"
          aria-label={`Play ${track.fullTitle}`}
          onClick={() => (isCurrent ? onTogglePlay() : handleTidalPlay(track, 'play'))}
        >
          <CoverImage src={track.coverUrl} iconSize={18} />
          <span className="ytm-cover-overlay">
            {isCurrent && snapshot.isPlaying ? (
              <span className="ytm-eq-bars" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            ) : (
              <Play size={18} fill="currentColor" />
            )}
          </span>
        </button>

        <div className="ytm-row-meta">
          <div className="ytm-row-title-line">
            <span className="ytm-row-title">{track.fullTitle}</span>
            {track.explicit && <span className="tidal-explicit">E</span>}
          </div>
          <div className="ytm-row-sub">
            <ArtistLinks
              artist={track.artist}
              trackTitle={track.title}
              tidalId={track.id.startsWith('lib:') ? null : track.id}
              onOpenArtist={onOpenArtist}
            />
          </div>
        </div>

        <span className="ytm-song-album">{track.album || '—'}</span>

        <div className="ytm-song-badges">
          {renderQualityChip(track.audioQuality)}
          {liveStatus === 'ready' && <span className="tidal-badge on-disk">On disk</span>}
          {liveStatus === 'streaming' && <span className="tidal-badge streaming">Streaming</span>}
          {liveStatus === 'downloading' && <span className="tidal-badge downloading">Saving</span>}
          {liveStatus === 'error' && <span className="tidal-badge error">Error</span>}
        </div>

        <div className="ytm-song-actions">
          {!isLib && liveStatus === 'ready' ? (
            <button
              type="button"
              className="ytm-row-action-btn downloaded"
              disabled
              title="Saved on disk"
              aria-label={`${track.fullTitle} is saved on disk`}
            >
              <CheckCircle2 size={15} />
            </button>
          ) : !isLib && (liveStatus === 'downloading' || liveStatus === 'streaming') ? (
            <button
              type="button"
              className="ytm-row-action-btn"
              disabled
              title="Downloading FLAC via Tidarr"
              aria-label={`Downloading ${track.fullTitle}`}
            >
              <Loader2 size={15} className="spin" />
            </button>
          ) : !isLib ? (
            <button
              type="button"
              className="ytm-row-action-btn"
              onClick={() => onManualDownload(track)}
              title="Download FLAC to PC via Tidarr"
              aria-label={`Download ${track.fullTitle}`}
            >
              <Download size={15} />
            </button>
          ) : null}
          <button
            type="button"
            className="ytm-row-action-btn"
            onClick={() => handleTidalPlay(track, 'play-next')}
            title="Play next"
            aria-label={`Play ${track.fullTitle} next`}
          >
            <ListStart size={15} />
          </button>
          <button
            type="button"
            className="ytm-row-action-btn"
            onClick={() => handleTidalPlay(track, 'queue')}
            title="Add to queue"
            aria-label={`Add ${track.fullTitle} to queue`}
          >
            <ListEnd size={15} />
          </button>
        </div>

        <span className="ytm-song-dur mono-num">
          {track.duration > 0 ? formatTime(track.duration) : '—'}
        </span>
      </div>
    );
  };

  return (
    <div
      className="ytm-shell"
      style={ambientColor ? ({ '--ytm-ambient': ambientColor } as React.CSSProperties) : undefined}
    >
      {/* ---------------- Top Search & Mode Bar ---------------- */}
      <header className="ytm-topbar">
        <div className="ytm-topbar-left">
          <button
            type="button"
            className="ytm-icon-btn"
            onClick={() => setRailCollapsed((c) => !c)}
            aria-label={railCollapsed ? 'Expand navigation' : 'Collapse navigation'}
            title={railCollapsed ? 'Expand navigation' : 'Collapse navigation'}
          >
            <Menu size={18} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="ytm-brand-btn"
            onClick={() => {
              onClearArtist();
              setQuery('');
              setYtmSection('home');
            }}
            title="Onda home"
          >
            <div className="brand-mark" aria-hidden="true">
              <span className="brand-wave-bar b1" />
              <span className="brand-wave-bar b2" />
              <span className="brand-wave-bar b3" />
              <span className="brand-wave-bar b4" />
            </div>
            <span className="brand-name">Onda</span>
          </button>
        </div>

        <div className="ytm-search-shell" ref={searchShellRef}>
          <div className="ytm-search-pill">
            <Search size={16} className="ytm-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="ytm-search-input"
              value={query}
              onFocus={() => setSearchFocused(true)}
              onChange={(e) => handleSearchInputChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const trimmed = query.trim();
                  if (trimmed) {
                    setYtmSection('search');
                    recordRecentSearch(trimmed);
                    setSearchFocused(false);
                  }
                  void executeSearch(query, scope);
                }
              }}
              placeholder={
                scope === 'local'
                  ? 'Search songs, artists, albums on disk…'
                  : 'Search songs, artists, albums, melodies…'
              }
              aria-label="Search melodies"
            />
            {isSearching && <Loader2 size={15} className="ytm-search-spinner spin" />}
            {query && (
              <button
                type="button"
                className="ytm-search-clear"
                onClick={() => {
                  setQuery('');
                  if (ytmSection === 'search') setYtmSection('home');
                  searchInputRef.current?.focus();
                }}
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
            <div className="ytm-scope-toggle" role="tablist" aria-label="Search source">
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'all'}
                className={`ytm-scope-btn ${scope === 'all' ? 'active' : ''}`}
                onClick={() => {
                  setScope('all');
                }}
              >
                Tidal
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'local'}
                className={`ytm-scope-btn ${scope === 'local' ? 'active' : ''}`}
                onClick={() => {
                  setScope('local');
                  setYtmSection('search');
                }}
              >
                On disk
              </button>
            </div>
          </div>

          {searchFocused && !query.trim() && recentSearches.length > 0 && (
            <div className="ytm-recent-popover" role="listbox" aria-label="Recent searches">
              <div className="ytm-recent-header">
                <span>Recent searches</span>
                <button
                  type="button"
                  className="ytm-recent-clear-all"
                  onClick={clearAllRecentSearches}
                >
                  Clear all
                </button>
              </div>
              {recentSearches.map((term) => (
                <div key={term} className="ytm-recent-row">
                  <button
                    type="button"
                    className="ytm-recent-select"
                    onClick={() => runImmediateSearch(term)}
                  >
                    <Clock size={14} className="ytm-recent-icon" />
                    <span>{term}</span>
                  </button>
                  <button
                    type="button"
                    className="ytm-row-action-btn"
                    onClick={() => removeRecentSearch(term)}
                    aria-label={`Remove ${term} from recent searches`}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="ytm-topbar-right">
          <button
            type="button"
            className="ytm-status-dot-btn"
            onClick={() => setSettingsOpen((o) => !o)}
            title="Tidarr connection & download settings"
          >
            <span className={`tidarr-led ${isOnline ? 'online' : 'offline'}`} aria-hidden="true" />
            <span>{isOnline ? 'Tidarr' : 'Local'}</span>
          </button>

          <button
            type="button"
            className="ytm-icon-btn"
            onClick={onOpenTasteModal}
            aria-label="Your taste profile"
            title="Your taste profile & Autoplay habits"
          >
            <Sparkles size={16} strokeWidth={1.85} />
          </button>

          <button
            type="button"
            className={`ytm-icon-btn ${settingsOpen ? 'active' : ''}`}
            onClick={() => setSettingsOpen((o) => !o)}
            aria-label="Tidarr settings"
            title="Tidarr settings"
          >
            <Settings2 size={17} strokeWidth={1.85} />
          </button>

          <button
            type="button"
            className="ytm-icon-btn"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
          >
            {theme === 'dark' ? <Sun size={17} strokeWidth={1.85} /> : <Moon size={17} strokeWidth={1.85} />}
          </button>
        </div>
      </header>

      {/* ---------------- Body: Left Rail + Scrollable Stage ---------------- */}
      <div className={`ytm-body ${railCollapsed ? 'rail-collapsed' : ''}`}>
        <aside className="ytm-rail" aria-label="Discover and library navigation">
          <button
            type="button"
            className={`ytm-rail-item ${!activeArtist && !isSearchView && ytmSection === 'home' ? 'active' : ''}`}
            onClick={() => {
              onClearArtist();
              setQuery('');
              setYtmSection('home');
            }}
          >
            <Home size={18} strokeWidth={1.85} />
            <span className="ytm-rail-label">Home</span>
          </button>

          <button
            type="button"
            className={`ytm-rail-item ${!activeArtist && isSearchView ? 'active' : ''}`}
            onClick={() => {
              onClearArtist();
              setYtmSection('search');
              searchInputRef.current?.focus();
            }}
          >
            <Compass size={18} strokeWidth={1.85} />
            <span className="ytm-rail-label">Search</span>
          </button>

          <button
            type="button"
            className={`ytm-rail-item ${!activeArtist && !isSearchView && ytmSection === 'library' ? 'active' : ''} ${dragOverId === 'library' ? 'drop-active' : ''}`}
            onClick={() => {
              onClearArtist();
              setQuery('');
              setCollectionFilter('');
              setYtmSection('library');
            }}
            onDragOver={(e) => handlePlaylistDragOver(e, 'library')}
            onDragLeave={() => setDragOverId((prev) => (prev === 'library' ? null : prev))}
            onDrop={(e) => handlePlaylistDrop(e, 'library')}
          >
            <Library size={18} strokeWidth={1.85} />
            <span className="ytm-rail-label">Library</span>
            {!railCollapsed && <span className="ytm-rail-count mono-num">{tracks.length}</span>}
          </button>

          {!railCollapsed && (
            <>
              <div className="ytm-rail-divider" />

              <button
                type="button"
                className="ytm-new-playlist-btn"
                onClick={() => {
                  setCreatingPlaylist(true);
                  setNewPlaylistName('');
                }}
              >
                <Plus size={15} strokeWidth={2.2} />
                <span>New playlist</span>
              </button>

              {creatingPlaylist && (
                <form
                  className="playlist-inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = newPlaylistName.trim();
                    if (trimmed) onCreatePlaylist(trimmed);
                    setCreatingPlaylist(false);
                    setNewPlaylistName('');
                  }}
                >
                  <input
                    autoFocus
                    type="text"
                    value={newPlaylistName}
                    onChange={(e) => setNewPlaylistName(e.target.value)}
                    onBlur={() => {
                      const trimmed = newPlaylistName.trim();
                      if (trimmed) onCreatePlaylist(trimmed);
                      setCreatingPlaylist(false);
                      setNewPlaylistName('');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setCreatingPlaylist(false);
                        setNewPlaylistName('');
                      }
                    }}
                    placeholder="Playlist name"
                    className="playlist-inline-input"
                    maxLength={48}
                  />
                </form>
              )}

              <div className="ytm-rail-section-head">
                <span>Playlists</span>
                <div className="ytm-rail-section-actions">
                  <button
                    type="button"
                    className="icon-btn-xs"
                    onClick={onImportPlaylist}
                    title="Import M3U8 or JSON playlist"
                    aria-label="Import playlist"
                  >
                    <Download size={12} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn-xs"
                    onClick={onChooseFiles}
                    title="Add audio files"
                    aria-label="Add audio files"
                  >
                    <FolderPlus size={12} />
                  </button>
                </div>
              </div>

              {playlists.map((pl) => {
                const isEditing = editingPlaylistId === pl.id;
                return (
                  <div
                    key={pl.id}
                    className={`ytm-playlist-row ${!isSearchView && ytmSection === pl.id ? 'active' : ''} ${dragOverId === pl.id ? 'drop-active' : ''}`}
                    onDragOver={(e) => handlePlaylistDragOver(e, pl.id)}
                    onDragLeave={() => setDragOverId((prev) => (prev === pl.id ? null : prev))}
                    onDrop={(e) => handlePlaylistDrop(e, pl.id)}
                  >
                    {isEditing ? (
                      <form
                        className="playlist-inline-form inline-edit"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = editPlaylistName.trim();
                          if (trimmed) onRenamePlaylist(pl.id, trimmed);
                          setEditingPlaylistId(null);
                        }}
                      >
                        <input
                          autoFocus
                          type="text"
                          value={editPlaylistName}
                          onChange={(e) => setEditPlaylistName(e.target.value)}
                          onBlur={() => {
                            const trimmed = editPlaylistName.trim();
                            if (trimmed) onRenamePlaylist(pl.id, trimmed);
                            setEditingPlaylistId(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditingPlaylistId(null);
                          }}
                          className="playlist-inline-input"
                          maxLength={48}
                        />
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="ytm-playlist-btn"
                          onClick={() => {
                            onClearArtist();
                            setQuery('');
                            setCollectionFilter('');
                            setYtmSection(pl.id);
                          }}
                        >
                          <span className="ytm-playlist-name">{pl.name}</span>
                          <span className="ytm-playlist-meta mono-num">
                            {pl.trackIds.length} {pl.trackIds.length === 1 ? 'track' : 'tracks'}
                          </span>
                        </button>
                        <div className="ytm-playlist-actions">
                          <button
                            type="button"
                            className="icon-btn-xs"
                            aria-label={`Rename ${pl.name}`}
                            onClick={() => {
                              setEditingPlaylistId(pl.id);
                              setEditPlaylistName(pl.name);
                            }}
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn-xs danger"
                            aria-label={`Delete ${pl.name}`}
                            onClick={() => {
                              onDeletePlaylist(pl.id);
                              if (ytmSection === pl.id) setYtmSection('home');
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </aside>

        <main
          className="ytm-stage"
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer.types).includes('Files')) {
              e.preventDefault();
            }
          }}
          onDrop={(e) => {
            if (e.dataTransfer.files?.length || e.dataTransfer.items?.length) {
              e.preventDefault();
              onDropFilesOnStage(e.dataTransfer);
            }
          }}
        >
          <div className="ytm-ambient-wash" aria-hidden="true" />
          <div className="ytm-stage-inner">
            {/* Inline Tidarr Settings Drawer */}
            {settingsOpen && (
              <form
                className="tidal-settings-drawer ytm-settings-drawer"
                onSubmit={(e) => void handleSaveSettings(e)}
              >
                <div className="tidal-settings-grid">
                  <label className="tidal-field">
                    <span>Tidarr URL</span>
                    <input
                      type="text"
                      value={formUrl}
                      onChange={(e) => setFormUrl(e.target.value)}
                      placeholder="http://127.0.0.1:8484"
                    />
                  </label>
                  <label className="tidal-field">
                    <span>Music folder</span>
                    <input
                      type="text"
                      value={formMusicDir}
                      onChange={(e) => setFormMusicDir(e.target.value)}
                      placeholder="Path to your local music folder (e.g. ~/Music)"
                    />
                  </label>
                  <label className="tidal-field">
                    <span>Tidarr data folder</span>
                    <input
                      type="text"
                      value={formDataDir}
                      onChange={(e) => setFormDataDir(e.target.value)}
                      placeholder="Path to Tidarr data folder (e.g. ~/Downloads/tidarr_data)"
                    />
                  </label>
                  <label className="tidal-field">
                    <span>API key (optional)</span>
                    <input
                      type="password"
                      value={formApiKey}
                      onChange={(e) => setFormApiKey(e.target.value)}
                      placeholder={
                        tidarrStatus?.hasApiKey && tidarrStatus.apiKeySource === 'auto'
                          ? 'Auto-detected from .tidarr-api-key'
                          : tidarrStatus?.hasApiKey
                            ? 'Custom key saved'
                            : 'Paste X-Api-Key'
                      }
                    />
                  </label>
                </div>

                <div className="tidal-settings-row">
                  <div className="tidal-quality-group">
                    <span className="tidal-field-label">Download quality</span>
                    <div className="curve-switcher" role="radiogroup" aria-label="Tidarr download quality">
                      {QUALITY_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={formQuality === opt.value}
                          className={`curve-pill ${formQuality === opt.value ? 'active' : ''}`}
                          onClick={() => setFormQuality(opt.value)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="tidal-instant-toggle"
                    onClick={() => setFormAutoDownload((v) => !v)}
                    aria-pressed={formAutoDownload}
                  >
                    <Download size={14} className={formAutoDownload ? 'instant-on' : ''} />
                    <span>Auto-download on Play / Queue</span>
                    <span className={`hw-switch ${formAutoDownload ? 'on' : ''}`} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className="tidal-instant-toggle"
                    onClick={() => setFormInstantStream((v) => !v)}
                    aria-pressed={formInstantStream}
                  >
                    <Zap size={14} className={formInstantStream ? 'instant-on' : ''} />
                    <span>Instant stream</span>
                    <span className={`hw-switch ${formInstantStream ? 'on' : ''}`} aria-hidden="true" />
                  </button>

                  <div className="tidal-settings-actions" style={{ display: 'inline-flex', gap: 8 }}>
                    <button
                      type="button"
                      className="toolbar-btn"
                      onClick={onImportFolder}
                      disabled={isImportingFolder}
                    >
                      {isImportingFolder ? <Loader2 size={13} className="spin" /> : <FolderDown size={13} />}
                      <span>Import folder</span>
                    </button>
                    <button type="submit" className="toolbar-btn primary" disabled={savingConfig}>
                      {savingConfig ? <Loader2 size={13} className="spin" /> : null}
                      <span>Save &amp; test</span>
                    </button>
                  </div>
                </div>
              </form>
            )}

            {/* Active Tidarr Download Jobs Strip */}
            {visibleJobs.length > 0 && (
              <div className="tidal-downloads-strip" aria-label="Active Tidarr downloads">
                {visibleJobs.map((job) => (
                  <div key={job.jobId} className={`tidal-job-pill ${job.status}`}>
                    {job.status === 'downloading' || job.status === 'streaming' ? (
                      <Loader2 size={12} className="spin" />
                    ) : job.status === 'ready' ? (
                      <CheckCircle2 size={12} />
                    ) : (
                      <WifiOff size={12} />
                    )}
                    <span className="tidal-job-title">{job.title}</span>
                    <span className="tidal-job-state mono-num">
                      {job.status === 'streaming'
                        ? 'Streaming · Saving'
                        : job.status === 'downloading'
                          ? 'Saving FLAC'
                          : job.status === 'ready'
                            ? 'Saved'
                            : job.error || 'Error'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* ---------------- ARTIST PAGE VIEW ---------------- */}
            {activeArtist && (
              <Suspense
                fallback={
                  <div className="artist-page artist-page-ytm">
                    <div className="ytm-empty-state">
                      <Loader2 size={20} className="spin" />
                    </div>
                  </div>
                }
              >
                <ArtistPage
                  request={activeArtist}
                  canGoBack={canArtistGoBack}
                  libraryTracks={tracks}
                  currentTrack={currentTrack}
                  isPlaying={snapshot.isPlaying}
                  tidalJobs={tidalJobs}
                  autoDownload={Boolean(tidarrStatus?.autoDownload)}
                  onBack={onArtistBack}
                  onOpenArtist={onOpenArtist}
                  onPlayTidalTrack={handleTidalPlay}
                  onPlayTidalList={onPlayTidalList}
                  onManualDownload={onManualDownload}
                  onPlayLibraryTrack={onPlaySingleTrack}
                  onPlayLibraryAll={onPlayAll}
                  onTogglePlay={onTogglePlay}
                />
              </Suspense>
            )}

            {/* ---------------- SEARCH RESULTS VIEW ---------------- */}
            {!activeArtist && isSearchView && (
              <>
                <div className="ytm-chips-row" role="group" aria-label="Search filters">
                  <div className="ytm-chips-group" role="tablist" aria-label="Audio quality filter">
                    {(
                      [
                        { id: 'all', label: 'All qualities' },
                        { id: 'hires', label: 'Hi-Res' },
                        { id: 'flac', label: 'FLAC' },
                      ] as Array<{ id: SearchFilterChip; label: string }>
                    ).map((chip) => {
                      const isActive = searchChip === chip.id;
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          className={`ytm-chip ${isActive ? 'active' : ''}`}
                          onClick={() => setSearchChip(chip.id)}
                        >
                          {chip.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="ytm-chips-right">
                    <span className="ytm-chip-note mono-num">
                      {scope === 'local'
                        ? `On disk (${tidarrStatus?.localFileCount ?? localDiskTracks.length})`
                        : 'Source: Tidal'}
                    </span>
                    <button
                      type="button"
                      className={`ytm-chip ytm-chip-status ${tidarrStatus?.autoDownload ? 'on' : ''}`}
                      onClick={onToggleAutoDownload}
                      aria-pressed={Boolean(tidarrStatus?.autoDownload)}
                      title={
                        tidarrStatus?.autoDownload
                          ? 'Auto-download ON: Play/Queue saves FLAC to disk'
                          : 'Auto-download OFF: streams without saving'
                      }
                    >
                      {tidarrStatus?.autoDownload ? 'Auto-download on' : 'Stream only'}
                    </button>
                  </div>
                </div>

                {searchError && scope === 'all' && (
                  <div className="tidal-notice-bar" role="status">
                    <WifiOff size={14} className="notice-icon" />
                    <span>
                      {searchError}
                      {resultSource === 'local' && results.length > 0
                        ? ` Showing ${results.length} matching tracks on disk.`
                        : ''}
                    </span>
                    <div className="tidal-notice-actions">
                      <button
                        type="button"
                        className="toolbar-btn"
                        onClick={() => {
                          void onRefreshTidarrStatus().then(() => void executeSearch(query, scope));
                        }}
                      >
                        <RefreshCw size={12} />
                        <span>Retry</span>
                      </button>
                      <button
                        type="button"
                        className="toolbar-btn"
                        onClick={() => setSettingsOpen(true)}
                      >
                        Settings
                      </button>
                    </div>
                  </div>
                )}

                {!hasSearched && !query.trim() && scope === 'all' ? (
                  <div className="ytm-empty-box">
                    <h3>Find any melody</h3>
                    <p>
                      Type a song title, artist, or album in the search bar above. Press Enter to keep it in your recent searches, or switch to On disk to browse downloaded files.
                    </p>
                    <div className="ytm-empty-actions">
                      <button
                        type="button"
                        className="ytm-pill-btn primary"
                        onClick={() => {
                          setScope('local');
                          void executeSearch('', 'local');
                        }}
                      >
                        Browse on disk
                      </button>
                      {recentSearches.slice(0, 4).map((term) => (
                        <button
                          key={term}
                          type="button"
                          className="ytm-pill-btn secondary"
                          onClick={() => runImmediateSearch(term)}
                        >
                          {term}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : mergedSearchResults.length === 0 ? (
                  <div className="ytm-empty-box">
                    <h3>{isSearching ? 'Searching…' : 'No matching tracks'}</h3>
                    <p>
                      {isSearching
                        ? 'Checking available sources for your query.'
                        : 'Try another title or artist, clear the quality filter, or switch between Tidal and On disk.'}
                    </p>
                  </div>
                ) : (
                  <>
                    {topResult && (
                      <section className="ytm-section" aria-label="Top result">
                        <div className="ytm-section-head">
                          <h2 className="ytm-section-title">Top result</h2>
                        </div>
                        <div className="ytm-top-result">
                          {topResult.coverUrl && (
                            <div
                              className="ytm-top-result-backdrop"
                              style={{ backgroundImage: `url(${topResult.coverUrlLarge || topResult.coverUrl})` }}
                              aria-hidden="true"
                            />
                          )}
                          <div className="ytm-top-result-art">
                            <CoverImage src={topResult.coverUrlLarge || topResult.coverUrl} iconSize={34} />
                          </div>
                          <div className="ytm-top-result-info">
                            <h3 className="ytm-top-result-title">
                              <span>{topResult.fullTitle}</span>
                              {topResult.explicit && <span className="tidal-explicit">E</span>}
                            </h3>
                            <div className="ytm-top-result-sub">
                              <ArtistLinks
                                artist={topResult.artist}
                                trackTitle={topResult.title}
                                tidalId={topResult.id.startsWith('lib:') ? null : topResult.id}
                                onOpenArtist={onOpenArtist}
                              />
                              {topResult.album ? ` — ${topResult.album}` : ''}
                            </div>
                            <div className="ytm-top-result-badges">
                              {renderQualityChip(topResult.audioQuality)}
                              {topResult.duration > 0 && (
                                <span className="tidal-badge mono-num">
                                  {formatTime(topResult.duration)}
                                </span>
                              )}
                              {topResult.localPath && (
                                <span className="tidal-badge on-disk">On disk</span>
                              )}
                            </div>
                            <div className="ytm-top-result-ctas">
                              <button
                                type="button"
                                className="ytm-pill-btn primary"
                                onClick={() => handleTidalPlay(topResult, 'play')}
                              >
                                <Play size={15} fill="currentColor" />
                                <span>Play</span>
                              </button>
                              <button
                                type="button"
                                className="ytm-pill-btn secondary"
                                onClick={() => handleTidalPlay(topResult, 'play-next')}
                              >
                                <ListStart size={15} />
                                <span>Play next</span>
                              </button>
                              <button
                                type="button"
                                className="ytm-pill-btn secondary"
                                onClick={() => handleTidalPlay(topResult, 'queue')}
                              >
                                <ListEnd size={15} />
                                <span>Queue</span>
                              </button>
                              {!topResult.id.startsWith('lib:') && (
                                topResult.localPath ? (
                                  <button type="button" className="ytm-pill-btn secondary done" disabled>
                                    <CheckCircle2 size={15} />
                                    <span>Saved</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="ytm-pill-btn secondary"
                                    onClick={() => onManualDownload(topResult)}
                                  >
                                    <Download size={15} />
                                    <span>Save FLAC</span>
                                  </button>
                                )
                              )}
                            </div>
                          </div>
                        </div>
                      </section>
                    )}

                    <section className="ytm-section" aria-label="Songs">
                      <div className="ytm-section-head">
                        <h2 className="ytm-section-title">Songs</h2>
                        <span className="ytm-section-sub mono-num">
                          {songRows.length} {songRows.length === 1 ? 'result' : 'results'}
                        </span>
                      </div>
                      <div className="ytm-song-list">
                        {songRows.map(renderTidalRow)}
                      </div>
                    </section>

                    {searchResultAlbums.length >= 1 && (
                      <section className="ytm-section" aria-label="Albums from results">
                        <div className="ytm-section-head">
                          <h2 className="ytm-section-title">Albums</h2>
                        </div>
                        <div className="ytm-album-shelf">
                          {searchResultAlbums.map((card) => (
                            <div
                              key={card.key}
                              className="ytm-album-card"
                              role="button"
                              tabIndex={0}
                              onClick={() => runImmediateSearch(card.album)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  runImmediateSearch(card.album);
                                }
                              }}
                            >
                              <div className="ytm-album-art">
                                <CoverImage src={card.coverUrl} iconSize={28} />
                                <button
                                  type="button"
                                  className="ytm-album-play-fab"
                                  aria-label={`Play ${card.album}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handlePlayAlbumCard(card);
                                  }}
                                >
                                  <Play size={16} fill="currentColor" />
                                </button>
                              </div>
                              <div className="ytm-album-title">{card.album}</div>
                              <div className="ytm-album-sub">
                                <ArtistLinks artist={card.artist} onOpenArtist={onOpenArtist} />
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}
                  </>
                )}
              </>
            )}

            {/* ---------------- HOME / DISCOVER VIEW ---------------- */}
            {!activeArtist && !isSearchView && !isCollectionView && (
              <>
                <div className="ytm-chips-row" role="group" aria-label="Filter discovery">
                  {(
                    [
                      { id: 'all', label: 'All' },
                      { id: 'lossless', label: 'Lossless' },
                      { id: 'hires', label: 'Hi-Res' },
                    ] as Array<{ id: HomeFilterChip; label: string }>
                  ).map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      className={`ytm-chip ${homeChip === chip.id ? 'active' : ''}`}
                      onClick={() => setHomeChip(chip.id)}
                    >
                      {chip.label}
                    </button>
                  ))}
                  {topArtists.map((artist) => (
                    <button
                      key={artist}
                      type="button"
                      className="ytm-chip"
                      onClick={() => onOpenArtist({ name: artist })}
                    >
                      {artist}
                    </button>
                  ))}
                </div>

                {homePool.length === 0 ? (
                  <div className="ytm-empty-box">
                    <h3>Start listening in lossless quality</h3>
                    <p>
                      Search any song or artist above via Tidal, import your Tidarr downloads folder, or add audio files from this PC.
                    </p>
                    <div className="ytm-empty-actions">
                      <button
                        type="button"
                        className="ytm-pill-btn primary"
                        onClick={() => searchInputRef.current?.focus()}
                      >
                        <Search size={15} />
                        <span>Search melodies</span>
                      </button>
                      <button
                        type="button"
                        className="ytm-pill-btn secondary"
                        onClick={onImportFolder}
                        disabled={isImportingFolder}
                      >
                        <FolderDown size={15} />
                        <span>Import Tidarr folder</span>
                      </button>
                      <button
                        type="button"
                        className="ytm-pill-btn secondary"
                        onClick={onChooseFiles}
                      >
                        <FolderPlus size={15} />
                        <span>Add local files</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <section className="ytm-section" aria-label="Recommended for you">
                      <div className="ytm-section-head">
                        <div>
                          <h2 className="ytm-section-title">Recommended for you</h2>
                          <p className="ytm-section-sub">
                            {forYouSummary || 'Tailored picks matched to your listening habits and session vibe'}
                          </p>
                        </div>
                        <div className="ytm-section-head-actions">
                          <button
                            type="button"
                            className="ytm-section-action"
                            onClick={onOpenTasteModal}
                          >
                            <Sparkles size={13} />
                            <span>Taste</span>
                          </button>
                          <button
                            type="button"
                            className="ytm-section-action"
                            disabled={forYouLoading}
                            onClick={() => void loadForYou(true)}
                          >
                            <RefreshCw size={13} className={forYouLoading ? 'spin' : ''} />
                            <span>Refresh</span>
                          </button>
                        </div>
                      </div>

                      {forYouLoading && forYouTracks.length === 0 ? (
                        <div className="ytm-foryou-loading">
                          <Loader2 size={15} className="spin" />
                          <span>Building your personalized lossless mix…</span>
                        </div>
                      ) : forYouTracks.length > 0 ? (
                        <div className="ytm-foryou-grid">
                          {forYouTracks.map((rec) => {
                            const isCurrent = Boolean(
                              currentTrack &&
                                ((rec.tidalId && currentTrack.tidalId === rec.tidalId) ||
                                  (rec.localPath && currentTrack.serverFilePath === rec.localPath) ||
                                  currentTrack.id === rec.id)
                            );
                            return (
                              <div
                                key={rec.id}
                                className={`ytm-foryou-card ${isCurrent ? 'playing' : ''}`}
                                onClick={() =>
                                  isCurrent ? onTogglePlay() : onPlayRecommended(rec, 'play')
                                }
                              >
                                <div className="ytm-cover-wrap">
                                  <CoverImage src={rec.coverUrl} iconSize={18} />
                                  <span className="ytm-cover-overlay">
                                    {isCurrent && snapshot.isPlaying ? (
                                      <span className="ytm-eq-bars" aria-hidden="true">
                                        <span />
                                        <span />
                                        <span />
                                      </span>
                                    ) : (
                                      <Play size={17} fill="currentColor" />
                                    )}
                                  </span>
                                </div>
                                <div className="ytm-row-meta">
                                  <div className="ytm-row-title-line">
                                    <span className="ytm-row-title">{rec.title}</span>
                                    {rec.isNewDiscovery && (
                                      <span className="queue-new-badge">New</span>
                                    )}
                                  </div>
                                  <div className="ytm-row-sub">
                                    <ArtistLinks
                                      artist={rec.artist}
                                      trackTitle={rec.title}
                                      tidalId={rec.tidalId}
                                      onOpenArtist={onOpenArtist}
                                    />
                                  </div>
                                  <div className="ytm-foryou-reason">{rec.reason}</div>
                                </div>
                                <div
                                  className="ytm-tile-actions"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    className="ytm-row-action-btn"
                                    title="Play next"
                                    aria-label={`Play ${rec.title} next`}
                                    onClick={() => onPlayRecommended(rec, 'play-next')}
                                  >
                                    <ListStart size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="ytm-row-action-btn"
                                    title="Add to queue"
                                    aria-label={`Add ${rec.title} to queue`}
                                    onClick={() => onPlayRecommended(rec, 'queue')}
                                  >
                                    <ListEnd size={14} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="ytm-foryou-loading">
                          <span>Play a song to generate fresh lossless recommendations.</span>
                        </div>
                      )}
                    </section>

                    <section className="ytm-section" aria-label="Quick picks">
                      <div className="ytm-section-head">
                        <div>
                          <h2 className="ytm-section-title">Quick picks</h2>
                          <p className="ytm-section-sub">
                            {homeChip === 'all'
                              ? 'Ready for instant playback from your library and disk'
                              : homeChip === 'hires'
                                ? '24-bit and high sample rate picks'
                                : 'Lossless FLAC, WAV, and ALAC picks'}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="ytm-section-action"
                          onClick={() => {
                            if (tracks.length > 0) {
                              onPlayAll(tracks);
                            } else if (quickPicks[0]) {
                              handleTidalPlay(quickPicks[0].tidalTrack, 'play');
                            }
                          }}
                        >
                          Play all
                        </button>
                      </div>

                      {quickPicks.length === 0 ? (
                        <div className="ytm-empty-box">
                          <h3>No tracks match this filter</h3>
                          <p>Switch back to All or search Tidal for more music.</p>
                        </div>
                      ) : (
                        <div className="ytm-quick-picks-grid">
                          {quickPicks.map(({ key, libTrack, tidalTrack }) => {
                            const isCurrent = isTrackPlayingNow(tidalTrack);
                            return (
                              <div
                                key={key}
                                className={`ytm-qp-tile ${isCurrent ? 'playing' : ''}`}
                                onClick={() => {
                                  if (isCurrent) {
                                    onTogglePlay();
                                  } else if (libTrack) {
                                    onPlaySingleTrack(libTrack.id, tracks);
                                  } else {
                                    handleTidalPlay(tidalTrack, 'play');
                                  }
                                }}
                              >
                                <div className="ytm-cover-wrap">
                                  <CoverImage src={tidalTrack.coverUrl} iconSize={18} />
                                  <span className="ytm-cover-overlay">
                                    {isCurrent && snapshot.isPlaying ? (
                                      <span className="ytm-eq-bars" aria-hidden="true">
                                        <span />
                                        <span />
                                        <span />
                                      </span>
                                    ) : (
                                      <Play size={17} fill="currentColor" />
                                    )}
                                  </span>
                                </div>
                                <div className="ytm-row-meta">
                                  <div className="ytm-row-title">{tidalTrack.fullTitle}</div>
                                  <div className="ytm-row-sub">
                                    <ArtistLinks
                                      artist={tidalTrack.artist}
                                      trackTitle={tidalTrack.title}
                                      tidalId={tidalTrack.id.startsWith('lib:') ? null : tidalTrack.id}
                                      onOpenArtist={onOpenArtist}
                                    />
                                  </div>
                                </div>
                                <div
                                  className="ytm-tile-actions"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    className="ytm-row-action-btn"
                                    title="Play next"
                                    aria-label={`Play ${tidalTrack.fullTitle} next`}
                                    onClick={() =>
                                      libTrack
                                        ? onPlayNextMany([libTrack.id])
                                        : handleTidalPlay(tidalTrack, 'play-next')
                                    }
                                  >
                                    <ListStart size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="ytm-row-action-btn"
                                    title="Add to queue"
                                    aria-label={`Add ${tidalTrack.fullTitle} to queue`}
                                    onClick={() =>
                                      libTrack
                                        ? onAddToQueueMany([libTrack.id])
                                        : handleTidalPlay(tidalTrack, 'queue')
                                    }
                                  >
                                    <ListEnd size={14} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>

                    {homeAlbums.length > 0 && (
                      <section className="ytm-section" aria-label="Albums">
                        <div className="ytm-section-head">
                          <h2 className="ytm-section-title">Albums</h2>
                        </div>
                        <div className="ytm-album-shelf">
                          {homeAlbums.map((card) => (
                            <div
                              key={card.key}
                              className="ytm-album-card"
                              role="button"
                              tabIndex={0}
                              onClick={() => runImmediateSearch(card.album, 'local')}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  runImmediateSearch(card.album, 'local');
                                }
                              }}
                            >
                              <div className="ytm-album-art">
                                <CoverImage src={card.coverUrl} iconSize={30} />
                                <button
                                  type="button"
                                  className="ytm-album-play-fab"
                                  aria-label={`Play ${card.album}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handlePlayAlbumCard(card);
                                  }}
                                >
                                  <Play size={16} fill="currentColor" />
                                </button>
                              </div>
                              <div className="ytm-album-title">{card.album}</div>
                              <div className="ytm-album-sub">
                                <ArtistLinks artist={card.artist} onOpenArtist={onOpenArtist} />
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}
                  </>
                )}
              </>
            )}

            {/* ---------------- LIBRARY / PLAYLIST VIEW ---------------- */}
            {!activeArtist && isCollectionView && (
              <>
                <div className="ytm-collection-hero">
                  <div className="ytm-collection-art">
                    {collectionCovers.length >= 4 ? (
                      <div className="ytm-mosaic">
                        {collectionCovers.map((url, idx) => (
                          <img key={`${url}-${idx}`} src={url} alt="" />
                        ))}
                      </div>
                    ) : collectionCovers.length > 0 ? (
                      <CoverImage src={collectionCovers[0]} iconSize={40} />
                    ) : (
                      <ListMusic size={42} strokeWidth={1.5} />
                    )}
                  </div>
                  <div className="ytm-collection-meta">
                    <h1 className="ytm-collection-title">
                      {activePlaylist ? activePlaylist.name : 'Your library'}
                    </h1>
                    <div className="ytm-collection-sub mono-num">
                      {collectionTracks.length} {collectionTracks.length === 1 ? 'track' : 'tracks'}
                      {collectionDuration > 0 ? ` — ${formatTotalDuration(collectionDuration)}` : ''}
                    </div>
                    <div className="ytm-collection-actions">
                      <button
                        type="button"
                        className="ytm-pill-btn primary"
                        disabled={collectionTracks.length === 0}
                        onClick={() => onPlayAll(collectionTracks)}
                      >
                        <Play size={15} fill="currentColor" />
                        <span>Play all</span>
                      </button>
                      <button
                        type="button"
                        className="ytm-pill-btn secondary"
                        disabled={collectionTracks.length === 0}
                        onClick={() => onQueueAll(collectionTracks)}
                      >
                        <ListEnd size={15} />
                        <span>Queue all</span>
                      </button>
                      <button
                        type="button"
                        className="ytm-pill-btn secondary"
                        onClick={onChooseFiles}
                      >
                        <FolderPlus size={15} />
                        <span>Add files</span>
                      </button>
                      {!activePlaylist && (
                        <button
                          type="button"
                          className="ytm-pill-btn secondary"
                          onClick={onImportFolder}
                          disabled={isImportingFolder}
                        >
                          <FolderDown size={15} />
                          <span>Import folder</span>
                        </button>
                      )}
                      <div className="ytm-inline-filter-wrap">
                        <Search size={14} />
                        <input
                          type="text"
                          className="ytm-inline-filter"
                          value={collectionFilter}
                          onChange={(e) => setCollectionFilter(e.target.value)}
                          placeholder="Filter this list"
                          aria-label="Filter collection"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {collectionTracks.length === 0 ? (
                  <div className="ytm-empty-box">
                    <h3>{collectionFilter ? 'No matching tracks' : 'No tracks here yet'}</h3>
                    <p>
                      {collectionFilter
                        ? 'Clear the filter to see every track in this collection.'
                        : 'Drop audio files anywhere on this window, add local files, or import from your Tidarr folder.'}
                    </p>
                  </div>
                ) : (
                  <div className="ytm-song-list">
                    {collectionTracks.map((track) => {
                      const isCurrent = currentTrack?.id === track.id;
                      const isHiRes =
                        track.lossless &&
                        ((track.bitsPerSample && track.bitsPerSample > 16) ||
                          track.sampleRate > 48000);
                      return (
                        <div
                          key={track.id}
                          className={`ytm-song-row ${isCurrent ? 'playing' : ''}`}
                          onDoubleClick={() => onPlayTrack(track.id, collectionTracks)}
                        >
                          <button
                            type="button"
                            className="ytm-cover-wrap"
                            aria-label={`Play ${track.title}`}
                            onClick={() =>
                              isCurrent ? onTogglePlay() : onPlayTrack(track.id, collectionTracks)
                            }
                          >
                            <CoverImage src={track.artworkUrl} iconSize={18} />
                            <span className="ytm-cover-overlay">
                              {isCurrent && snapshot.isPlaying ? (
                                <span className="ytm-eq-bars" aria-hidden="true">
                                  <span />
                                  <span />
                                  <span />
                                </span>
                              ) : (
                                <Play size={18} fill="currentColor" />
                              )}
                            </span>
                          </button>
                          <div className="ytm-row-meta">
                            <div className="ytm-row-title">{track.title}</div>
                            <div className="ytm-row-sub">
                              <ArtistLinks
                                artist={track.artist}
                                trackTitle={track.title}
                                tidalId={track.tidalId}
                                onOpenArtist={onOpenArtist}
                              />
                            </div>
                          </div>
                          <span className="ytm-song-album">{track.album || '—'}</span>
                          <div className="ytm-song-badges">
                            {isHiRes ? (
                              <span className="tidal-badge hires mono-num">HI-RES</span>
                            ) : track.lossless ? (
                              <span className="tidal-badge lossless mono-num">{track.format}</span>
                            ) : (
                              <span className="tidal-badge std mono-num">{track.format}</span>
                            )}
                          </div>
                          <div className="ytm-song-actions">
                            <button
                              type="button"
                              className="ytm-row-action-btn"
                              onClick={() => onPlayNextMany([track.id])}
                              title="Play next"
                              aria-label={`Play ${track.title} next`}
                            >
                              <ListStart size={15} />
                            </button>
                            <button
                              type="button"
                              className="ytm-row-action-btn"
                              onClick={() => onAddToQueueMany([track.id])}
                              title="Add to queue"
                              aria-label={`Add ${track.title} to queue`}
                            >
                              <ListEnd size={15} />
                            </button>
                          </div>
                          <span className="ytm-song-dur mono-num">
                            {track.duration > 0 ? formatTime(track.duration) : '—'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </main>

        {/* ---------------- Slide-Over Up Next Queue Drawer ---------------- */}
        {queueDrawerOpen && (
          <aside className="ytm-queue-drawer" aria-label="Up next queue">
            {snapshot.crossfade.active && (
              <div className="ytm-queue-xfade-banner" role="status">
                <div className="ytm-queue-xfade-top">
                  <span>
                    Crossfade {snapshot.crossfade.outgoingDeck} → {snapshot.crossfade.incomingDeck}
                  </span>
                  <span className="mono-num">
                    {Math.round(snapshot.crossfade.progress * 100)}%
                  </span>
                </div>
                <div className="ytm-queue-xfade-bar">
                  <div
                    className="ytm-queue-xfade-fill"
                    style={{ width: `${Math.round(snapshot.crossfade.progress * 100)}%` }}
                  />
                </div>
              </div>
            )}
            <QueuePanel
              queue={queue}
              currentQueueUid={currentQueueUid}
              tracksById={tracksById}
              isPlaying={snapshot.isPlaying}
              autoplayEnabled={autoplayEnabled}
              autoplayPausedForAlbum={autoplayPausedForAlbum}
              discoveryMode={discoveryMode}
              isLoadingAutoplay={isLoadingAutoplay}
              onJumpToQueueItem={onJumpToQueueItem}
              onRemoveQueueItem={onRemoveQueueItem}
              onReorderQueue={onReorderQueue}
              onDropFilesAtIndex={onDropFilesAtIndex}
              onDropTracksAtIndex={onDropTracksAtIndex}
              onClearQueue={onClearQueue}
              onSaveAsPlaylist={onSaveQueueAsPlaylist}
              onToggleAutoplay={onToggleAutoplay}
              onCycleDiscoveryMode={onCycleDiscoveryMode}
              onRefreshAutoplay={onRefreshAutoplay}
              onPromoteAutoplayItem={onPromoteAutoplayItem}
              onOpenTasteModal={onOpenTasteModal}
              onOpenArtist={onOpenArtist}
            />
          </aside>
        )}
      </div>

      {/* ---------------- Full-Stage Tidal-Style Now Playing Overlay ---------------- */}
      {nowPlayingOpen && currentTrack && (
        <Suspense fallback={null}>
          <NowPlayingOverlay
            track={currentTrack}
            activeTab={nowPlayingTab}
            onChangeTab={setNowPlayingTab}
            onClose={() => setNowPlayingOpen(false)}
            currentTime={snapshot.currentTime}
            isPlaying={snapshot.isPlaying}
            onSeek={onSeek}
            queue={queue}
            currentQueueUid={currentQueueUid}
            tracksById={tracksById}
            autoplayEnabled={autoplayEnabled}
            autoplayPausedForAlbum={autoplayPausedForAlbum}
            discoveryMode={discoveryMode}
            isLoadingAutoplay={isLoadingAutoplay}
            onJumpToQueueItem={onJumpToQueueItem}
            onRemoveQueueItem={onRemoveQueueItem}
            onReorderQueue={onReorderQueue}
            onDropFilesAtIndex={onDropFilesAtIndex}
            onDropTracksAtIndex={onDropTracksAtIndex}
            onClearQueue={onClearQueue}
            onSaveQueueAsPlaylist={onSaveQueueAsPlaylist}
            onToggleAutoplay={onToggleAutoplay}
            onCycleDiscoveryMode={onCycleDiscoveryMode}
            onRefreshAutoplay={onRefreshAutoplay}
            onPromoteAutoplayItem={onPromoteAutoplayItem}
            onOpenTasteModal={onOpenTasteModal}
            onPlayRecommended={onPlayRecommended}
            onOpenArtist={onOpenArtist}
            onOpenSignalModal={onOpenSignalModal}
          />
        </Suspense>
      )}

      {/* ---------------- Floating EQ Popover ---------------- */}
      {eqOpen && (
        <div className={`ytm-eq-popover ${queueDrawerOpen && !nowPlayingOpen ? 'with-queue' : ''}`}>
          <Suspense fallback={null}>
            <EqDrawer
              enabled={eqEnabled}
              bands={eqBands}
              preampDb={eqPreampDb}
              autoPreamp={eqAutoPreamp}
              effectivePreampDb={snapshot.eqEffectivePreampDb}
              mode={eqMode}
              profiles={eqProfiles}
              activeProfileId={eqActiveProfileId}
              autoSwitchGenre={eqAutoSwitchGenre}
              currentTrackGenres={currentTrack?.genre}
              getFrequencyResponse={getEqFrequencyResponse}
              onToggleEnabled={onToggleEqEnabled}
              onChangeMode={onChangeEqMode}
              onChangeBand={onChangeEqBand}
              onChangePreamp={onChangeEqPreamp}
              onToggleAutoPreamp={onToggleAutoPreamp}
              onSelectProfile={onSelectEqProfile}
              onSaveProfile={onSaveEqProfile}
              onDeleteProfile={onDeleteEqProfile}
              onToggleAutoSwitchGenre={onToggleAutoSwitchGenre}
              onReset={onResetEq}
              onClose={onToggleEqDrawer}
            />
          </Suspense>
        </div>
      )}

      {/* ---------------- Floating Crossfade Popover ---------------- */}
      {xfadeOpen && (
        <div
          ref={xfadePopoverRef}
          className={`ytm-xfade-popover ${queueDrawerOpen && !nowPlayingOpen ? 'with-queue' : ''}`}
          role="dialog"
          aria-label="Crossfade settings"
        >
          <div className="ytm-xfade-pop-head">
            <div className="ytm-xfade-pop-title">
              <AudioLines size={14} />
              <span>Crossfade</span>
            </div>
            <div className="ytm-xfade-pop-head-right">
              <button
                type="button"
                role="switch"
                aria-checked={crossfadeEnabled}
                aria-label={crossfadeEnabled ? 'Disable crossfade' : 'Enable crossfade'}
                className="ytm-xfade-switch-btn"
                onClick={onToggleCrossfade}
              >
                <span className={`hw-switch ${crossfadeEnabled ? 'on' : ''}`} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn-xs"
                onClick={() => setXfadeOpen(false)}
                aria-label="Close crossfade settings"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className={`ytm-xfade-pop-body ${crossfadeEnabled ? '' : 'dimmed'}`}>
            <div className="ytm-xfade-pop-row">
              <span className="ytm-xfade-pop-label">Duration</span>
              <span className="ytm-xfade-pop-val mono-num">{crossfadeDuration.toFixed(1)} s</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={12}
              step={0.5}
              value={crossfadeDuration}
              disabled={!crossfadeEnabled}
              onChange={(e) => onCrossfadeDurationChange(Number(e.target.value))}
              aria-label="Crossfade duration in seconds"
              className="hw-slider ytm-xfade-pop-slider"
            />

            <div className="ytm-xfade-pop-row">
              <span className="ytm-xfade-pop-label">Curve</span>
            </div>
            <div className="curve-switcher ytm-xfade-pop-curves" role="group" aria-label="Crossfade curve">
              {(
                [
                  { value: 'equal-power', label: 'Equal power' },
                  { value: 's-curve', label: 'Smooth S' },
                  { value: 'linear', label: 'Linear' },
                ] as Array<{ value: CrossfadeCurve; label: string }>
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={!crossfadeEnabled}
                  className={`curve-pill ${crossfadeCurve === opt.value ? 'active' : ''}`}
                  onClick={() => onCrossfadeCurveChange(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ---------------- Docked Tidal-Style Bottom Player Bar ---------------- */}
      <footer
        className={`ytm-player-bar ${nowPlayingOpen ? 'now-playing-active' : ''}`}
        aria-label="Playback controls"
      >
        {/* Left: Clickable Cover + Title + Artist (expands Now Playing) + Favorite Heart */}
        <div className="ytm-player-left ytm-tidal-left">
          <div
            className={`ytm-now-trigger ${currentTrack ? 'interactive' : ''} ${nowPlayingOpen ? 'expanded' : ''}`}
            role={currentTrack ? 'button' : undefined}
            tabIndex={currentTrack ? 0 : undefined}
            aria-expanded={currentTrack ? nowPlayingOpen : undefined}
            aria-label={
              currentTrack
                ? nowPlayingOpen
                  ? 'Minimize now playing view'
                  : 'Open immersive now playing view with synced lyrics'
                : undefined
            }
            onClick={(e) => {
              if (!currentTrack) return;
              if ((e.target as HTMLElement).closest('button, a')) return;
              setQueueDrawerOpen(false);
              setNowPlayingOpen((open) => !open);
            }}
            onKeyDown={(e) => {
              if (!currentTrack) return;
              if ((e.target as HTMLElement).closest('button, a')) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setQueueDrawerOpen(false);
                setNowPlayingOpen((open) => !open);
              }
            }}
            title={
              currentTrack
                ? nowPlayingOpen
                  ? 'Click to minimize'
                  : 'Click for fullscreen lyrics & now playing'
                : undefined
            }
          >
            <div className="ytm-now-art">
              <CoverImage src={currentTrack?.artworkUrl || null} iconSize={18} />
              {currentTrack && (
                <span className="ytm-art-expand-hint" aria-hidden="true">
                  {nowPlayingOpen ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
                </span>
              )}
            </div>
            <div className="ytm-now-meta">
              <div className="ytm-now-title-row">
                <span className="ytm-now-title" title={currentTrack?.title || 'Ready to play'}>
                  {currentTrack ? currentTrack.title : 'Ready to play'}
                </span>
                {snapshot.crossfade.active && (
                  <span className="ytm-xfade-chip mono-num">
                    {outgoingTrack?.title ? `${snapshot.crossfade.outgoingDeck} → ${snapshot.crossfade.incomingDeck}` : 'Xfade'}
                  </span>
                )}
                {upnpState?.connected && (
                  <button
                    type="button"
                    className="ytm-cast-chip"
                    onClick={onDisconnectUpnp}
                    title={`Casting to ${upnpState.deviceName} — click to stop`}
                  >
                    <Cast size={10} />
                    <span>{upnpState.deviceName}</span>
                    <X size={10} />
                  </button>
                )}
              </div>
              <div className="ytm-now-sub-row">
                <span className="ytm-now-artist">
                  {currentTrack ? (
                    <ArtistLinks
                      artist={currentTrack.artist}
                      trackTitle={currentTrack.title}
                      tidalId={currentTrack.tidalId}
                      onOpenArtist={(req) => {
                        setNowPlayingOpen(false);
                        onOpenArtist(req);
                      }}
                    />
                  ) : (
                    'Search or pick a track'
                  )}
                </span>
              </div>
            </div>
          </div>
          <button
            type="button"
            className={`ytm-icon-btn ytm-fav-btn ${isCurrentFavorite ? 'fav-active' : ''}`}
            disabled={!currentTrack}
            onClick={onToggleFavoriteCurrent}
            aria-pressed={isCurrentFavorite}
            aria-label={isCurrentFavorite ? 'Remove from favorites' : 'Add to favorites'}
            title={isCurrentFavorite ? 'Favorited' : 'Add to favorites'}
          >
            <Heart size={16} fill={isCurrentFavorite ? 'currentColor' : 'none'} strokeWidth={1.9} />
          </button>
        </div>

        {/* Center: Transport + Inline Scrub Bar */}
        <div className="ytm-player-center ytm-tidal-center">
          <div className="ytm-transport-row">
            <button
              type="button"
              className={`ytm-icon-btn sm ${shuffle ? 'active' : ''}`}
              onClick={onToggleShuffle}
              aria-label="Toggle shuffle"
              title="Shuffle"
            >
              <Shuffle size={15} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              className="ytm-icon-btn sm"
              onClick={onPrev}
              aria-label="Previous track"
              title="Previous (Shift+Left)"
            >
              <SkipBack size={17} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              className="ytm-play-btn"
              onClick={onTogglePlay}
              aria-label={snapshot.isPlaying ? 'Pause' : 'Play'}
              title={snapshot.isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            >
              {snapshot.isPlaying ? (
                <Pause size={18} fill="currentColor" strokeWidth={1.6} />
              ) : (
                <Play size={18} fill="currentColor" strokeWidth={1.6} className="play-icon-shift" />
              )}
            </button>
            <button
              type="button"
              className="ytm-icon-btn sm"
              onClick={onNext}
              aria-label="Next track"
              title="Next (Shift+Right)"
            >
              <SkipForward size={17} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              className={`ytm-icon-btn sm ${repeat !== 'off' ? 'active' : ''}`}
              onClick={onCycleRepeat}
              aria-label={`Repeat: ${repeat}`}
              title={`Repeat: ${repeat}`}
            >
              {repeat === 'one' ? (
                <Repeat1 size={15} strokeWidth={1.9} />
              ) : (
                <Repeat size={15} strokeWidth={1.9} />
              )}
            </button>
          </div>

          <div className="ytm-progress-row">
            <span className="ytm-timecode mono-num">{formatTime(snapshot.currentTime)}</span>
            <div
              ref={scrubRef}
              className="ytm-scrub-bar"
              role="slider"
              tabIndex={0}
              aria-label="Track seek position"
              aria-valuemin={0}
              aria-valuemax={Math.round(displayDuration)}
              aria-valuenow={Math.round(snapshot.currentTime)}
              onMouseMove={(e) => setScrubHoverRatio(getScrubRatio(e.clientX))}
              onMouseLeave={() => setScrubHoverRatio(null)}
              onClick={(e) => {
                if (!currentTrack || displayDuration <= 0) return;
                onSeek(getScrubRatio(e.clientX) * displayDuration);
              }}
              onKeyDown={(e) => {
                if (!currentTrack || displayDuration <= 0) return;
                if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  onSeek(Math.min(displayDuration, snapshot.currentTime + 5));
                } else if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  onSeek(Math.max(0, snapshot.currentTime - 5));
                }
              }}
            >
              <div className="ytm-scrub-track">
                <div
                  className={`ytm-scrub-fill ${snapshot.crossfade.active ? 'fading' : ''}`}
                  style={{ width: `${progressRatio * 100}%` }}
                >
                  <span className="ytm-scrub-thumb" />
                </div>
              </div>
              {currentTrack && scrubHoverRatio !== null && displayDuration > 0 && (
                <span
                  className="ytm-scrub-hover-tip mono-num"
                  style={{ left: `${Math.min(94, Math.max(6, scrubHoverRatio * 100))}%` }}
                >
                  {formatTime(scrubHoverRatio * displayDuration)}
                </span>
              )}
            </div>
            <span className="ytm-timecode mono-num end">{formatTime(displayDuration)}</span>
          </div>
        </div>

        {/* Right: Lyrics, Crossfade, EQ, Queue, Cast, Volume, Quality Pill */}
        <div className="ytm-player-right">
          <button
            type="button"
            className={`ytm-icon-btn ${nowPlayingOpen && nowPlayingTab === 'lyrics' ? 'active' : ''}`}
            disabled={!currentTrack}
            onClick={() => {
              if (!currentTrack) return;
              setQueueDrawerOpen(false);
              if (nowPlayingOpen && nowPlayingTab === 'lyrics') {
                setNowPlayingOpen(false);
              } else {
                setNowPlayingTab('lyrics');
                setNowPlayingOpen(true);
              }
            }}
            aria-pressed={nowPlayingOpen && nowPlayingTab === 'lyrics'}
            aria-label="Lyrics"
            title="Synced lyrics (fullscreen)"
          >
            <Mic2 size={16} strokeWidth={1.9} />
          </button>
          <button
            ref={xfadeBtnRef}
            type="button"
            className={`ytm-mini-chip-btn ${crossfadeEnabled ? 'xfade-on' : ''} ${xfadeOpen ? 'open' : ''}`}
            onClick={() => {
              setXfadeOpen((o) => {
                const next = !o;
                if (next && eqOpen) onToggleEqDrawer();
                return next;
              });
            }}
            aria-expanded={xfadeOpen}
            aria-haspopup="dialog"
            title="Crossfade settings (X toggles ON/OFF)"
          >
            <AudioLines size={13} />
            <span className="mono-num">
              {crossfadeEnabled ? `${crossfadeDuration.toFixed(1)}s` : 'Off'}
            </span>
          </button>
          <button
            type="button"
            className={`ytm-mini-chip-btn ${eqOpen || eqEnabled ? 'active' : ''}`}
            onClick={() => {
              if (xfadeOpen) setXfadeOpen(false);
              onToggleEqDrawer();
            }}
            aria-pressed={eqOpen}
            title="Toggle 10-band EQ"
          >
            <SlidersHorizontal size={13} />
            <span>EQ</span>
          </button>
          <button
            type="button"
            className={`ytm-icon-btn ytm-queue-btn ${(nowPlayingOpen && nowPlayingTab === 'queue') || (!nowPlayingOpen && queueDrawerOpen) ? 'active' : ''}`}
            onClick={() => {
              if (nowPlayingOpen) {
                setNowPlayingTab('queue');
              } else {
                setQueueDrawerOpen((o) => !o);
              }
            }}
            aria-pressed={(nowPlayingOpen && nowPlayingTab === 'queue') || (!nowPlayingOpen && queueDrawerOpen)}
            aria-label="Up next queue"
            title="Up next queue"
          >
            <ListMusic size={17} strokeWidth={1.9} />
            {queue.length > 0 && (
              <span className="ytm-queue-badge mono-num">{queue.length}</span>
            )}
          </button>
          <button
            type="button"
            className={`ytm-icon-btn ${upnpState?.connected ? 'active' : ''}`}
            onClick={onOpenUpnpModal}
            aria-label="UPnP / DLNA output"
            title={
              upnpState?.connected
                ? `Casting to ${upnpState.deviceName}`
                : 'Connect UPnP / DLNA receiver'
            }
          >
            <Cast size={16} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="ytm-icon-btn"
            onClick={onToggleMute}
            aria-label={muted ? 'Unmute' : 'Mute'}
            title={muted ? 'Unmute (M)' : 'Mute (M)'}
          >
            {muted || volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={muted ? 0 : volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            aria-label="Master volume"
            className="hw-slider ytm-vol-slider"
          />
          {currentTrack && (
            <button
              type="button"
              className={`ytm-spec-btn tidal-quality-btn mono-num ${currentTrack.lossless ? 'lossless' : ''}`}
              onClick={onOpenSignalModal}
              title="Inspect lossless signal path"
            >
              {currentTrack.bitsPerSample && currentTrack.sampleRate
                ? `${currentTrack.bitsPerSample}-bit ${formatSampleRate(currentTrack.sampleRate).replace(' ', '')}`
                : currentTrack.lossless
                  ? `${currentTrack.format} ${formatSampleRate(currentTrack.sampleRate).replace(' ', '')}`
                  : currentTrack.format}
            </button>
          )}
        </div>
      </footer>
    </div>
  );
};
