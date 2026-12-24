import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { AudioEngine, type ResolvedTrackSource } from './audio/AudioEngine';
import { extractDroppedAudio, isAudioFile, parseAudioTrack } from './audio/metadata';
import { analyzeAudioFile, deterministicFallback } from './audio/waveform';
import {
  buildLocalAudioUrl,
  buildLocalCoverUrl,
  buildTidalPlayUrl,
  getTidarrStatus,
  probeLocalBatch,
  saveTidarrConfig,
  scanLocalLibrary,
  startTidalDownload,
  subscribeTidalEvents,
} from './api/tidal';
import {
  deleteEqProfile,
  deletePlaylist,
  listPendingHandleTrackIds,
  loadAllEqProfiles,
  loadAllPlaylists,
  loadAllTracks,
  loadSettings,
  MAX_PERSISTED_BLOB_BYTES,
  resolveStoredFile,
  restoreHandlePermissions,
  saveEqProfile,
  savePlaylist,
  saveSettings,
  saveTrackRecord,
  updateTrackMetadata,
} from './storage/db';
import {
  addUpnpDevice,
  castTrackToUpnp,
  connectUpnpDevice,
  controlUpnp,
  disconnectUpnpDevice,
  getUpnpDevices,
  openUpnpLiveSocket,
  scanUpnpDevices,
  setUpnpNextTrack,
  stageTrackFileForUpnp,
  startUpnpLiveStream,
  subscribeUpnpEvents,
} from './api/upnp';
import {
  bootstrapTasteLibrary,
  fetchAutoplayNext,
  getTasteProfile,
  recordListeningEvent,
  resetTasteProfile,
} from './api/recommend';
import {
  DEFAULT_EQ_GAINS,
  type ArtistOpenRequest,
  type CrossfadeCurve,
  type DiscoveryMode,
  type EngineSnapshot,
  type EqBand,
  type EqMode,
  type EqProfile,
  type Playlist,
  type QueueItem,
  type RecommendedTrack,
  type RepeatMode,
  type StorageMode,
  type TasteProfileSummary,
  type TidalDownloadJob,
  type TidalSearchTrack,
  type TidarrConfig,
  type TidarrStatus,
  type ToastItem,
  type Track,
  type UpnpCastMode,
  type UpnpDevice,
  type UpnpState,
  type UpnpTrackPayload,
} from './types/audio';
import { createUid } from './utils/format';
import {
  cloneBands,
  createDefaultEqBands,
  DEFAULT_EQ_PROFILES,
  getTrackFavoriteKey,
  matchEqProfileForGenres,
  sanitizeEqBands,
} from './utils/eq';
import { parseImportedPlaylist } from './utils/playlistIO';
import { PlayerShell } from './components/PlayerShell';

const TasteModal = lazy(() =>
  import('./components/TasteModal').then((m) => ({ default: m.TasteModal }))
);
const SignalModal = lazy(() =>
  import('./components/SignalModal').then((m) => ({ default: m.SignalModal }))
);
const UpnpModal = lazy(() =>
  import('./components/UpnpModal').then((m) => ({ default: m.UpnpModal }))
);

const INITIAL_SNAPSHOT: EngineSnapshot = {
  isPlaying: false,
  isLoading: false,
  currentTrackId: null,
  currentTime: 0,
  duration: 0,
  activeDeck: 'A',
  crossfade: {
    active: false,
    progress: 0,
    outgoingTrackId: null,
    incomingTrackId: null,
    outgoingDeck: 'A',
    incomingDeck: 'B',
    duration: 4.0,
  },
  vu: { left: 0, right: 0 },
  audioContextSampleRate: null,
  audioContextState: 'uninitialized',
  isGaplessArmed: false,
  activeGainDb: 0,
  eqEnabled: false,
  eqEffectivePreampDb: 0,
  outputDeviceId: '',
};

function isConsecutiveAlbumTrack(a: Track | undefined, b: Track | undefined): boolean {
  if (!a || !b) return false;
  if (!a.album || !b.album) return false;
  if (a.album.trim().toLowerCase() !== b.album.trim().toLowerCase()) return false;
  if (typeof a.trackNo !== 'number' || typeof b.trackNo !== 'number') return false;
  const discA = a.discNo ?? 1;
  const discB = b.discNo ?? 1;
  return discA === discB && b.trackNo === a.trackNo + 1;
}

function isSingleAlbumTrackList(list: Track[]): boolean {
  if (list.length < 2) return false;
  const firstAlbum = list[0]?.album?.trim().toLowerCase() || '';
  if (!firstAlbum || firstAlbum === 'unknown album') return false;
  return list.every((t) => (t.album?.trim().toLowerCase() || '') === firstAlbum);
}

function sortAlbumTracks<T extends { discNo?: number | null; trackNo?: number | null }>(list: T[]): T[] {
  return list
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const dA = typeof a.item.discNo === 'number' ? a.item.discNo : 1;
      const dB = typeof b.item.discNo === 'number' ? b.item.discNo : 1;
      if (dA !== dB) return dA - dB;
      const tA = typeof a.item.trackNo === 'number' ? a.item.trackNo : 9999;
      const tB = typeof b.item.trackNo === 'number' ? b.item.trackNo : 9999;
      if (tA !== tB) return tA - tB;
      return a.idx - b.idx;
    })
    .map((x) => x.item);
}

export const App: React.FC = () => {
  const [tracks, setTracks] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [activeView, setActiveView] = useState<string>('all');
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [currentQueueUid, setCurrentQueueUid] = useState<string | null>(null);

  const [volume, setVolume] = useState(0.85);
  const [muted, setMuted] = useState(false);
  const [crossfadeEnabled, setCrossfadeEnabled] = useState(true);
  const [crossfadeDuration, setCrossfadeDuration] = useState(4.0);
  const [crossfadeCurve, setCrossfadeCurve] = useState<CrossfadeCurve>('equal-power');
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>('off');

  const [silenceAwareCrossfade, setSilenceAwareCrossfade] = useState(true);
  const [autoGaplessAlbum, setAutoGaplessAlbum] = useState(false);
  const [autoGaplessUserToggled, setAutoGaplessUserToggled] = useState(false);
  const [replayGainEnabled, setReplayGainEnabled] = useState(false);
  const [eqEnabled, setEqEnabled] = useState(false);
  const [eqGains, setEqGains] = useState<number[]>([...DEFAULT_EQ_GAINS]);
  const [eqBands, setEqBands] = useState<EqBand[]>(() => createDefaultEqBands());
  const [eqPreampDb, setEqPreampDb] = useState(0);
  const [eqAutoPreamp, setEqAutoPreamp] = useState(true);
  const [eqMode, setEqMode] = useState<EqMode>('graphic');
  const [customEqProfiles, setCustomEqProfiles] = useState<EqProfile[]>([]);
  const [eqActiveProfileId, setEqActiveProfileId] = useState<string | null>('builtin:flat');
  const [eqAutoSwitchGenre, setEqAutoSwitchGenre] = useState(false);
  const [favoriteTrackKeys, setFavoriteTrackKeys] = useState<string[]>([]);
  const [eqOpen, setEqOpen] = useState(false);
  const [coverAccentEnabled, setCoverAccentEnabled] = useState(true);
  const [outputDeviceId, setOutputDeviceId] = useState('');
  const [searchFocusTick, setSearchFocusTick] = useState(0);
  const [autoplayEnabled, setAutoplayEnabled] = useState(true);
  const [autoplaySuppressedForAlbum, setAutoplaySuppressedForAlbum] = useState(false);
  const [discoveryMode, setDiscoveryMode] = useState<DiscoveryMode>('balanced');
  const [isLoadingAutoplay, setIsLoadingAutoplay] = useState(false);
  const [ephemeralTracks, setEphemeralTracks] = useState<Record<string, Track>>({});
  const [tasteModalOpen, setTasteModalOpen] = useState(false);
  const [tasteProfile, setTasteProfile] = useState<TasteProfileSummary | null>(null);
  const [tasteLoading, setTasteLoading] = useState(false);
  const [artistStack, setArtistStack] = useState<ArtistOpenRequest[]>([]);

  const [pendingPermissionIds, setPendingPermissionIds] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<EngineSnapshot>(INITIAL_SNAPSHOT);
  const [, setIsImporting] = useState(false);
  const [isImportingTidarrFolder, setIsImportingTidarrFolder] = useState(false);
  const [isOsDragging, setIsOsDragging] = useState(false);
  const [signalModalOpen, setSignalModalOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [tidarrStatus, setTidarrStatus] = useState<TidarrStatus | null>(null);
  const [tidalJobs, setTidalJobs] = useState<Record<string, TidalDownloadJob>>({});
  const [upnpDevices, setUpnpDevices] = useState<UpnpDevice[]>([]);
  const [upnpState, setUpnpState] = useState<UpnpState | null>(null);
  const [upnpCastMode, setUpnpCastMode] = useState<UpnpCastMode>('live-mix');
  const [upnpLanIps, setUpnpLanIps] = useState<string[]>([]);
  const [upnpModalOpen, setUpnpModalOpen] = useState(false);
  const [upnpScanning, setUpnpScanning] = useState(false);
  const [upnpDisplayTime, setUpnpDisplayTime] = useState(0);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('onda-theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const playlistImportRef = useRef<HTMLInputElement | null>(null);
  const memoryFilesRef = useRef<Map<string, File>>(new Map());
  const engineRef = useRef<AudioEngine | null>(null);
  const dragDepthRef = useRef(0);

  // Latest state refs for AudioEngine async callbacks
  const tracksRef = useRef<Track[]>(tracks);
  const queueRef = useRef<QueueItem[]>(queue);
  const currentQueueUidRef = useRef<string | null>(currentQueueUid);
  const shuffleRef = useRef<boolean>(shuffle);
  const repeatRef = useRef<RepeatMode>(repeat);
  const autoGaplessRef = useRef<boolean>(autoGaplessAlbum);
  const autoplayEnabledRef = useRef<boolean>(autoplayEnabled);
  const autoplaySuppressedForAlbumRef = useRef<boolean>(autoplaySuppressedForAlbum);
  const discoveryModeRef = useRef<DiscoveryMode>(discoveryMode);
  const ephemeralTracksRef = useRef<Record<string, Track>>(ephemeralTracks);
  const autoplayReqSeqRef = useRef<number>(0);
  const autoplayAbortRef = useRef<AbortController | null>(null);
  const playRequestSeqRef = useRef<number>(0);
  const lastAutoplayFailRef = useRef<Map<string, number>>(new Map());
  const sessionHistoryRef = useRef<
    Array<{ title: string; artist: string; skipped: boolean; completionRatio: number }>
  >([]);
  const activeListenRef = useRef<{
    trackId: string;
    title: string;
    artist: string;
    album: string;
    genre: string[];
    duration: number;
    maxTime: number;
    isAutoplay: boolean;
    source: 'manual' | 'autoplay' | 'queue';
    previousArtist: string | null;
    previousTitle: string | null;
  } | null>(null);
  const bootstrappedRef = useRef<boolean>(false);
  const queueSourceViewRef = useRef<string | null>(null);
  const snapshotCurrentTrackIdRef = useRef<string | null>(snapshot.currentTrackId);
  const pendingAutoPlayTidalIdRef = useRef<string | null>(null);
  const upnpStateRef = useRef<UpnpState | null>(upnpState);
  const upnpCastModeRef = useRef<UpnpCastMode>(upnpCastMode);
  const upnpLiveWsRef = useRef<WebSocket | null>(null);
  const upnpVolTimerRef = useRef<number | null>(null);
  const upnpLastTimeUpdateRef = useRef<number>(Date.now());
  const castTrackByIdRef = useRef<((trackId: string, seekSeconds?: number) => Promise<void>) | null>(null);
  const pickNextQueueItemRef = useRef<((isAuto: boolean) => QueueItem | null) | null>(null);

  upnpStateRef.current = upnpState;
  upnpCastModeRef.current = upnpCastMode;

  tracksRef.current = tracks;
  queueRef.current = queue;
  currentQueueUidRef.current = currentQueueUid;
  shuffleRef.current = shuffle;
  repeatRef.current = repeat;
  autoGaplessRef.current = autoGaplessAlbum;
  autoplayEnabledRef.current = autoplayEnabled;
  autoplaySuppressedForAlbumRef.current = autoplaySuppressedForAlbum;
  discoveryModeRef.current = discoveryMode;
  ephemeralTracksRef.current = ephemeralTracks;
  snapshotCurrentTrackIdRef.current = snapshot.currentTrackId;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('onda-theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (
      message: string,
      opts?: { tone?: ToastItem['tone']; actionLabel?: string; onAction?: () => void; durationMs?: number }
    ) => {
      const id = createUid('toast');
      setToasts((prev) => [
        ...prev.slice(-2),
        { id, message, tone: opts?.tone, actionLabel: opts?.actionLabel, onAction: opts?.onAction },
      ]);
      const delay = opts?.durationMs ?? (opts?.onAction ? 6000 : 3200);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, delay);
    },
    []
  );

  const tracksById = useMemo(() => {
    const map = new Map<string, Track>();
    for (const [id, t] of Object.entries(ephemeralTracks)) map.set(id, t);
    for (const t of tracks) map.set(t.id, t);
    return map;
  }, [tracks, ephemeralTracks]);

  const findTrackById = useCallback((id: string | null | undefined): Track | undefined => {
    if (!id) return undefined;
    return tracksRef.current.find((t) => t.id === id) || ephemeralTracksRef.current[id];
  }, []);

  const activePlaylist = useMemo(
    () =>
      activeView === 'all' || activeView === 'tidal' || activeView === 'artist'
        ? null
        : playlists.find((p) => p.id === activeView) || null,
    [activeView, playlists]
  );

  const activeArtist = artistStack.length > 0 ? artistStack[artistStack.length - 1] : null;

  const visibleTracks = useMemo(() => {
    if (!activePlaylist) return tracks;
    return activePlaylist.trackIds
      .map((id) => tracksById.get(id))
      .filter((t): t is Track => Boolean(t));
  }, [activePlaylist, tracks, tracksById]);

  const resolveTrackSource = useCallback(
    async (
      trackId: string,
      requestPermission = true,
      prevTrackId?: string | null
    ): Promise<ResolvedTrackSource | null> => {
      const track = findTrackById(trackId);
      if (!track) return null;

      const prevTrack = prevTrackId ? findTrackById(prevTrackId) : undefined;
      const isGaplessAlbum = Boolean(
        autoGaplessRef.current && isConsecutiveAlbumTrack(prevTrack, track)
      );

      const gainDb =
        typeof track.replayGainDb === 'number'
          ? track.replayGainDb
          : typeof track.estimatedGainDb === 'number'
            ? track.estimatedGainDb
            : 0;

      const extra = {
        durationHint: track.duration,
        replayGainDb: gainDb,
        leadInSeconds: track.leadInSeconds ?? 0,
        trailOutSeconds: track.trailOutSeconds ?? 0,
        isGaplessAlbum,
      };

      const memFile = memoryFilesRef.current.get(trackId);
      if (memFile) {
        return { trackId, file: memFile, ...extra };
      }

      if (track.serverFilePath) {
        return { trackId, url: buildLocalAudioUrl(track.serverFilePath), ...extra };
      }

      if (track.streamUrl) {
        return { trackId, url: track.streamUrl, ...extra };
      }

      if (track.downloadState === 'stream-only' && track.tidalId) {
        return { trackId, url: buildTidalPlayUrl(track.tidalId), ...extra };
      }

      if (track.downloadState === 'downloading') {
        if (requestPermission) {
          pushToast(`"${track.title}" is still downloading via Tidarr…`, { tone: 'info' });
        }
        return null;
      }

      const res = await resolveStoredFile(trackId, requestPermission);
      if (res.status === 'ok') {
        return { trackId, file: res.file, ...extra };
      }
      if (res.status === 'permission-needed') {
        pushToast(`Permission needed to read "${track.title}". Click Restore file access above.`, {
          tone: 'warn',
        });
        return null;
      }
      pushToast(`File for "${track.title}" is no longer available.`, { tone: 'error' });
      return null;
    },
    [pushToast]
  );

  const pickNextQueueItem = useCallback((isAuto: boolean): QueueItem | null => {
    const q = queueRef.current;
    if (q.length === 0) return null;
    const curIdx = q.findIndex((item) => item.uid === currentQueueUidRef.current);

    if (shuffleRef.current && q.length > 1) {
      const remainingManual = q
        .slice(curIdx >= 0 ? curIdx + 1 : 0)
        .filter((i) => !i.isAutoplay);
      if (remainingManual.length > 0) {
        return remainingManual[Math.floor(Math.random() * remainingManual.length)] || null;
      }
      // Once in Autoplay recommendations, keep ranked artist-diversity order
      if (curIdx >= 0 && curIdx < q.length - 1) {
        return q[curIdx + 1];
      }
      const candidates = q.filter((_, i) => i !== curIdx && !q[i].isAutoplay);
      if (candidates.length > 0) {
        return candidates[Math.floor(Math.random() * candidates.length)] || null;
      }
    }

    if (curIdx >= 0 && curIdx < q.length - 1) {
      return q[curIdx + 1];
    }
    if (curIdx === -1) {
      return q[0];
    }
    if (repeatRef.current === 'all' || (!isAuto && q.length > 1)) {
      return q[0];
    }
    return null;
  }, []);

  // Initialize AudioEngine once
  useEffect(() => {
    const engine = new AudioEngine({
      onSnapshot: (snap) => setSnapshot(snap),
      onRequestNextTrack: async (isAutoAdvance) => {
        const nextItem = pickNextQueueItem(isAutoAdvance);
        if (!nextItem) return null;
        const resolved = await resolveTrackSource(
          nextItem.trackId,
          false,
          snapshotCurrentTrackIdRef.current
        );
        return resolved ? { ...resolved, queueUid: nextItem.uid } : null;
      },
      onAutoAdvanceCommitted: (trackId, queueUid) => {
        const q = queueRef.current;
        let match = queueUid ? q.find((item) => item.uid === queueUid) : undefined;
        if (!match) {
          const curIdx = q.findIndex((item) => item.uid === currentQueueUidRef.current);
          match = q.slice(curIdx + 1).find((item) => item.trackId === trackId);
        }
        if (!match) {
          match = q.find((item) => item.trackId === trackId);
        }
        if (match) {
          currentQueueUidRef.current = match.uid;
          setCurrentQueueUid(match.uid);
        }
      },
      onTrackEndedNoNext: () => {
        // Keep current track displayed at rest
      },
      onError: (msg) => pushToast(msg, { tone: 'error' }),
    });

    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [pickNextQueueItem, resolveTrackSource, pushToast]);

  // Sync engine config when controls change
  useEffect(() => {
    engineRef.current?.configure({
      volume,
      muted,
      crossfadeEnabled,
      crossfadeDuration,
      crossfadeCurve,
      repeatOne: repeat === 'one',
      silenceAwareCrossfade,
      autoGaplessAlbum,
      replayGainEnabled,
      eqEnabled,
      eqBands,
      eqPreampDb,
      eqAutoPreamp,
    });
  }, [
    volume,
    muted,
    crossfadeEnabled,
    crossfadeDuration,
    crossfadeCurve,
    repeat,
    silenceAwareCrossfade,
    autoGaplessAlbum,
    replayGainEnabled,
    eqEnabled,
    eqBands,
    eqPreampDb,
    eqAutoPreamp,
  ]);

  // Re-evaluate preload/auto-crossfade AFTER React commits updated queue/tracks refs
  useEffect(() => {
    engineRef.current?.invalidatePreload();
  }, [
    queue,
    tracks,
    currentQueueUid,
    shuffle,
    repeat,
    crossfadeEnabled,
    crossfadeDuration,
    silenceAwareCrossfade,
    autoGaplessAlbum,
  ]);

  // Hydrate library, playlists, and settings from IndexedDB
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [savedTracks, savedPlaylists, savedSettings, savedEqProfiles] = await Promise.all([
          loadAllTracks(),
          loadAllPlaylists(),
          loadSettings(),
          loadAllEqProfiles().catch(() => [] as EqProfile[]),
        ]);
        if (cancelled) return;

        setTracks(savedTracks);
        setPlaylists(savedPlaylists);
        setCustomEqProfiles(
          savedEqProfiles.map((p) => ({
            ...p,
            bands: sanitizeEqBands(p.bands),
          }))
        );

        if (savedSettings.volume !== undefined) setVolume(savedSettings.volume);
        if (savedSettings.muted !== undefined) setMuted(savedSettings.muted);
        if (savedSettings.crossfadeEnabled !== undefined) setCrossfadeEnabled(savedSettings.crossfadeEnabled);
        if (savedSettings.crossfadeDuration !== undefined) setCrossfadeDuration(savedSettings.crossfadeDuration);
        if (savedSettings.crossfadeCurve !== undefined) setCrossfadeCurve(savedSettings.crossfadeCurve);
        if (savedSettings.shuffle !== undefined) setShuffle(savedSettings.shuffle);
        if (savedSettings.repeat !== undefined) setRepeat(savedSettings.repeat);
        if (savedSettings.silenceAwareCrossfade !== undefined)
          setSilenceAwareCrossfade(savedSettings.silenceAwareCrossfade);
        if (savedSettings.autoGaplessUserToggled === true) {
          setAutoGaplessUserToggled(true);
          if (savedSettings.autoGaplessAlbum !== undefined) {
            setAutoGaplessAlbum(savedSettings.autoGaplessAlbum);
          }
        }
        if (savedSettings.replayGainEnabled !== undefined)
          setReplayGainEnabled(savedSettings.replayGainEnabled);
        if (savedSettings.eqEnabled !== undefined) setEqEnabled(savedSettings.eqEnabled);
        if (Array.isArray(savedSettings.eqGains) && savedSettings.eqGains.length === 10)
          setEqGains(savedSettings.eqGains);
        if (Array.isArray(savedSettings.eqBands) && savedSettings.eqBands.length === 10) {
          const sanitized = sanitizeEqBands(savedSettings.eqBands, savedSettings.eqGains);
          setEqBands(sanitized);
          setEqGains(sanitized.map((b) => b.gain));
        } else if (Array.isArray(savedSettings.eqGains) && savedSettings.eqGains.length === 10) {
          setEqBands(createDefaultEqBands(savedSettings.eqGains));
        }
        if (typeof savedSettings.eqPreampDb === 'number') setEqPreampDb(savedSettings.eqPreampDb);
        if (typeof savedSettings.eqAutoPreamp === 'boolean') setEqAutoPreamp(savedSettings.eqAutoPreamp);
        if (savedSettings.eqMode === 'graphic' || savedSettings.eqMode === 'parametric') {
          setEqMode(savedSettings.eqMode);
        }
        if (savedSettings.eqActiveProfileId !== undefined) {
          setEqActiveProfileId(savedSettings.eqActiveProfileId);
        }
        if (typeof savedSettings.eqAutoSwitchGenre === 'boolean') {
          setEqAutoSwitchGenre(savedSettings.eqAutoSwitchGenre);
        }
        if (Array.isArray(savedSettings.favoriteTrackKeys)) {
          setFavoriteTrackKeys(savedSettings.favoriteTrackKeys);
        }
        if (savedSettings.coverAccentEnabled !== undefined)
          setCoverAccentEnabled(savedSettings.coverAccentEnabled);
        if (savedSettings.outputDeviceId) {
          setOutputDeviceId(savedSettings.outputDeviceId);
          void engineRef.current?.setOutputDevice(savedSettings.outputDeviceId);
        }
        if (savedSettings.autoplayEnabled !== undefined) {
          setAutoplayEnabled(savedSettings.autoplayEnabled);
        }
        if (
          savedSettings.discoveryMode === 'familiar' ||
          savedSettings.discoveryMode === 'balanced' ||
          savedSettings.discoveryMode === 'discover'
        ) {
          setDiscoveryMode(savedSettings.discoveryMode);
        }

        if (savedSettings.activeView) {
          const exists =
            savedSettings.activeView === 'all' ||
            savedSettings.activeView === 'tidal' ||
            savedPlaylists.some((p) => p.id === savedSettings.activeView);
          if (exists) setActiveView(savedSettings.activeView);
        }
        if (savedSettings.queue?.length) {
          const validIds = new Set(savedTracks.map((t) => t.id));
          const cleaned = savedSettings.queue.filter((q) => validIds.has(q.trackId));
          setQueue(cleaned);
          if (
            savedSettings.currentQueueUid &&
            cleaned.some((q) => q.uid === savedSettings.currentQueueUid)
          ) {
            setCurrentQueueUid(savedSettings.currentQueueUid);
          }
        }

        // Check for file handles needing read permission after reload
        const handleTracks = savedTracks.filter((t) => t.storageMode === 'handle').map((t) => t.id);
        if (handleTracks.length > 0) {
          const pending = await listPendingHandleTrackIds(handleTracks);
          if (!cancelled && pending.length > 0) {
            setPendingPermissionIds(pending);
          }
        }
      } catch {
        // Proceed cleanly if storage unavailable
      } finally {
        if (!cancelled) setHydrated(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Persist settings on changes
  useEffect(() => {
    if (!hydrated) return;
    void saveSettings({
      volume,
      muted,
      crossfadeEnabled,
      crossfadeDuration,
      crossfadeCurve,
      shuffle,
      repeat,
      queue,
      currentQueueUid,
      activeView,
      silenceAwareCrossfade,
      autoGaplessAlbum,
      autoGaplessUserToggled,
      replayGainEnabled,
      eqEnabled,
      eqGains,
      eqBands,
      eqPreampDb,
      eqAutoPreamp,
      eqMode,
      eqActiveProfileId,
      eqAutoSwitchGenre,
      favoriteTrackKeys,
      coverAccentEnabled,
      outputDeviceId,
      autoplayEnabled,
      discoveryMode,
    });
  }, [
    hydrated,
    volume,
    muted,
    crossfadeEnabled,
    crossfadeDuration,
    crossfadeCurve,
    shuffle,
    repeat,
    queue,
    currentQueueUid,
    activeView,
    silenceAwareCrossfade,
    autoGaplessAlbum,
    autoGaplessUserToggled,
    replayGainEnabled,
    eqEnabled,
    eqGains,
    eqBands,
    eqPreampDb,
    eqAutoPreamp,
    eqMode,
    eqActiveProfileId,
    eqAutoSwitchGenre,
    favoriteTrackKeys,
    coverAccentEnabled,
    outputDeviceId,
    autoplayEnabled,
    discoveryMode,
  ]);

  const handleRestorePermissions = async () => {
    if (pendingPermissionIds.length === 0) return;
    const { granted, remaining } = await restoreHandlePermissions(pendingPermissionIds);
    for (const [id, file] of granted.entries()) {
      memoryFilesRef.current.set(id, file);
    }
    if (remaining === 0) {
      setPendingPermissionIds([]);
      pushToast(`Restored access to ${granted.size} ${granted.size === 1 ? 'file' : 'files'}.`);
    } else {
      pushToast(`Restored ${granted.size}; ${remaining} still need permission.`, { tone: 'warn' });
      const stillPending = await listPendingHandleTrackIds(pendingPermissionIds);
      setPendingPermissionIds(stillPending);
    }
  };

  const playQueueItem = useCallback(
    async (uid: string, allowCrossfade = true) => {
      const item = queueRef.current.find((q) => q.uid === uid);
      if (!item) return;
      const reqSeq = ++playRequestSeqRef.current;
      currentQueueUidRef.current = uid;
      setCurrentQueueUid(uid);
      if (upnpStateRef.current?.connected && upnpStateRef.current.mode === 'direct-file' && castTrackByIdRef.current) {
        if (reqSeq !== playRequestSeqRef.current) return;
        await castTrackByIdRef.current(item.trackId, 0);
        return;
      }
      const src = await resolveTrackSource(item.trackId, true, snapshotCurrentTrackIdRef.current);
      if (!src || reqSeq !== playRequestSeqRef.current) return;
      await engineRef.current?.playTrack({ ...src, queueUid: uid }, allowCrossfade);
    },
    [resolveTrackSource]
  );

  const getEqFrequencyResponse = useCallback(
    (freqHz: Float32Array<ArrayBuffer>) => {
      return engineRef.current?.getEqFrequencyResponse(freqHz) ?? null;
    },
    []
  );

  const allEqProfiles = useMemo(
    () => [...DEFAULT_EQ_PROFILES, ...customEqProfiles],
    [customEqProfiles]
  );

  const handleChangeEqBand = useCallback((idx: number, patch: Partial<EqBand>) => {
    setEqBands((prev) => {
      const next = prev.map((b, i) => (i === idx ? { ...b, ...patch } : b));
      setEqGains(next.map((b) => b.gain));
      return next;
    });
    setEqActiveProfileId(null);
  }, []);

  const handleSelectEqProfile = useCallback(
    (profileId: string, silent = false) => {
      const found = allEqProfiles.find((p) => p.id === profileId);
      if (!found) return;
      const cloned = cloneBands(sanitizeEqBands(found.bands));
      setEqBands(cloned);
      setEqGains(cloned.map((b) => b.gain));
      setEqPreampDb(found.preampDb);
      setEqAutoPreamp(found.autoPreamp);
      setEqActiveProfileId(found.id);
      if (!silent) {
        if (!eqEnabled) setEqEnabled(true);
        pushToast(`EQ profile: ${found.name}`);
      }
    },
    [allEqProfiles, eqEnabled, pushToast]
  );

  const handleSaveEqProfile = useCallback(
    (name: string, genreTags: string[], overwriteId?: string) => {
      const now = Date.now();
      const id = overwriteId || createUid('eqp');
      const profile: EqProfile = {
        id,
        name,
        genreTags,
        preampDb: eqPreampDb,
        autoPreamp: eqAutoPreamp,
        mode: eqMode,
        bands: cloneBands(eqBands),
        builtIn: false,
        updatedAt: now,
      };
      setCustomEqProfiles((prev) => {
        const exists = prev.some((p) => p.id === id);
        return exists ? prev.map((p) => (p.id === id ? profile : p)) : [...prev, profile];
      });
      setEqActiveProfileId(id);
      void saveEqProfile(profile).catch(() => {});
      pushToast(`Saved EQ profile "${name}".`);
    },
    [eqAutoPreamp, eqBands, eqMode, eqPreampDb, pushToast]
  );

  const handleDeleteEqProfile = useCallback(
    (profileId: string) => {
      const target = customEqProfiles.find((p) => p.id === profileId);
      if (!target) return;
      setCustomEqProfiles((prev) => prev.filter((p) => p.id !== profileId));
      if (eqActiveProfileId === profileId) {
        setEqActiveProfileId(null);
      }
      void deleteEqProfile(profileId).catch(() => {});
      pushToast(`Deleted EQ profile "${target.name}".`);
    },
    [customEqProfiles, eqActiveProfileId, pushToast]
  );

  const handleResetEq = useCallback(() => {
    const flat = createDefaultEqBands();
    setEqBands(flat);
    setEqGains([...DEFAULT_EQ_GAINS]);
    setEqPreampDb(0);
    setEqAutoPreamp(true);
    setEqActiveProfileId('builtin:flat');
  }, []);

  const handleToggleFavoriteTrack = useCallback(
    (track: Track | null) => {
      if (!track) return;
      const key = getTrackFavoriteKey(track);
      setFavoriteTrackKeys((prev) => {
        if (prev.includes(key)) {
          return prev.filter((k) => k !== key);
        }
        return [...prev, key];
      });
    },
    []
  );

  const lastGenreAutoTrackIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hydrated || !eqAutoSwitchGenre || !eqEnabled || !snapshot.currentTrackId) return;
    const tr = findTrackById(snapshot.currentTrackId);
    if (!tr) return;
    if (lastGenreAutoTrackIdRef.current === tr.id) return;
    lastGenreAutoTrackIdRef.current = tr.id;
    const matched = matchEqProfileForGenres(allEqProfiles, tr.genre);
    if (matched && matched.id !== eqActiveProfileId) {
      const cloned = cloneBands(sanitizeEqBands(matched.bands));
      setEqBands(cloned);
      setEqGains(cloned.map((b) => b.gain));
      setEqPreampDb(matched.preampDb);
      setEqAutoPreamp(matched.autoPreamp);
      setEqActiveProfileId(matched.id);
      pushToast(`Auto EQ: ${matched.name}`);
    }
  }, [allEqProfiles, eqActiveProfileId, eqAutoSwitchGenre, eqEnabled, findTrackById, hydrated, pushToast, snapshot.currentTrackId]);

  // Import helper with duplicate detection for OS drag-and-drop and file picker
  const importAudioEntries = useCallback(
    async (
      entries: Array<{ file: File; handle: FileSystemFileHandle | null }>,
      target:
        | { kind: 'library' }
        | { kind: 'playlist'; playlistId: string }
        | { kind: 'queue'; index: number }
        | { kind: 'deck' }
    ) => {
      if (entries.length === 0) {
        pushToast('No supported audio files found.', { tone: 'warn' });
        return;
      }

      setIsImporting(true);
      try {
        const existingByKey = new Map<string, Track>();
        for (const t of tracksRef.current) {
          existingByKey.set(`${t.fileName.toLowerCase()}::${t.fileSize}`, t);
        }

        const resolvedTracks: Track[] = [];
        const brandNewTracks: Track[] = [];
        const analysisQueue: Array<{ track: Track; file: File }> = [];
        let duplicateCount = 0;

        for (const entry of entries) {
          const dupKey = `${entry.file.name.toLowerCase()}::${entry.file.size}`;
          const existing = existingByKey.get(dupKey);
          if (existing) {
            duplicateCount++;
            memoryFilesRef.current.set(existing.id, entry.file);
            resolvedTracks.push(existing);
            continue;
          }

          const storageMode: StorageMode = entry.handle
            ? 'handle'
            : entry.file.size <= MAX_PERSISTED_BLOB_BYTES
              ? 'blob'
              : 'memory';

          // Parse lightweight metadata first so tracks enter queue immediately without blocking playback/crossfade
          const track = await parseAudioTrack(entry.file, storageMode, { skipAnalysis: true });
          memoryFilesRef.current.set(track.id, entry.file);
          existingByKey.set(dupKey, track);
          await saveTrackRecord(track, entry.file, entry.handle).catch(() => {
            // Keep working in-session if storage quota exceeded
          });
          brandNewTracks.push(track);
          resolvedTracks.push(track);
          analysisQueue.push({ track, file: entry.file });
        }

        if (brandNewTracks.length > 0) {
          tracksRef.current = [...tracksRef.current, ...brandNewTracks];
          setTracks((prev) => [...prev, ...brandNewTracks]);
        }

        const resolvedIds = resolvedTracks.map((t) => t.id);
        const dupSuffix =
          duplicateCount > 0
            ? ` (${duplicateCount} duplicate${duplicateCount === 1 ? '' : 's'} reused)`
            : '';

        const isActiveSession =
          Boolean(snapshotCurrentTrackIdRef.current) || queueRef.current.length > 0;

        if (target.kind === 'playlist') {
          setPlaylists((prev) =>
            prev.map((pl) => {
              if (pl.id !== target.playlistId) return pl;
              const existingSet = new Set(pl.trackIds);
              const uniqueToAdd = resolvedIds.filter((id) => !existingSet.has(id));
              if (uniqueToAdd.length === 0) return pl;
              const updated: Playlist = {
                ...pl,
                trackIds: [...pl.trackIds, ...uniqueToAdd],
                updatedAt: Date.now(),
              };
              void savePlaylist(updated);
              return updated;
            })
          );
          const shouldAutoQueue =
            isActiveSession &&
            (target.playlistId === activeView || target.playlistId === queueSourceViewRef.current);
          if (shouldAutoQueue && resolvedIds.length > 0) {
            const newItems: QueueItem[] = resolvedIds.map((trackId) => ({
              uid: createUid('q'),
              trackId,
            }));
            const nextQueue = [...queueRef.current, ...newItems];
            queueRef.current = nextQueue;
            setQueue(nextQueue);
            engineRef.current?.invalidatePreload();
          }
          const plName = playlists.find((p) => p.id === target.playlistId)?.name || 'playlist';
          pushToast(
            shouldAutoQueue && resolvedIds.length > 0
              ? `Added to ${plName} and queued next${dupSuffix}.`
              : `Added to ${plName}${dupSuffix}.`
          );
        } else if (target.kind === 'queue') {
          const newItems: QueueItem[] = resolvedIds.map((trackId) => ({
            uid: createUid('q'),
            trackId,
          }));
          const copy = [...queueRef.current];
          let idx = Math.max(0, Math.min(copy.length, target.index));
          if (
            copy.length === 1 &&
            currentQueueUidRef.current === copy[0].uid &&
            idx === 0
          ) {
            idx = 1;
          }
          copy.splice(idx, 0, ...newItems);
          queueRef.current = copy;
          setQueue(copy);
          engineRef.current?.invalidatePreload();
          pushToast(`Queued ${newItems.length} ${newItems.length === 1 ? 'track' : 'tracks'}${dupSuffix}.`);
        } else if (target.kind === 'deck') {
          if (queueSourceViewRef.current === null) {
            queueSourceViewRef.current = activePlaylist?.id ?? 'all';
          }
          const newItems: QueueItem[] = resolvedIds.map((trackId) => ({
            uid: createUid('q'),
            trackId,
          }));
          const firstItem = newItems[0];
          const nextQueue = [...queueRef.current, ...newItems];
          queueRef.current = nextQueue;
          currentQueueUidRef.current = firstItem.uid;
          setQueue(nextQueue);
          setCurrentQueueUid(firstItem.uid);
          engineRef.current?.invalidatePreload();
          const firstSrc = await resolveTrackSource(firstItem.trackId, true);
          if (firstSrc) {
            await engineRef.current?.playTrack({ ...firstSrc, queueUid: firstItem.uid }, true);
          }
          pushToast(`Playing ${resolvedTracks[0].title}${dupSuffix}.`);
        } else {
          if (activePlaylist) {
            setPlaylists((prev) =>
              prev.map((pl) => {
                if (pl.id !== activePlaylist.id) return pl;
                const existingSet = new Set(pl.trackIds);
                const uniqueToAdd = resolvedIds.filter((id) => !existingSet.has(id));
                if (uniqueToAdd.length === 0) return pl;
                const updated: Playlist = {
                  ...pl,
                  trackIds: [...pl.trackIds, ...uniqueToAdd],
                  updatedAt: Date.now(),
                };
                void savePlaylist(updated);
                return updated;
              })
            );
          }
          const shouldAutoQueue = isActiveSession && resolvedIds.length > 0;
          if (shouldAutoQueue) {
            const newItems: QueueItem[] = resolvedIds.map((trackId) => ({
              uid: createUid('q'),
              trackId,
            }));
            const nextQueue = [...queueRef.current, ...newItems];
            queueRef.current = nextQueue;
            setQueue(nextQueue);
            engineRef.current?.invalidatePreload();
          }
          if (shouldAutoQueue) {
            const count = resolvedIds.length;
            pushToast(
              `Added ${count} ${count === 1 ? 'track' : 'tracks'} and queued next${dupSuffix}.`
            );
          } else if (brandNewTracks.length === 0 && duplicateCount > 0) {
            pushToast(
              `${duplicateCount} duplicate ${duplicateCount === 1 ? 'file' : 'files'} already in library.`,
              { tone: 'info' }
            );
          } else if (activePlaylist) {
            pushToast(`Added ${brandNewTracks.length} to ${activePlaylist.name}${dupSuffix}.`);
          } else {
            pushToast(
              `Imported ${brandNewTracks.length} ${brandNewTracks.length === 1 ? 'track' : 'tracks'}${dupSuffix}.`
            );
          }
        }

        // Run waveform / silence / loudness analysis in the background without blocking queue/crossfade
        if (analysisQueue.length > 0) {
          void (async () => {
            for (const { track, file } of analysisQueue) {
              try {
                const analysis = await analyzeAudioFile(file, track.duration);
                const current = tracksRef.current.find((t) => t.id === track.id);
                if (!current) continue;
                const updated: Track = {
                  ...current,
                  waveformPeaks: analysis.peaks,
                  leadInSeconds: analysis.leadInSeconds,
                  trailOutSeconds: analysis.trailOutSeconds,
                  estimatedGainDb: analysis.estimatedGainDb,
                };
                tracksRef.current = tracksRef.current.map((t) => (t.id === track.id ? updated : t));
                setTracks((prev) => prev.map((t) => (t.id === track.id ? updated : t)));
                const effectiveGain =
                  typeof updated.replayGainDb === 'number'
                    ? updated.replayGainDb
                    : updated.estimatedGainDb ?? null;
                engineRef.current?.updateTrackAnalysis(
                  track.id,
                  analysis.leadInSeconds,
                  analysis.trailOutSeconds,
                  effectiveGain
                );
                await updateTrackMetadata(updated).catch(() => {});
              } catch {
                // Keep fallback waveform if background analysis fails
              }
            }
          })();
        }
      } finally {
        setIsImporting(false);
      }
    },
    [activePlaylist, activeView, playlists, pushToast, resolveTrackSource]
  );

  // Global drag indicator
  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        dragDepthRef.current += 1;
        setIsOsDragging(true);
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    const onDragLeave = () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsOsDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      dragDepthRef.current = 0;
      setIsOsDragging(false);
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  const handleTogglePlay = useCallback(async () => {
    if (upnpStateRef.current?.connected && upnpStateRef.current.mode === 'direct-file') {
      const st = upnpStateRef.current;
      if (st.currentTrackId) {
        const nextAction = st.transportState === 'PLAYING' ? 'pause' : 'play';
        try {
          const next = await controlUpnp(nextAction);
          setUpnpState(next);
        } catch (err) {
          pushToast(err instanceof Error ? err.message : 'UPnP control failed.', { tone: 'error' });
        }
        return;
      }
      if (queue.length > 0) {
        await playQueueItem(currentQueueUid || queue[0].uid, false);
        return;
      }
      if (visibleTracks.length > 0) {
        const items = visibleTracks.map((t) => ({ uid: createUid('q'), trackId: t.id }));
        queueSourceViewRef.current = activePlaylist?.id ?? 'all';
        queueRef.current = items;
        setQueue(items);
        await playQueueItem(items[0].uid, false);
      }
      return;
    }

    if (snapshot.currentTrackId) {
      await engineRef.current?.togglePlay();
      return;
    }
    if (queue.length > 0) {
      const target = currentQueueUid || queue[0].uid;
      await playQueueItem(target, false);
      return;
    }
    if (visibleTracks.length > 0) {
      const items = visibleTracks.map((t) => ({ uid: createUid('q'), trackId: t.id }));
      queueSourceViewRef.current = activePlaylist?.id ?? 'all';
      queueRef.current = items;
      setQueue(items);
      const src = await resolveTrackSource(items[0].trackId, true);
      if (src) {
        currentQueueUidRef.current = items[0].uid;
        setCurrentQueueUid(items[0].uid);
        await engineRef.current?.playTrack({ ...src, queueUid: items[0].uid }, false);
      }
    } else {
      fileInputRef.current?.click();
    }
  }, [snapshot.currentTrackId, queue, currentQueueUid, visibleTracks, activePlaylist, playQueueItem, resolveTrackSource]);

  const handleNext = useCallback(async () => {
    const nextItem = pickNextQueueItem(false);
    if (!nextItem) return;
    await playQueueItem(nextItem.uid, true);
  }, [pickNextQueueItem, playQueueItem]);

  const handlePrev = useCallback(async () => {
    const isDirect = Boolean(upnpStateRef.current?.connected && upnpStateRef.current.mode === 'direct-file');
    const activeTime = isDirect ? upnpDisplayTime : snapshot.currentTime;
    if (activeTime > 4) {
      if (isDirect) {
        void controlUpnp('seek', 0).then(setUpnpState).catch(() => {});
        setUpnpDisplayTime(0);
      } else {
        engineRef.current?.seek(0);
      }
      return;
    }
    const q = queueRef.current;
    if (q.length === 0) return;
    const curIdx = q.findIndex((item) => item.uid === currentQueueUidRef.current);
    const prevIdx = curIdx > 0 ? curIdx - 1 : repeatRef.current === 'all' ? q.length - 1 : 0;
    await playQueueItem(q[prevIdx].uid, true);
  }, [snapshot.currentTime, upnpDisplayTime, playQueueItem]);

  // Windows Media Session API (media keys & OS overlay)
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const activeTrack = snapshot.currentTrackId ? tracksById.get(snapshot.currentTrackId) : null;

    if (activeTrack) {
      ms.metadata = new MediaMetadata({
        title: activeTrack.title,
        artist: activeTrack.artist,
        album: activeTrack.album || 'Onda Lossless',
        artwork: activeTrack.artworkUrl
          ? [{ src: activeTrack.artworkUrl, sizes: '256x256', type: 'image/webp' }]
          : [],
      });
    } else {
      ms.metadata = null;
    }

    ms.playbackState = snapshot.isPlaying ? 'playing' : snapshot.currentTrackId ? 'paused' : 'none';

    if (typeof ms.setPositionState === 'function' && snapshot.duration > 0) {
      try {
        ms.setPositionState({
          duration: snapshot.duration,
          playbackRate: 1,
          position: Math.min(snapshot.duration, Math.max(0, snapshot.currentTime)),
        });
      } catch {
        // ignore invalid timing transient
      }
    }
  }, [snapshot.currentTrackId, snapshot.isPlaying, snapshot.duration, snapshot.currentTime, tracksById]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // unsupported action
      }
    };
    safeSet('play', () => void engineRef.current?.resume());
    safeSet('pause', () => void engineRef.current?.pause());
    safeSet('stop', () => engineRef.current?.stop());
    safeSet('nexttrack', () => void handleNext());
    safeSet('previoustrack', () => void handlePrev());
    safeSet('seekbackward', (d) => engineRef.current?.seek(Math.max(0, snapshot.currentTime - (d.seekOffset || 10))));
    safeSet('seekforward', (d) => engineRef.current?.seek(snapshot.currentTime + (d.seekOffset || 10)));
    safeSet('seekto', (d) => {
      if (typeof d.seekTime === 'number') engineRef.current?.seek(d.seekTime);
    });
  }, [handleNext, handlePrev, snapshot.currentTime]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchFocusTick((n) => n + 1);
        return;
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        void handleTogglePlay();
      } else if (e.shiftKey && e.code === 'ArrowRight') {
        e.preventDefault();
        void handleNext();
      } else if (e.shiftKey && e.code === 'ArrowLeft') {
        e.preventDefault();
        void handlePrev();
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        engineRef.current?.seek(snapshot.currentTime + 5);
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        engineRef.current?.seek(Math.max(0, snapshot.currentTime - 5));
      } else if (e.code === 'ArrowUp') {
        e.preventDefault();
        setMuted(false);
        setVolume((v) => Math.min(1, Number((v + 0.05).toFixed(2))));
      } else if (e.code === 'ArrowDown') {
        e.preventDefault();
        setVolume((v) => Math.max(0, Number((v - 0.05).toFixed(2))));
      } else if (e.key.toLowerCase() === 'm') {
        setMuted((m) => !m);
      } else if (e.key.toLowerCase() === 'x') {
        setCrossfadeEnabled((c) => !c);
      } else if (e.key === 'Escape' && signalModalOpen) {
        setSignalModalOpen(false);
      } else if (e.key === 'Escape' && upnpModalOpen) {
        setUpnpModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleTogglePlay, handleNext, handlePrev, snapshot.currentTime, signalModalOpen, upnpModalOpen]);

  const recommendedToTrack = useCallback((rec: RecommendedTrack): Track => {
    const existingLib = tracksRef.current.find(
      (t) =>
        (rec.tidalId && t.tidalId === rec.tidalId) ||
        (rec.localPath && t.serverFilePath === rec.localPath)
    );
    if (existingLib) return existingLib;

    const existingEph = ephemeralTracksRef.current[rec.id];
    if (existingEph) return existingEph;

    const isLocal = Boolean(rec.localPath);
    const isHiRes = rec.audioQuality === 'HI_RES_LOSSLESS';
    return {
      id: rec.id,
      fileName: `${rec.artist} - ${rec.title}.flac`,
      title: rec.title,
      artist: rec.artist,
      album: rec.album || '',
      duration: rec.duration || 0,
      format: 'FLAC',
      codec: isLocal ? 'FLAC' : 'TIDAL',
      sampleRate: isHiRes ? 96000 : 44100,
      bitsPerSample: isHiRes ? 24 : 16,
      bitrate: null,
      channels: 2,
      lossless: rec.audioQuality !== 'HIGH',
      fileSize: 0,
      artworkUrl: rec.coverUrlLarge || rec.coverUrl || null,
      waveformPeaks: deterministicFallback(`${rec.id}-${rec.title}`).peaks,
      addedAt: Date.now(),
      storageMode: 'local-server',
      genre: rec.genre || [],
      serverFilePath: rec.localPath || null,
      tidalId: isLocal ? null : rec.tidalId,
      streamUrl: isLocal
        ? null
        : rec.tidalId
          ? buildTidalPlayUrl(rec.tidalId)
          : null,
      downloadState: isLocal ? 'ready' : 'stream-only',
    };
  }, []);

  const setAlbumAutoplaySuppressed = useCallback((suppressed: boolean) => {
    autoplaySuppressedForAlbumRef.current = suppressed;
    setAutoplaySuppressedForAlbum(suppressed);
    if (suppressed) {
      autoplayAbortRef.current?.abort();
      setIsLoadingAutoplay(false);
    }
  }, []);

  const refillAutoplayQueue = useCallback(
    async (
      seedTrack: Track | undefined | null,
      opts: { replaceExisting?: boolean; force?: boolean; count?: number } = {}
    ) => {
      if (!autoplayEnabledRef.current || autoplaySuppressedForAlbumRef.current || !seedTrack) return;
      const seedKey = `${seedTrack.artist.toLowerCase()}::${seedTrack.title.toLowerCase()}::${discoveryModeRef.current}`;
      if (!opts.force) {
        const lastFail = lastAutoplayFailRef.current.get(seedKey) || 0;
        if (Date.now() - lastFail < 45_000) return;
      }

      autoplayAbortRef.current?.abort();
      const controller = new AbortController();
      autoplayAbortRef.current = controller;
      const reqId = ++autoplayReqSeqRef.current;

      setIsLoadingAutoplay(true);
      try {
        const currentQ = queueRef.current;
        const excludeKeys = new Set<string>();
        const normKey = (a: string, t: string) =>
          `${a.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}::${t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;

        for (const item of currentQ) {
          if (opts.replaceExisting && item.isAutoplay && item.uid !== currentQueueUidRef.current) {
            continue;
          }
          const tr = findTrackById(item.trackId);
          if (tr) excludeKeys.add(normKey(tr.artist, tr.title));
        }
        for (const h of sessionHistoryRef.current.slice(-10)) {
          excludeKeys.add(normKey(h.artist, h.title));
        }

        const res = await fetchAutoplayNext(
          {
            seedTrack: {
              title: seedTrack.title,
              artist: seedTrack.artist,
              album: seedTrack.album,
              genre: seedTrack.genre,
              duration: seedTrack.duration,
              tidalId: seedTrack.tidalId ?? null,
              localPath: seedTrack.serverFilePath ?? null,
            },
            recentTracks: sessionHistoryRef.current.slice(-6),
            excludeKeys: Array.from(excludeKeys),
            count: opts.count ?? 6,
            discoveryMode: discoveryModeRef.current,
          },
          controller.signal
        );

        if (reqId !== autoplayReqSeqRef.current || controller.signal.aborted) return;

        if (res.recommendations.length === 0) {
          lastAutoplayFailRef.current.set(seedKey, Date.now());
          return;
        }
        lastAutoplayFailRef.current.delete(seedKey);

        const newEph: Record<string, Track> = {};
        const newItems: QueueItem[] = [];

        for (const rec of res.recommendations) {
          const track = recommendedToTrack(rec);
          if (!tracksRef.current.some((t) => t.id === track.id)) {
            newEph[track.id] = track;
          }
          newItems.push({
            uid: createUid('q'),
            trackId: track.id,
            isAutoplay: true,
            reason: rec.reason,
            isNewDiscovery: rec.isNewDiscovery,
          });
        }

        if (Object.keys(newEph).length > 0) {
          ephemeralTracksRef.current = { ...ephemeralTracksRef.current, ...newEph };
          setEphemeralTracks(ephemeralTracksRef.current);
        }

        const baseQ = opts.replaceExisting
          ? queueRef.current.filter((item) => !item.isAutoplay || item.uid === currentQueueUidRef.current)
          : [...queueRef.current];

        const deduped = newItems.filter(
          (ni) => !baseQ.some((existing) => existing.trackId === ni.trackId)
        );
        const nextQ = [...baseQ, ...deduped];
        queueRef.current = nextQ;
        setQueue(nextQ);
        engineRef.current?.invalidatePreload();
      } catch {
        if (!controller.signal.aborted) {
          lastAutoplayFailRef.current.set(seedKey, Date.now());
        }
      } finally {
        if (reqId === autoplayReqSeqRef.current) {
          setIsLoadingAutoplay(false);
        }
      }
    },
    [findTrackById, recommendedToTrack]
  );

  const refreshTasteProfile = useCallback(async () => {
    setTasteLoading(true);
    try {
      const summary = await getTasteProfile();
      setTasteProfile(summary);
    } catch {
      // Ignore if backend unavailable
    } finally {
      setTasteLoading(false);
    }
  }, []);

  const handleOpenArtist = useCallback((req: ArtistOpenRequest) => {
    const cleanName = req.name?.trim();
    if (!cleanName || cleanName.toLowerCase() === 'unknown artist') return;
    setTasteModalOpen(false);
    setSignalModalOpen(false);
    setUpnpModalOpen(false);

    setArtistStack((prev) => {
      const top = prev[prev.length - 1];
      if (
        top &&
        top.name.toLowerCase() === cleanName.toLowerCase() &&
        (top.artistId || null) === (req.artistId || null)
      ) {
        return prev;
      }
      return [...prev.slice(-14), { ...req, name: cleanName }];
    });
  }, []);

  const handleArtistBack = useCallback(() => {
    setArtistStack((prev) => prev.slice(0, -1));
  }, []);

  const handleClearArtist = useCallback(() => {
    setArtistStack([]);
  }, []);

  const handleOpenTasteModal = useCallback(() => {
    setTasteModalOpen(true);
    void refreshTasteProfile();
  }, [refreshTasteProfile]);

  const handleResetTasteProfile = useCallback(async () => {
    const summary = await resetTasteProfile();
    setTasteProfile(summary);
    sessionHistoryRef.current = [];
    lastAutoplayFailRef.current.clear();
    pushToast('Listening history cleared. Your taste profile will rebuild fresh.');
    const cur = findTrackById(snapshotCurrentTrackIdRef.current);
    if (cur && autoplayEnabledRef.current && !autoplaySuppressedForAlbumRef.current) {
      void refillAutoplayQueue(cur, { replaceExisting: true, force: true });
    }
  }, [findTrackById, pushToast, refillAutoplayQueue]);

  const handleToggleAutoplay = useCallback(() => {
    const effective = autoplayEnabledRef.current && !autoplaySuppressedForAlbumRef.current;
    if (effective) {
      setAlbumAutoplaySuppressed(false);
      autoplayEnabledRef.current = false;
      setAutoplayEnabled(false);
      autoplayAbortRef.current?.abort();
      setIsLoadingAutoplay(false);
      const cleaned = queueRef.current.filter(
        (item) => !item.isAutoplay || item.uid === currentQueueUidRef.current
      );
      queueRef.current = cleaned;
      setQueue(cleaned);
      engineRef.current?.invalidatePreload();
    } else {
      setAlbumAutoplaySuppressed(false);
      autoplayEnabledRef.current = true;
      setAutoplayEnabled(true);
      const cur = findTrackById(snapshotCurrentTrackIdRef.current);
      if (cur) {
        void refillAutoplayQueue(cur, { replaceExisting: true, force: true });
      }
    }
  }, [findTrackById, refillAutoplayQueue, setAlbumAutoplaySuppressed]);

  const handleChangeDiscoveryMode = useCallback(
    (nextMode: DiscoveryMode) => {
      setDiscoveryMode(nextMode);
      discoveryModeRef.current = nextMode;
      const cur = findTrackById(snapshotCurrentTrackIdRef.current);
      if (cur && autoplayEnabledRef.current && !autoplaySuppressedForAlbumRef.current) {
        void refillAutoplayQueue(cur, { replaceExisting: true, force: true });
      }
    },
    [findTrackById, refillAutoplayQueue]
  );

  const handleCycleDiscoveryMode = useCallback(() => {
    const order: DiscoveryMode[] = ['familiar', 'balanced', 'discover'];
    const idx = order.indexOf(discoveryModeRef.current);
    const next = order[(idx + 1) % order.length];
    handleChangeDiscoveryMode(next);
    pushToast(`Autoplay mix: ${next.charAt(0).toUpperCase() + next.slice(1)}.`);
  }, [handleChangeDiscoveryMode, pushToast]);

  const handlePromoteAutoplayItem = useCallback(
    (uid: string) => {
      const copy = [...queueRef.current];
      const targetIdx = copy.findIndex((q) => q.uid === uid);
      if (targetIdx < 0) return;
      const [item] = copy.splice(targetIdx, 1);
      const promoted: QueueItem = { uid: item.uid, trackId: item.trackId };
      const firstAutoIdx = copy.findIndex((q) => Boolean(q.isAutoplay));
      if (firstAutoIdx >= 0) {
        copy.splice(firstAutoIdx, 0, promoted);
      } else {
        copy.push(promoted);
      }
      queueRef.current = copy;
      setQueue(copy);
      engineRef.current?.invalidatePreload();
      const tr = findTrackById(item.trackId);
      if (tr) {
        recordListeningEvent({
          title: tr.title,
          artist: tr.artist,
          album: tr.album,
          genre: tr.genre,
          source: 'queue',
          action: 'queue',
        });
      }
    },
    [findTrackById]
  );

  // One-time bootstrap of IndexedDB tracks into taste engine
  useEffect(() => {
    if (!hydrated || bootstrappedRef.current || tracks.length === 0) return;
    bootstrappedRef.current = true;
    bootstrapTasteLibrary(
      tracks.map((t) => ({
        title: t.title,
        artist: t.artist,
        album: t.album,
        genre: t.genre,
      }))
    );
  }, [hydrated, tracks]);

  // Track active listening telemetry & skip-adaptive Autoplay pivoting
  useEffect(() => {
    const curId = snapshot.currentTrackId;
    const prev = activeListenRef.current;

    if (curId && prev && prev.trackId === curId) {
      if (snapshot.currentTime > prev.maxTime) {
        prev.maxTime = snapshot.currentTime;
      }
      if (snapshot.duration > 0 && prev.duration <= 0) {
        prev.duration = snapshot.duration;
      }
      return;
    }

    if (prev && prev.trackId !== curId) {
      const dur = prev.duration > 0 ? prev.duration : 0;
      const ratio = dur > 0 ? Math.min(1, prev.maxTime / dur) : 0;
      const skippedEarly = prev.maxTime >= 2 && dur > 20 && ratio < 0.28;
      const completed = prev.maxTime >= 2 && (ratio >= 0.72 || (dur > 0 && prev.maxTime >= dur - 10));

      if (prev.maxTime >= 2) {
        recordListeningEvent({
          title: prev.title,
          artist: prev.artist,
          album: prev.album,
          genre: prev.genre,
          duration: dur,
          listenedSeconds: Math.round(prev.maxTime),
          completionRatio: Number(ratio.toFixed(2)),
          source: prev.source,
          action: completed ? 'complete' : skippedEarly ? 'skip' : 'play',
          previousArtist: prev.previousArtist,
          previousTitle: prev.previousTitle,
        });
        sessionHistoryRef.current = [
          ...sessionHistoryRef.current.slice(-11),
          {
            title: prev.title,
            artist: prev.artist,
            skipped: skippedEarly,
            completionRatio: ratio,
          },
        ];
      }

      if (
        skippedEarly &&
        prev.isAutoplay &&
        curId &&
        autoplayEnabledRef.current &&
        !autoplaySuppressedForAlbumRef.current
      ) {
        const nextTr = findTrackById(curId);
        if (nextTr) {
          void refillAutoplayQueue(nextTr, { replaceExisting: true, force: true });
        }
      }
    }

    if (curId) {
      const tr = findTrackById(curId);
      if (tr) {
        const qItem = queueRef.current.find((q) => q.uid === currentQueueUidRef.current);
        activeListenRef.current = {
          trackId: curId,
          title: tr.title,
          artist: tr.artist,
          album: tr.album,
          genre: tr.genre || [],
          duration: snapshot.duration > 0 ? snapshot.duration : tr.duration,
          maxTime: snapshot.currentTime,
          isAutoplay: Boolean(qItem?.isAutoplay),
          source: qItem?.isAutoplay ? 'autoplay' : 'manual',
          previousArtist: prev?.artist || null,
          previousTitle: prev?.title || null,
        };
      } else {
        activeListenRef.current = null;
      }
    } else {
      activeListenRef.current = null;
    }
  }, [snapshot.currentTrackId, snapshot.currentTime, snapshot.duration, findTrackById, refillAutoplayQueue]);

  // Automatic queue top-up when fewer than 3 upcoming tracks remain
  useEffect(() => {
    if (!hydrated || !autoplayEnabled || autoplaySuppressedForAlbum || !snapshot.currentTrackId) return;
    const q = queue;
    const curIdx = q.findIndex((i) => i.uid === currentQueueUid);
    if (curIdx < 0) return;
    const remaining = q.length - 1 - curIdx;
    if (remaining >= 3) return;
    const tailItem = q[q.length - 1];
    const seedTr = findTrackById(tailItem?.trackId || snapshot.currentTrackId);
    if (!seedTr) return;
    const timer = window.setTimeout(() => {
      void refillAutoplayQueue(seedTr, { replaceExisting: false });
    }, 350);
    return () => clearTimeout(timer);
  }, [hydrated, autoplayEnabled, autoplaySuppressedForAlbum, queue, currentQueueUid, snapshot.currentTrackId, findTrackById, refillAutoplayQueue]);

  const handlePlaySingleTrack = useCallback(
    async (trackId: string, contextTracks?: Track[]) => {
      const tr = findTrackById(trackId);
      if (!tr) return;
      setAlbumAutoplaySuppressed(false);

      if (autoplayEnabledRef.current) {
        const newItem: QueueItem = { uid: createUid('q'), trackId };
        queueSourceViewRef.current = null;
        queueRef.current = [newItem];
        setQueue([newItem]);
        currentQueueUidRef.current = newItem.uid;
        setCurrentQueueUid(newItem.uid);

        if (
          upnpStateRef.current?.connected &&
          upnpStateRef.current.mode === 'direct-file' &&
          castTrackByIdRef.current
        ) {
          await castTrackByIdRef.current(trackId, 0);
        } else {
          const src = await resolveTrackSource(trackId, true, snapshotCurrentTrackIdRef.current);
          if (src) {
            await engineRef.current?.playTrack({ ...src, queueUid: newItem.uid }, true);
          }
        }
        void refillAutoplayQueue(tr, { replaceExisting: true, force: true });
        return;
      }

      if (contextTracks && contextTracks.length > 0) {
        const items = contextTracks.map((t) => ({ uid: createUid('q'), trackId: t.id }));
        const target = items.find((i) => i.trackId === trackId) || items[0];
        queueRef.current = items;
        setQueue(items);
        currentQueueUidRef.current = target.uid;
        setCurrentQueueUid(target.uid);
        const src = await resolveTrackSource(target.trackId, true, snapshotCurrentTrackIdRef.current);
        if (src) {
          await engineRef.current?.playTrack({ ...src, queueUid: target.uid }, true);
        }
      }
    },
    [findTrackById, refillAutoplayQueue, resolveTrackSource]
  );

  const handlePlayRecommendedTrack = useCallback(
    async (rec: RecommendedTrack, mode: 'play' | 'queue' | 'play-next') => {
      const tr = recommendedToTrack(rec);
      if (!tracksRef.current.some((t) => t.id === tr.id)) {
        ephemeralTracksRef.current = { ...ephemeralTracksRef.current, [tr.id]: tr };
        setEphemeralTracks(ephemeralTracksRef.current);
      }

      if (mode === 'play') {
        setAlbumAutoplaySuppressed(false);
        const newItem: QueueItem = { uid: createUid('q'), trackId: tr.id };
        queueRef.current = [newItem];
        setQueue([newItem]);
        currentQueueUidRef.current = newItem.uid;
        setCurrentQueueUid(newItem.uid);
        await playQueueItem(newItem.uid, true);
        if (autoplayEnabledRef.current) {
          void refillAutoplayQueue(tr, { replaceExisting: true, force: true });
        }
        return;
      }

      const newItem: QueueItem = { uid: createUid('q'), trackId: tr.id };
      const copy = [...queueRef.current];
      if (mode === 'play-next') {
        const curIdx = copy.findIndex((q) => q.uid === currentQueueUidRef.current);
        copy.splice(curIdx >= 0 ? curIdx + 1 : 0, 0, newItem);
        pushToast(`"${tr.title}" will play next.`);
      } else {
        const firstAutoIdx = copy.findIndex((q) => Boolean(q.isAutoplay));
        if (firstAutoIdx >= 0) copy.splice(firstAutoIdx, 0, newItem);
        else copy.push(newItem);
        pushToast(`Queued "${tr.title}".`);
      }
      queueRef.current = copy;
      setQueue(copy);
      engineRef.current?.invalidatePreload();
      recordListeningEvent({
        title: tr.title,
        artist: tr.artist,
        album: tr.album,
        genre: tr.genre,
        source: 'queue',
        action: 'queue',
      });
    },
    [playQueueItem, pushToast, recommendedToTrack, refillAutoplayQueue]
  );

  const handlePlayTrackFromList = async (trackId: string, contextTracks: Track[]) => {
    setAlbumAutoplaySuppressed(false);
    if (!activePlaylist && autoplayEnabledRef.current) {
      await handlePlaySingleTrack(trackId, contextTracks);
      return;
    }

    const existing = queue.find((q) => q.trackId === trackId);
    if (existing) {
      await playQueueItem(existing.uid, true);
      return;
    }

    if (queue.length === 0) {
      const items = contextTracks.map((t) => ({ uid: createUid('q'), trackId: t.id }));
      const target = items.find((i) => i.trackId === trackId) || items[0];
      queueSourceViewRef.current = activePlaylist?.id ?? 'all';
      queueRef.current = items;
      setQueue(items);
      currentQueueUidRef.current = target.uid;
      setCurrentQueueUid(target.uid);
      if (upnpStateRef.current?.connected && upnpStateRef.current.mode === 'direct-file' && castTrackByIdRef.current) {
        await castTrackByIdRef.current(target.trackId, 0);
        return;
      }
      const src = await resolveTrackSource(target.trackId, true, snapshotCurrentTrackIdRef.current);
      if (src) {
        await engineRef.current?.playTrack({ ...src, queueUid: target.uid }, true);
      }
    } else {
      const newItem: QueueItem = { uid: createUid('q'), trackId };
      const curIdx = queueRef.current.findIndex((q) => q.uid === currentQueueUidRef.current);
      const insertAt = curIdx >= 0 ? curIdx + 1 : 0;
      const copy = [...queueRef.current];
      copy.splice(insertAt, 0, newItem);
      queueRef.current = copy;
      setQueue(copy);
      currentQueueUidRef.current = newItem.uid;
      setCurrentQueueUid(newItem.uid);
      if (upnpStateRef.current?.connected && upnpStateRef.current.mode === 'direct-file' && castTrackByIdRef.current) {
        await castTrackByIdRef.current(trackId, 0);
        return;
      }
      const src = await resolveTrackSource(trackId, true, snapshotCurrentTrackIdRef.current);
      if (src) {
        await engineRef.current?.playTrack({ ...src, queueUid: newItem.uid }, true);
      }
    }
  };

  const handlePlayAll = async (list: Track[], opts?: { isAlbum?: boolean; label?: string }) => {
    if (list.length === 0) return;
    const isAlbum = Boolean(opts?.isAlbum || isSingleAlbumTrackList(list));
    if (isAlbum) {
      setAlbumAutoplaySuppressed(true);
      shuffleRef.current = false;
      setShuffle(false);
    } else {
      setAlbumAutoplaySuppressed(false);
    }
    const ordered = opts?.isAlbum ? sortAlbumTracks(list) : list;
    const items = ordered.map((t) => ({ uid: createUid('q'), trackId: t.id }));
    queueSourceViewRef.current = isAlbum ? null : activePlaylist?.id ?? 'all';
    queueRef.current = items;
    setQueue(items);
    currentQueueUidRef.current = items[0].uid;
    setCurrentQueueUid(items[0].uid);
    await playQueueItem(items[0].uid, true);
    if (opts?.label) {
      pushToast(`Playing album "${opts.label}".`);
    }
  };

  const handleQueueAll = (list: Track[]) => {
    if (list.length === 0) return;
    const items = list.map((t) => ({ uid: createUid('q'), trackId: t.id }));
    const copy = [...queueRef.current];
    const firstAutoIdx = copy.findIndex((q) => Boolean(q.isAutoplay));
    if (firstAutoIdx >= 0) {
      copy.splice(firstAutoIdx, 0, ...items);
    } else {
      copy.push(...items);
    }
    queueRef.current = copy;
    setQueue(copy);
    engineRef.current?.invalidatePreload();
    pushToast(`Added ${list.length} ${list.length === 1 ? 'track' : 'tracks'} to queue.`);
  };

  const handlePlayNextMany = (trackIds: string[]) => {
    if (trackIds.length === 0) return;
    const items: QueueItem[] = trackIds.map((trackId) => ({ uid: createUid('q'), trackId }));
    const copy = [...queueRef.current];
    const curIdx = copy.findIndex((q) => q.uid === currentQueueUidRef.current);
    copy.splice(curIdx >= 0 ? curIdx + 1 : 0, 0, ...items);
    queueRef.current = copy;
    setQueue(copy);
    engineRef.current?.invalidatePreload();
    const label =
      trackIds.length === 1
        ? `${tracksById.get(trackIds[0])?.title || 'Track'} will play next.`
        : `${trackIds.length} tracks will play next.`;
    pushToast(label);
  };

  const handleAddToQueueMany = (trackIds: string[], index?: number) => {
    if (trackIds.length === 0) return;
    const items: QueueItem[] = trackIds.map((trackId) => ({ uid: createUid('q'), trackId }));
    const copy = [...queueRef.current];
    const firstAutoIdx = copy.findIndex((q) => Boolean(q.isAutoplay));
    const at =
      index !== undefined
        ? Math.max(0, Math.min(copy.length, index))
        : firstAutoIdx >= 0
          ? firstAutoIdx
          : copy.length;
    copy.splice(at, 0, ...items);
    queueRef.current = copy;
    setQueue(copy);
    engineRef.current?.invalidatePreload();
    const label =
      trackIds.length === 1
        ? `Queued ${tracksById.get(trackIds[0])?.title || 'Track'}.`
        : `Queued ${trackIds.length} tracks.`;
    pushToast(label);
  };

  const handleReorderQueue = (fromUid: string, toIndex: number) => {
    const prev = queueRef.current;
    const fromIdx = prev.findIndex((q) => q.uid === fromUid);
    if (fromIdx < 0) return;
    const copy = [...prev];
    const [moved] = copy.splice(fromIdx, 1);
    const adjusted = fromIdx < toIndex ? toIndex - 1 : toIndex;
    const clamped = Math.max(0, Math.min(copy.length, adjusted));
    const firstAutoIdx = copy.findIndex((q) => Boolean(q.isAutoplay));
    const finalItem: QueueItem =
      moved.isAutoplay && firstAutoIdx >= 0 && clamped <= firstAutoIdx
        ? { uid: moved.uid, trackId: moved.trackId }
        : moved;
    copy.splice(clamped, 0, finalItem);
    queueRef.current = copy;
    setQueue(copy);
    engineRef.current?.invalidatePreload();
  };

  const handleRemoveQueueItem = (uid: string) => {
    const removed = queueRef.current.find((q) => q.uid === uid);
    if (removed?.isAutoplay) {
      const tr = findTrackById(removed.trackId);
      if (tr) {
        recordListeningEvent({
          title: tr.title,
          artist: tr.artist,
          album: tr.album,
          genre: tr.genre,
          source: 'autoplay',
          action: 'remove-auto',
        });
      }
    }
    const nextQueue = queueRef.current.filter((q) => q.uid !== uid);
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    if (currentQueueUidRef.current === uid) {
      currentQueueUidRef.current = null;
      setCurrentQueueUid(null);
    }
    engineRef.current?.invalidatePreload();
  };

  const handleClearQueue = () => {
    const prevQueue = [...queueRef.current];
    const prevUid = currentQueueUidRef.current;
    const prevView = queueSourceViewRef.current;
    if (prevQueue.length === 0) return;

    setAlbumAutoplaySuppressed(false);
    queueSourceViewRef.current = null;
    queueRef.current = [];
    currentQueueUidRef.current = null;
    setQueue([]);
    setCurrentQueueUid(null);
    engineRef.current?.invalidatePreload();

    pushToast(`Cleared ${prevQueue.length} ${prevQueue.length === 1 ? 'track' : 'tracks'} from queue.`, {
      actionLabel: 'Undo',
      onAction: () => {
        queueSourceViewRef.current = prevView;
        queueRef.current = prevQueue;
        currentQueueUidRef.current = prevUid;
        setQueue(prevQueue);
        setCurrentQueueUid(prevUid);
        engineRef.current?.invalidatePreload();
      },
    });
  };

  const handleCreatePlaylist = (name: string) => {
    const now = Date.now();
    const pl: Playlist = {
      id: createUid('pl'),
      name,
      trackIds: [],
      createdAt: now,
      updatedAt: now,
    };
    setPlaylists((prev) => [...prev, pl]);
    setActiveView(pl.id);
    void savePlaylist(pl);
    pushToast(`Created playlist "${name}".`);
  };

  const handleRenamePlaylist = (id: string, name: string) => {
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (pl.id !== id) return pl;
        const updated = { ...pl, name, updatedAt: Date.now() };
        void savePlaylist(updated);
        return updated;
      })
    );
  };

  const handleDeletePlaylist = (id: string) => {
    const target = playlists.find((p) => p.id === id);
    if (!target) return;
    setPlaylists((prev) => prev.filter((pl) => pl.id !== id));
    if (activeView === id) setActiveView('all');
    void deletePlaylist(id);

    pushToast(`Deleted "${target.name}".`, {
      actionLabel: 'Undo',
      onAction: () => {
        setPlaylists((prev) => [...prev, target].sort((a, b) => a.createdAt - b.createdAt));
        void savePlaylist(target);
      },
    });
  };

  const handleAddTracksToPlaylist = (playlistId: string, trackIds: string[]) => {
    if (trackIds.length === 0) return;
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (pl.id !== playlistId) return pl;
        const updated = {
          ...pl,
          trackIds: [...pl.trackIds, ...trackIds],
          updatedAt: Date.now(),
        };
        void savePlaylist(updated);
        return updated;
      })
    );
    const plName = playlists.find((p) => p.id === playlistId)?.name || 'playlist';
    pushToast(
      trackIds.length === 1
        ? `Added ${tracksById.get(trackIds[0])?.title || 'track'} to ${plName}.`
        : `Added ${trackIds.length} tracks to ${plName}.`
    );
  };

  const handleSaveQueueAsPlaylist = (name: string) => {
    const now = Date.now();
    const pl: Playlist = {
      id: createUid('pl'),
      name,
      trackIds: queue.map((q) => q.trackId),
      createdAt: now,
      updatedAt: now,
    };
    setPlaylists((prev) => [...prev, pl]);
    setActiveView(pl.id);
    void savePlaylist(pl);
    pushToast(`Saved queue as "${name}".`);
  };

  const handleImportPlaylistFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const res = await parseImportedPlaylist(file, tracksRef.current);
    const now = Date.now();
    const pl: Playlist = {
      id: createUid('pl'),
      name: res.name,
      trackIds: res.matchedTrackIds,
      createdAt: now,
      updatedAt: now,
    };
    setPlaylists((prev) => [...prev, pl]);
    setActiveView(pl.id);
    void savePlaylist(pl);
    const suffix = res.unmatchedCount > 0 ? ` (${res.unmatchedCount} not in library)` : '';
    pushToast(`Imported "${res.name}" with ${res.matchedTrackIds.length} tracks${suffix}.`);
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).filter(isAudioFile);
    e.target.value = '';
    if (files.length === 0) return;
    await importAudioEntries(
      files.map((file) => ({ file, handle: null })),
      activePlaylist ? { kind: 'playlist', playlistId: activePlaylist.id } : { kind: 'library' }
    );
  };

  const handleSelectOutputDevice = async (deviceId: string) => {
    setOutputDeviceId(deviceId);
    const ok = await engineRef.current?.setOutputDevice(deviceId);
    if (ok) {
      pushToast('Audio output device updated.');
    } else if (deviceId) {
      pushToast('Could not switch output device in this browser.', { tone: 'warn' });
    }
  };

  // Run lightweight background waveform/silence/RMS analysis for a server-streamed local file
  const analyzeServerTrackInBackground = useCallback((track: Track) => {
    if (!track.serverFilePath) return;
    const relPath = track.serverFilePath;
    void (async () => {
      try {
        const res = await fetch(buildLocalAudioUrl(relPath));
        if (!res.ok) return;
        const blob = await res.blob();
        const file = new File([blob], track.fileName, { type: blob.type || 'audio/flac' });
        const analysis = await analyzeAudioFile(file, track.duration);
        const current = tracksRef.current.find((t) => t.id === track.id);
        if (!current) return;
        const updated: Track = {
          ...current,
          waveformPeaks: analysis.peaks,
          leadInSeconds: analysis.leadInSeconds,
          trailOutSeconds: analysis.trailOutSeconds,
          estimatedGainDb: analysis.estimatedGainDb,
        };
        tracksRef.current = tracksRef.current.map((t) => (t.id === track.id ? updated : t));
        setTracks((prev) => prev.map((t) => (t.id === track.id ? updated : t)));
        const effectiveGain =
          typeof updated.replayGainDb === 'number'
            ? updated.replayGainDb
            : updated.estimatedGainDb ?? null;
        engineRef.current?.updateTrackAnalysis(
          track.id,
          analysis.leadInSeconds,
          analysis.trailOutSeconds,
          effectiveGain
        );
        await updateTrackMetadata(updated).catch(() => {});
      } catch {
        // Keep fallback waveform if background analysis fails
      }
    })();
  }, []);

  const refreshTidarrStatus = useCallback(async (force = false) => {
    try {
      const s = await getTidarrStatus(force);
      setTidarrStatus(s);
    } catch {
      // Server unreachable
    }
  }, []);

  const handleSaveTidarrConfig = useCallback(
    async (patch: Partial<TidarrConfig>) => {
      try {
        const nextStatus = await saveTidarrConfig(patch);
        setTidarrStatus(nextStatus);
        pushToast(
          nextStatus.online
            ? 'Tidarr connected and settings saved.'
            : 'Settings saved (Tidarr is currently offline — local mode active).',
          { tone: nextStatus.online ? 'info' : 'warn' }
        );
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Failed to save Tidarr settings.', {
          tone: 'error',
        });
      }
    },
    [pushToast]
  );

  // Fetch Tidarr status & subscribe to live download/ready SSE events
  useEffect(() => {
    void refreshTidarrStatus(false);

    const unsubscribe = subscribeTidalEvents({
      onJobs: (jobList) => {
        const map: Record<string, TidalDownloadJob> = {};
        for (const j of jobList) map[j.tidalId] = j;
        setTidalJobs(map);
      },
      onJobUpdate: (job) => {
        setTidalJobs((prev) => ({ ...prev, [job.tidalId]: job }));
        if (job.streamUrl) {
          tracksRef.current = tracksRef.current.map((t) =>
            t.tidalId === job.tidalId
              ? { ...t, streamUrl: job.streamUrl, downloadState: 'streaming' }
              : t
          );
          setTracks([...tracksRef.current]);
        }
      },
      onJobReady: (job) => {
        setTidalJobs((prev) => ({ ...prev, [job.tidalId]: job }));
        const localPath = job.localPath || job.trackMeta?.serverFilePath || null;
        if (!localPath) return;

        const existing = tracksRef.current.find(
          (t) => t.tidalId === job.tidalId || t.serverFilePath === localPath
        );
        const meta = job.trackMeta;
        const wasStreaming = existing?.downloadState === 'streaming';

        const upgraded: Track = existing
          ? {
              ...existing,
              fileName: meta?.fileName || existing.fileName,
              title: meta?.title || existing.title,
              artist: meta?.artist || existing.artist,
              album: meta?.album || existing.album,
              duration: meta?.duration || existing.duration,
              format: meta?.format || existing.format,
              codec: meta?.codec || existing.codec,
              sampleRate: meta?.sampleRate || existing.sampleRate,
              bitsPerSample: meta?.bitsPerSample ?? existing.bitsPerSample,
              bitrate: meta?.bitrate ?? existing.bitrate,
              channels: meta?.channels || existing.channels,
              lossless: meta?.lossless ?? true,
              fileSize: meta?.fileSize || existing.fileSize,
              trackNo: meta?.trackNo ?? existing.trackNo,
              discNo: meta?.discNo ?? existing.discNo,
              replayGainDb: meta?.replayGainDb ?? existing.replayGainDb,
              artworkUrl:
                existing.artworkUrl || (meta?.hasCover ? buildLocalCoverUrl(localPath) : null),
              storageMode: 'local-server',
              serverFilePath: localPath,
              tidalId: job.tidalId.startsWith('local:') ? existing.tidalId : job.tidalId,
              streamUrl: null,
              downloadState: 'ready',
            }
          : {
              id: createUid('trk'),
              fileName: meta?.fileName || `${job.artist} - ${job.title}.flac`,
              title: meta?.title || job.title,
              artist: meta?.artist || job.artist,
              album: meta?.album || '',
              duration: meta?.duration || 0,
              format: meta?.format || 'FLAC',
              codec: meta?.codec || 'FLAC',
              sampleRate: meta?.sampleRate || 44100,
              bitsPerSample: meta?.bitsPerSample ?? 16,
              bitrate: meta?.bitrate ?? null,
              channels: meta?.channels || 2,
              lossless: meta?.lossless ?? true,
              fileSize: meta?.fileSize || 0,
              artworkUrl: meta?.hasCover ? buildLocalCoverUrl(localPath) : null,
              waveformPeaks: deterministicFallback(`${job.artist}-${job.title}`).peaks,
              addedAt: Date.now(),
              storageMode: 'local-server',
              trackNo: meta?.trackNo ?? null,
              discNo: meta?.discNo ?? null,
              genre: meta?.genre,
              replayGainDb: meta?.replayGainDb ?? null,
              serverFilePath: localPath,
              tidalId: job.tidalId.startsWith('local:') ? null : job.tidalId,
              streamUrl: null,
              downloadState: 'ready',
            };

        if (existing) {
          tracksRef.current = tracksRef.current.map((t) => (t.id === existing.id ? upgraded : t));
        } else {
          tracksRef.current = [...tracksRef.current, upgraded];
        }
        setTracks([...tracksRef.current]);
        void saveTrackRecord(upgraded, null, null).catch(() => {});
        setTidarrStatus((prev) =>
          prev ? { ...prev, localFileCount: prev.localFileCount + (existing?.serverFilePath ? 0 : 1) } : prev
        );
        engineRef.current?.invalidatePreload();
        analyzeServerTrackInBackground(upgraded);

        if (pendingAutoPlayTidalIdRef.current === job.tidalId) {
          pendingAutoPlayTidalIdRef.current = null;
          const qItem = queueRef.current.find((q) => q.trackId === upgraded.id);
          if (qItem) {
            void playQueueItem(qItem.uid, true);
          }
        } else if (wasStreaming) {
          pushToast(`Saved lossless ${upgraded.format} for "${upgraded.title}".`);
        } else {
          pushToast(`Ready: "${upgraded.title}" saved in ${upgraded.format}.`);
        }
      },
      onJobError: (job) => {
        setTidalJobs((prev) => ({ ...prev, [job.tidalId]: job }));
        if (pendingAutoPlayTidalIdRef.current === job.tidalId) {
          pendingAutoPlayTidalIdRef.current = null;
        }
        tracksRef.current = tracksRef.current.map((t) =>
          t.tidalId === job.tidalId && !t.serverFilePath
            ? { ...t, downloadState: 'error' }
            : t
        );
        setTracks([...tracksRef.current]);
        pushToast(job.error || `Failed to download "${job.title}".`, { tone: 'error' });
      },
    });

    return () => {
      unsubscribe();
    };
  }, [analyzeServerTrackInBackground, playQueueItem, pushToast, refreshTidarrStatus]);

  const insertTrackIntoQueue = useCallback(
    (trackId: string, mode: 'play' | 'queue' | 'play-next'): string => {
      const existingQ = queueRef.current.find((q) => q.trackId === trackId);
      if (existingQ && mode === 'play') {
        return existingQ.uid;
      }
      const newItem: QueueItem = { uid: createUid('q'), trackId };
      const copy = [...queueRef.current];
      if (mode === 'queue') {
        const firstAutoIdx = copy.findIndex((q) => Boolean(q.isAutoplay));
        if (firstAutoIdx >= 0) {
          copy.splice(firstAutoIdx, 0, newItem);
        } else {
          copy.push(newItem);
        }
      } else {
        const curIdx = copy.findIndex((q) => q.uid === currentQueueUidRef.current);
        copy.splice(curIdx >= 0 ? curIdx + 1 : copy.length, 0, newItem);
      }
      queueRef.current = copy;
      setQueue(copy);
      engineRef.current?.invalidatePreload();
      return newItem.uid;
    },
    []
  );

  const handleTidalAction = useCallback(
    async (tidalTrack: TidalSearchTrack, mode: 'play' | 'queue' | 'play-next') => {
      const wasAlbumSuppressed = autoplaySuppressedForAlbumRef.current;
      if (mode === 'play') {
        setAlbumAutoplaySuppressed(false);
      }
      const isLocalOnly = tidalTrack.id.startsWith('local:');
      const existingLocalTrack = tracksRef.current.find(
        (t) =>
          (!isLocalOnly && t.tidalId === tidalTrack.id) ||
          (tidalTrack.localPath && t.serverFilePath === tidalTrack.localPath)
      );

      // 0 ms fast-path if already in Onda library with local server file
      if (existingLocalTrack?.serverFilePath) {
        if (mode === 'play' && wasAlbumSuppressed && autoplayEnabledRef.current) {
          const newItem: QueueItem = { uid: createUid('q'), trackId: existingLocalTrack.id };
          queueSourceViewRef.current = null;
          queueRef.current = [newItem];
          setQueue([newItem]);
          currentQueueUidRef.current = newItem.uid;
          setCurrentQueueUid(newItem.uid);
          await playQueueItem(newItem.uid, true);
          void refillAutoplayQueue(existingLocalTrack, { replaceExisting: true, force: true });
          return;
        }
        const uid = insertTrackIntoQueue(existingLocalTrack.id, mode);
        if (mode === 'play') {
          await playQueueItem(uid, true);
          if (autoplayEnabledRef.current) {
            const curIdx = queueRef.current.findIndex((q) => q.uid === uid);
            const hasManualAfter = queueRef.current
              .slice(curIdx + 1)
              .some((q) => !q.isAutoplay);
            if (!hasManualAfter) {
              void refillAutoplayQueue(existingLocalTrack, { replaceExisting: true, force: true });
            }
          }
        } else {
          pushToast(
            mode === 'play-next'
              ? `"${existingLocalTrack.title}" will play next.`
              : `Queued "${existingLocalTrack.title}".`
          );
        }
        return;
      }

      try {
        const res = await startTidalDownload(tidalTrack, mode, { quality: tidarrStatus?.quality });

        if (res.status === 'ready' && res.localPath) {
          const meta = res.trackMeta;
          const localPath = res.localPath;
          const track: Track = existingLocalTrack
            ? {
                ...existingLocalTrack,
                fileName: meta?.fileName || existingLocalTrack.fileName,
                title: meta?.title || existingLocalTrack.title,
                artist: meta?.artist || existingLocalTrack.artist,
                album: meta?.album || existingLocalTrack.album,
                duration: meta?.duration || existingLocalTrack.duration,
                format: meta?.format || existingLocalTrack.format,
                codec: meta?.codec || existingLocalTrack.codec,
                sampleRate: meta?.sampleRate || existingLocalTrack.sampleRate,
                bitsPerSample: meta?.bitsPerSample ?? existingLocalTrack.bitsPerSample,
                bitrate: meta?.bitrate ?? existingLocalTrack.bitrate,
                channels: meta?.channels || existingLocalTrack.channels,
                lossless: meta?.lossless ?? true,
                fileSize: meta?.fileSize || existingLocalTrack.fileSize,
                trackNo: meta?.trackNo ?? existingLocalTrack.trackNo,
                discNo: meta?.discNo ?? existingLocalTrack.discNo,
                replayGainDb: meta?.replayGainDb ?? existingLocalTrack.replayGainDb,
                artworkUrl:
                  existingLocalTrack.artworkUrl ||
                  tidalTrack.coverUrlLarge ||
                  tidalTrack.coverUrl ||
                  (meta?.hasCover ? buildLocalCoverUrl(localPath) : null),
                storageMode: 'local-server',
                serverFilePath: localPath,
                tidalId: isLocalOnly ? null : tidalTrack.id,
                streamUrl: null,
                downloadState: 'ready',
              }
            : {
                id: createUid('trk'),
                fileName: meta?.fileName || `${tidalTrack.artist} - ${tidalTrack.fullTitle}.flac`,
                title: meta?.title || tidalTrack.fullTitle,
                artist: meta?.artist || tidalTrack.artist,
                album: meta?.album || tidalTrack.album,
                duration: meta?.duration || tidalTrack.duration,
                format: meta?.format || 'FLAC',
                codec: meta?.codec || 'FLAC',
                sampleRate: meta?.sampleRate || 44100,
                bitsPerSample: meta?.bitsPerSample ?? null,
                bitrate: meta?.bitrate ?? null,
                channels: meta?.channels || 2,
                lossless: meta?.lossless ?? true,
                fileSize: meta?.fileSize || 0,
                artworkUrl:
                  tidalTrack.coverUrlLarge ||
                  tidalTrack.coverUrl ||
                  (meta?.hasCover ? buildLocalCoverUrl(localPath) : null),
                waveformPeaks: deterministicFallback(`${tidalTrack.id}-${tidalTrack.fullTitle}`).peaks,
                addedAt: Date.now(),
                storageMode: 'local-server',
                trackNo: meta?.trackNo ?? null,
                discNo: meta?.discNo ?? null,
                genre: meta?.genre,
                replayGainDb: meta?.replayGainDb ?? null,
                serverFilePath: localPath,
                tidalId: isLocalOnly ? null : tidalTrack.id,
                streamUrl: null,
                downloadState: 'ready',
              };

          if (existingLocalTrack) {
            tracksRef.current = tracksRef.current.map((t) => (t.id === existingLocalTrack.id ? track : t));
          } else {
            tracksRef.current = [...tracksRef.current, track];
          }
          setTracks([...tracksRef.current]);
          void saveTrackRecord(track, null, null).catch(() => {});

          const uid =
            mode === 'play' && wasAlbumSuppressed && autoplayEnabledRef.current
              ? (() => {
                  const newItem: QueueItem = { uid: createUid('q'), trackId: track.id };
                  queueSourceViewRef.current = null;
                  queueRef.current = [newItem];
                  setQueue([newItem]);
                  currentQueueUidRef.current = newItem.uid;
                  setCurrentQueueUid(newItem.uid);
                  return newItem.uid;
                })()
              : insertTrackIntoQueue(track.id, mode);
          if (mode === 'play') {
            await playQueueItem(uid, true);
            if (autoplayEnabledRef.current) {
              const curIdx = queueRef.current.findIndex((q) => q.uid === uid);
              const hasManualAfter = queueRef.current
                .slice(curIdx + 1)
                .some((q) => !q.isAutoplay);
              if (!hasManualAfter) {
                void refillAutoplayQueue(track, { replaceExisting: true, force: true });
              }
            }
          } else {
            pushToast(
              mode === 'play-next'
                ? `"${track.title}" will play next.`
                : `Queued "${track.title}".`
            );
          }
          analyzeServerTrackInBackground(track);
          return;
        }

        // Stream-only mode (auto-download OFF)
        if (res.status === 'stream-only') {
          const streamUrl = res.streamUrl || buildTidalPlayUrl(tidalTrack.id);
          const track: Track = existingLocalTrack
            ? {
                ...existingLocalTrack,
                streamUrl,
                downloadState: 'stream-only',
                tidalId: tidalTrack.id,
              }
            : {
                id: createUid('trk'),
                fileName: `${tidalTrack.artist} - ${tidalTrack.fullTitle}.flac`,
                title: tidalTrack.fullTitle,
                artist: tidalTrack.artist,
                album: tidalTrack.album,
                duration: tidalTrack.duration,
                format: 'FLAC',
                codec: 'TIDAL',
                sampleRate: tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ? 96000 : 44100,
                bitsPerSample: tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ? 24 : 16,
                bitrate: null,
                channels: 2,
                lossless: tidalTrack.audioQuality !== 'HIGH',
                fileSize: 0,
                artworkUrl: tidalTrack.coverUrlLarge || tidalTrack.coverUrl || null,
                waveformPeaks: deterministicFallback(`${tidalTrack.id}-${tidalTrack.fullTitle}`).peaks,
                addedAt: Date.now(),
                storageMode: 'local-server',
                tidalId: tidalTrack.id,
                streamUrl,
                downloadState: 'stream-only',
              };

          if (existingLocalTrack) {
            tracksRef.current = tracksRef.current.map((t) => (t.id === existingLocalTrack.id ? track : t));
          } else {
            tracksRef.current = [...tracksRef.current, track];
          }
          setTracks([...tracksRef.current]);

          const uid =
            mode === 'play' && wasAlbumSuppressed && autoplayEnabledRef.current
              ? (() => {
                  const newItem: QueueItem = { uid: createUid('q'), trackId: track.id };
                  queueSourceViewRef.current = null;
                  queueRef.current = [newItem];
                  setQueue([newItem]);
                  currentQueueUidRef.current = newItem.uid;
                  setCurrentQueueUid(newItem.uid);
                  return newItem.uid;
                })()
              : insertTrackIntoQueue(track.id, mode);
          if (mode === 'play') {
            await playQueueItem(uid, true);
            pushToast(`Streaming "${track.title}" from Tidal.`);
            if (autoplayEnabledRef.current) {
              const curIdx = queueRef.current.findIndex((q) => q.uid === uid);
              const hasManualAfter = queueRef.current
                .slice(curIdx + 1)
                .some((q) => !q.isAutoplay);
              if (!hasManualAfter) {
                void refillAutoplayQueue(track, { replaceExisting: true, force: true });
              }
            }
          } else {
            pushToast(
              mode === 'play-next'
                ? `"${track.title}" will stream next from Tidal.`
                : `Queued "${track.title}" (Tidal stream).`
            );
          }
          return;
        }

        // Downloading or instant-streaming while Tidarr downloads FLAC
        const downloadState = res.streamUrl ? 'streaming' : 'downloading';
        const track: Track = existingLocalTrack
          ? {
              ...existingLocalTrack,
              streamUrl: res.streamUrl ?? existingLocalTrack.streamUrl ?? null,
              downloadState,
            }
          : {
              id: createUid('trk'),
              fileName: `${tidalTrack.artist} - ${tidalTrack.fullTitle}.flac`,
              title: tidalTrack.fullTitle,
              artist: tidalTrack.artist,
              album: tidalTrack.album,
              duration: tidalTrack.duration,
              format: tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ? 'FLAC' : 'FLAC',
              codec: 'FLAC',
              sampleRate: tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ? 96000 : 44100,
              bitsPerSample: tidalTrack.audioQuality === 'HI_RES_LOSSLESS' ? 24 : 16,
              bitrate: null,
              channels: 2,
              lossless: tidalTrack.audioQuality !== 'HIGH',
              fileSize: 0,
              artworkUrl: tidalTrack.coverUrlLarge || tidalTrack.coverUrl || null,
              waveformPeaks: deterministicFallback(`${tidalTrack.id}-${tidalTrack.fullTitle}`).peaks,
              addedAt: Date.now(),
              storageMode: 'local-server',
              tidalId: tidalTrack.id,
              streamUrl: res.streamUrl ?? null,
              downloadState,
            };

        if (existingLocalTrack) {
          tracksRef.current = tracksRef.current.map((t) => (t.id === existingLocalTrack.id ? track : t));
        } else {
          tracksRef.current = [...tracksRef.current, track];
        }
        setTracks([...tracksRef.current]);

        const uid =
          mode === 'play' && wasAlbumSuppressed && autoplayEnabledRef.current
            ? (() => {
                const newItem: QueueItem = { uid: createUid('q'), trackId: track.id };
                queueSourceViewRef.current = null;
                queueRef.current = [newItem];
                setQueue([newItem]);
                currentQueueUidRef.current = newItem.uid;
                setCurrentQueueUid(newItem.uid);
                return newItem.uid;
              })()
            : insertTrackIntoQueue(track.id, mode);

        if (mode === 'play') {
          if (res.streamUrl) {
            pendingAutoPlayTidalIdRef.current = null;
            await playQueueItem(uid, true);
            pushToast(`Streaming "${track.title}" while Tidarr saves FLAC.`);
            if (autoplayEnabledRef.current) {
              const curIdx = queueRef.current.findIndex((q) => q.uid === uid);
              const hasManualAfter = queueRef.current
                .slice(curIdx + 1)
                .some((q) => !q.isAutoplay);
              if (!hasManualAfter) {
                void refillAutoplayQueue(track, { replaceExisting: true, force: true });
              }
            }
          } else {
            pendingAutoPlayTidalIdRef.current = tidalTrack.id;
            pushToast(`Downloading "${track.title}" via Tidarr — playback will start automatically.`);
          }
        } else {
          pushToast(
            mode === 'play-next'
              ? `"${track.title}" queued next (downloading FLAC via Tidarr)…`
              : `Queued "${track.title}" (downloading FLAC via Tidarr)…`
          );
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Could not start Tidarr download.', {
          tone: 'error',
        });
      }
    },
    [analyzeServerTrackInBackground, insertTrackIntoQueue, playQueueItem, pushToast, refillAutoplayQueue, setAlbumAutoplaySuppressed, tidarrStatus?.quality]
  );

  const handlePlayTidalTrackList = useCallback(
    async (
      list: TidalSearchTrack[],
      opts?: { shuffle?: boolean; radio?: boolean; label?: string; isAlbum?: boolean }
    ) => {
      if (list.length === 0) return;

      if (opts?.radio) {
        setAlbumAutoplaySuppressed(false);
        autoplayEnabledRef.current = true;
        setAutoplayEnabled(true);
        const first = list[0];
        if (!first) return;
        const isLocalOnly = first.id.startsWith('local:');
        const existingLib = tracksRef.current.find(
          (t) =>
            (!isLocalOnly && t.tidalId === first.id) ||
            (first.localPath && t.serverFilePath === first.localPath)
        );
        if (existingLib) {
          await handlePlaySingleTrack(existingLib.id);
          return;
        }
        queueSourceViewRef.current = null;
        queueRef.current = [];
        setQueue([]);
        currentQueueUidRef.current = null;
        setCurrentQueueUid(null);
        await handleTidalAction(first, 'play');
        return;
      }

      const isAlbum = Boolean(opts?.isAlbum);
      if (isAlbum) {
        setAlbumAutoplaySuppressed(true);
        shuffleRef.current = false;
        setShuffle(false);
      } else {
        setAlbumAutoplaySuppressed(false);
      }

      const ordered =
        isAlbum && !opts?.shuffle
          ? sortAlbumTracks(list)
          : opts?.shuffle
            ? [...list].sort(() => Math.random() - 0.5)
            : [...list];

      const newEph: Record<string, Track> = {};
      const items: QueueItem[] = [];

      for (const tt of ordered) {
        const isLocalOnly = tt.id.startsWith('local:');
        const existingLib = tracksRef.current.find(
          (t) =>
            (!isLocalOnly && t.tidalId === tt.id) ||
            (tt.localPath && t.serverFilePath === tt.localPath)
        );
        if (existingLib) {
          items.push({ uid: createUid('q'), trackId: existingLib.id });
          continue;
        }
        const isLocal = Boolean(tt.localPath);
        const id = isLocal ? `art:${tt.id}` : `art:tidal:${tt.id}`;
        const isHiRes = tt.audioQuality === 'HI_RES_LOSSLESS';
        const tr: Track = {
          id,
          fileName: `${tt.artist} - ${tt.fullTitle}.flac`,
          title: tt.fullTitle || tt.title,
          artist: tt.artist,
          album: tt.album || '',
          duration: tt.duration || 0,
          format: 'FLAC',
          codec: isLocal ? 'FLAC' : 'TIDAL',
          sampleRate: isHiRes ? 96000 : 44100,
          bitsPerSample: isHiRes ? 24 : 16,
          bitrate: null,
          channels: 2,
          lossless: tt.audioQuality !== 'HIGH',
          fileSize: 0,
          artworkUrl: tt.coverUrlLarge || tt.coverUrl || null,
          waveformPeaks: deterministicFallback(`${id}-${tt.fullTitle}`).peaks,
          addedAt: Date.now(),
          storageMode: 'local-server',
          serverFilePath: tt.localPath || null,
          tidalId: isLocal ? null : tt.id,
          streamUrl: isLocal ? null : buildTidalPlayUrl(tt.id),
          downloadState: isLocal ? 'ready' : 'stream-only',
        };
        newEph[id] = tr;
        items.push({ uid: createUid('q'), trackId: id });
      }

      if (Object.keys(newEph).length > 0) {
        ephemeralTracksRef.current = { ...ephemeralTracksRef.current, ...newEph };
        setEphemeralTracks(ephemeralTracksRef.current);
      }

      queueRef.current = items;
      setQueue(items);
      currentQueueUidRef.current = items[0].uid;
      setCurrentQueueUid(items[0].uid);
      await playQueueItem(items[0].uid, true);
      if (opts?.label) {
        pushToast(
          opts.shuffle
            ? `Shuffling ${opts.label}.`
            : isAlbum
              ? `Playing album "${opts.label}".`
              : `Playing ${opts.label}.`
        );
      }
    },
    [handlePlaySingleTrack, handleTidalAction, playQueueItem, pushToast, setAlbumAutoplaySuppressed]
  );

  const handleToggleAutoDownload = useCallback(() => {
    const next = !tidarrStatus?.autoDownload;
    setTidarrStatus((prev) => (prev ? { ...prev, autoDownload: next } : prev));
    void handleSaveTidarrConfig({ autoDownload: next });
  }, [handleSaveTidarrConfig, tidarrStatus?.autoDownload]);

  const handleTidalManualDownload = useCallback(
    async (tidalTrack: TidalSearchTrack) => {
      try {
        const res = await startTidalDownload(tidalTrack, 'download-only', {
          quality: tidarrStatus?.quality,
          forceDownload: true,
        });
        if (res.status === 'ready' && res.localPath) {
          pushToast(`"${tidalTrack.fullTitle}" is already saved on disk.`);
          return;
        }
        const existing = tracksRef.current.find((t) => t.tidalId === tidalTrack.id);
        if (existing) {
          const nextState = existing.downloadState === 'stream-only' ? 'streaming' : 'downloading';
          tracksRef.current = tracksRef.current.map((t) =>
            t.id === existing.id ? { ...t, downloadState: nextState } : t
          );
          setTracks([...tracksRef.current]);
        }
        pushToast(`Downloading "${tidalTrack.fullTitle}" via Tidarr…`);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Could not start Tidarr download.', {
          tone: 'error',
        });
      }
    },
    [pushToast, tidarrStatus?.quality]
  );

  const handleImportTidarrFolder = useCallback(async () => {
    setIsImportingTidarrFolder(true);
    try {
      const scan = await scanLocalLibrary();
      const existingPaths = new Set(
        tracksRef.current.map((t) => t.serverFilePath).filter((p): p is string => Boolean(p))
      );
      const missing = scan.files.filter((f) => !existingPaths.has(f.relPath)).map((f) => f.relPath);
      if (missing.length === 0) {
        pushToast(`All ${scan.files.length} files from the Tidarr folder are already in Onda.`);
        return;
      }

      let importedCount = 0;
      const chunkSize = 30;
      for (let i = 0; i < missing.length; i += chunkSize) {
        const batch = missing.slice(i, i + chunkSize);
        const metas = await probeLocalBatch(batch);
        const newTracks: Track[] = metas.map((meta) => ({
          id: createUid('trk'),
          fileName: meta.fileName,
          title: meta.title,
          artist: meta.artist,
          album: meta.album,
          duration: meta.duration,
          format: meta.format,
          codec: meta.codec,
          sampleRate: meta.sampleRate,
          bitsPerSample: meta.bitsPerSample,
          bitrate: meta.bitrate,
          channels: meta.channels,
          lossless: meta.lossless,
          fileSize: meta.fileSize,
          artworkUrl: meta.hasCover ? buildLocalCoverUrl(meta.serverFilePath) : null,
          waveformPeaks: deterministicFallback(meta.serverFilePath).peaks,
          addedAt: Date.now() + importedCount,
          storageMode: 'local-server',
          trackNo: meta.trackNo,
          discNo: meta.discNo,
          replayGainDb: meta.replayGainDb,
          serverFilePath: meta.serverFilePath,
          downloadState: 'ready',
        }));

        if (newTracks.length > 0) {
          importedCount += newTracks.length;
          tracksRef.current = [...tracksRef.current, ...newTracks];
          setTracks([...tracksRef.current]);
          for (const tr of newTracks) {
            void saveTrackRecord(tr, null, null).catch(() => {});
          }
        }
      }

      setTidarrStatus((prev) =>
        prev ? { ...prev, localFileCount: scan.files.length } : prev
      );
      pushToast(`Imported ${importedCount} ${importedCount === 1 ? 'track' : 'tracks'} from Tidarr folder (zero copy).`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not scan Tidarr music folder.', {
        tone: 'error',
      });
    } finally {
      setIsImportingTidarrFolder(false);
    }
  }, [pushToast]);

  // ---------------- UPnP / DLNA Hi-Res Casting ----------------
  pickNextQueueItemRef.current = pickNextQueueItem;

  const buildUpnpTrackPayload = useCallback(
    async (trackId: string, stageBrowserFile = true): Promise<UpnpTrackPayload | null> => {
      const track = findTrackById(trackId);
      if (!track) return null;

      if (!track.serverFilePath && !track.tidalId && stageBrowserFile) {
        const memFile = memoryFilesRef.current.get(track.id);
        let file = memFile || null;
        if (!file) {
          const resolved = await resolveStoredFile(track.id, true);
          if (resolved.status === 'ok') file = resolved.file;
        }
        if (!file) {
          pushToast(`Cannot access local file for "${track.title}" to cast.`, { tone: 'warn' });
          return null;
        }
        await stageTrackFileForUpnp(track.id, file);
      }

      return {
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration: track.duration,
        format: track.format,
        sampleRate: track.sampleRate,
        bitsPerSample: track.bitsPerSample,
        bitrate: track.bitrate,
        channels: track.channels,
        fileSize: track.fileSize,
        artworkUrl: track.artworkUrl,
        serverFilePath: track.serverFilePath ?? null,
        tidalId: track.tidalId ?? null,
      };
    },
    [pushToast]
  );

  const castTrackById = useCallback(
    async (trackId: string, seekSeconds = 0) => {
      try {
        const payload = await buildUpnpTrackPayload(trackId, true);
        if (!payload) return;
        const nextItem = pickNextQueueItemRef.current?.(true) || null;
        let nextPayload: UpnpTrackPayload | null = null;
        if (nextItem && nextItem.trackId !== trackId) {
          const nextTrack = tracksRef.current.find((t) => t.id === nextItem.trackId);
          // Only pre-queue immediately if zero-staging (local server / Tidal) or already cached in memory
          if (nextTrack && (nextTrack.serverFilePath || nextTrack.tidalId)) {
            nextPayload = await buildUpnpTrackPayload(nextTrack.id, false).catch(() => null);
          }
        }
        const nextState = await castTrackToUpnp(payload, nextPayload, seekSeconds);
        upnpLastTimeUpdateRef.current = Date.now();
        setUpnpDisplayTime(nextState.currentTime);
        setUpnpState(nextState);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Failed to cast track to receiver.', {
          tone: 'error',
        });
      }
    },
    [buildUpnpTrackPayload, pushToast]
  );

  castTrackByIdRef.current = castTrackById;

  const handleScanUpnp = useCallback(async () => {
    setUpnpScanning(true);
    try {
      const res = await scanUpnpDevices();
      setUpnpDevices(res.devices);
      setUpnpLanIps(res.lanIps);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'UPnP scan failed.', { tone: 'error' });
    } finally {
      setUpnpScanning(false);
    }
  }, [pushToast]);

  const handleAddUpnpDevice = useCallback(
    async (address: string) => {
      const res = await addUpnpDevice(address);
      setUpnpDevices(res.devices);
      pushToast(`Added "${res.device.friendlyName}".`);
    },
    [pushToast]
  );

  const stopLiveCastPipeline = useCallback(async () => {
    if (upnpLiveWsRef.current) {
      try {
        upnpLiveWsRef.current.close();
      } catch {
        // ignore
      }
      upnpLiveWsRef.current = null;
    }
    await engineRef.current?.setLiveCastOutput(false);
  }, []);

  const startLiveCastPipeline = useCallback(
    async (trackMeta?: { title?: string; artist?: string; album?: string }) => {
      const engine = engineRef.current;
      if (!engine) return null;
      await stopLiveCastPipeline();

      const sr = await engine.setLiveCastOutput(true, (buf) => {
        const ws = upnpLiveWsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 65536) {
          ws.send(buf);
        }
      });

      const ws = openUpnpLiveSocket(sr);
      upnpLiveWsRef.current = ws;

      try {
        await new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('Live audio socket timed out.')), 3000);
          ws.onopen = () => {
            clearTimeout(timer);
            resolve();
          };
          ws.onerror = () => {
            clearTimeout(timer);
            reject(new Error('Live audio socket failed to connect.'));
          };
        });

        const nextState = await startUpnpLiveStream({
          sampleRate: sr,
          title: trackMeta?.title || 'Onda Live Mix',
          artist: trackMeta?.artist || 'Onda Lossless',
          album: trackMeta?.album || '',
        });
        upnpStateRef.current = nextState;
        setUpnpState(nextState);
        return nextState;
      } catch (err) {
        await stopLiveCastPipeline();
        throw err;
      }
    },
    [stopLiveCastPipeline]
  );

  const handleConnectUpnp = useCallback(
    async (udn: string, modeOverride?: UpnpCastMode) => {
      const mode = modeOverride ?? upnpCastModeRef.current;
      const prevTrackId = snapshotCurrentTrackIdRef.current;
      const prevTime = snapshot.currentTime;
      const prevTrack = prevTrackId ? tracksRef.current.find((t) => t.id === prevTrackId) : undefined;

      const nextState = await connectUpnpDevice(udn);
      upnpStateRef.current = nextState;
      setUpnpState(nextState);
      setVolume(nextState.volume / 100);
      setMuted(nextState.muted);

      if (mode === 'live-mix') {
        try {
          await startLiveCastPipeline(prevTrack);
          pushToast(`Live Mix streaming to "${nextState.deviceName}" (Crossfade + EQ active).`);
        } catch (err) {
          await disconnectUpnpDevice().catch(() => {});
          upnpStateRef.current = null;
          setUpnpState(null);
          throw err;
        }
      } else {
        await stopLiveCastPipeline();
        await engineRef.current?.pause();
        pushToast(`Direct File output connected to "${nextState.deviceName}".`);
        if (prevTrackId) {
          await castTrackById(prevTrackId, prevTime > 3 ? prevTime : 0);
        }
      }
    },
    [castTrackById, pushToast, snapshot.currentTime, startLiveCastPipeline, stopLiveCastPipeline]
  );

  const handleChangeUpnpCastMode = useCallback(
    async (nextMode: UpnpCastMode) => {
      setUpnpCastMode(nextMode);
      upnpCastModeRef.current = nextMode;
      const st = upnpStateRef.current;
      if (!st?.connected || st.mode === nextMode) return;

      try {
        const activeId = st.currentTrackId || snapshotCurrentTrackIdRef.current;
        const activeTrack = activeId ? tracksRef.current.find((t) => t.id === activeId) : undefined;
        if (nextMode === 'live-mix') {
          await startLiveCastPipeline(activeTrack);
          if (activeId) {
            const qItem = queueRef.current.find((q) => q.trackId === activeId);
            if (qItem) await playQueueItem(qItem.uid, false);
          }
          pushToast('Switched to Live Mix (Dual-Deck Crossfade + EQ active).');
        } else {
          await stopLiveCastPipeline();
          const curTime = snapshot.currentTime;
          await engineRef.current?.pause();
          if (activeId) {
            await castTrackById(activeId, curTime > 3 ? curTime : 0);
          }
          pushToast('Switched to Direct File (native receiver DAC, no crossfade).');
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Failed to switch UPnP mode.', {
          tone: 'error',
        });
      }
    },
    [castTrackById, playQueueItem, pushToast, snapshot.currentTime, startLiveCastPipeline, stopLiveCastPipeline]
  );

  const handleDisconnectUpnp = useCallback(async () => {
    try {
      await stopLiveCastPipeline();
      const nextState = await disconnectUpnpDevice();
      upnpStateRef.current = nextState;
      setUpnpState(nextState);
      setUpnpDisplayTime(0);
      pushToast('Returned audio output to This PC.');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to disconnect receiver.', {
        tone: 'error',
      });
    }
  }, [pushToast, stopLiveCastPipeline]);

  // Initial UPnP device load + SSE subscription
  useEffect(() => {
    void getUpnpDevices()
      .then((res) => {
        setUpnpDevices(res.devices);
        setUpnpState(res.state);
        setUpnpLanIps(res.lanIps);
      })
      .catch(() => {});

    const unsub = subscribeUpnpEvents({
      onDevices: (list) => setUpnpDevices(list),
      onState: (st) => {
        upnpLastTimeUpdateRef.current = Date.now();
        setUpnpDisplayTime(st.currentTime);
        setUpnpState(st);
      },
      onTrackAdvanced: ({ trackId }) => {
        if (upnpStateRef.current?.mode !== 'direct-file') return;
        const q = queueRef.current;
        const curIdx = q.findIndex((i) => i.uid === currentQueueUidRef.current);
        const match =
          q.slice(curIdx + 1).find((i) => i.trackId === trackId) ||
          q.find((i) => i.trackId === trackId);
        if (match) {
          currentQueueUidRef.current = match.uid;
          setCurrentQueueUid(match.uid);
        }
      },
      onTrackEnded: () => {
        if (upnpStateRef.current?.mode !== 'direct-file') return;
        const nextItem = pickNextQueueItemRef.current?.(true);
        if (nextItem) {
          currentQueueUidRef.current = nextItem.uid;
          setCurrentQueueUid(nextItem.uid);
          void castTrackByIdRef.current?.(nextItem.trackId, 0);
        }
      },
    });
    return () => unsub();
  }, []);

  // Smooth 200ms playhead interpolation while AVR is playing (direct-file mode only)
  useEffect(() => {
    if (!upnpState?.connected || upnpState.mode !== 'direct-file' || upnpState.transportState !== 'PLAYING') return;
    const baseTime = upnpState.currentTime;
    const baseStamp = upnpLastTimeUpdateRef.current;
    const dur = upnpState.duration;
    const id = window.setInterval(() => {
      const elapsed = (Date.now() - baseStamp) / 1000;
      const next = dur > 0 ? Math.min(dur, baseTime + elapsed) : baseTime + elapsed;
      setUpnpDisplayTime(next);
    }, 200);
    return () => clearInterval(id);
  }, [upnpState?.connected, upnpState?.mode, upnpState?.transportState, upnpState?.currentTime, upnpState?.duration]);

  // Keep AVR gapless SetNextAVTransportURI synced when queue changes during direct-file cast
  useEffect(() => {
    if (!upnpState?.connected || upnpState.mode !== 'direct-file' || upnpState.transportState !== 'PLAYING') return;
    const nextItem = pickNextQueueItem(true);
    if (!nextItem || nextItem.trackId === upnpState.currentTrackId) {
      void setUpnpNextTrack(null);
      return;
    }
    const nextTrack = tracksRef.current.find((t) => t.id === nextItem.trackId);
    if (nextTrack && (nextTrack.serverFilePath || nextTrack.tidalId)) {
      void buildUpnpTrackPayload(nextTrack.id, false).then((p) => {
        if (p) void setUpnpNextTrack(p);
      });
    }
  }, [queue, currentQueueUid, shuffle, repeat, upnpState?.connected, upnpState?.mode, upnpState?.transportState, upnpState?.currentTrackId, pickNextQueueItem, buildUpnpTrackPayload]);

  const handleSeekUnified = useCallback((sec: number) => {
    if (upnpStateRef.current?.connected && upnpStateRef.current.mode === 'direct-file') {
      setUpnpDisplayTime(sec);
      upnpLastTimeUpdateRef.current = Date.now();
      void controlUpnp('seek', sec).then(setUpnpState).catch(() => {});
    } else {
      engineRef.current?.seek(sec);
    }
  }, []);

  const handleVolumeUnified = useCallback((val: number) => {
    setMuted(false);
    setVolume(val);
    if (upnpStateRef.current?.connected) {
      if (upnpVolTimerRef.current) clearTimeout(upnpVolTimerRef.current);
      upnpVolTimerRef.current = window.setTimeout(() => {
        void controlUpnp('volume', Math.round(val * 100)).catch(() => {});
      }, 80);
    }
  }, []);

  const handleMuteUnified = useCallback(() => {
    setMuted((m) => {
      const next = !m;
      if (upnpStateRef.current?.connected) {
        void controlUpnp('mute', next).catch(() => {});
      }
      return next;
    });
  }, []);

  const displaySnapshot: EngineSnapshot = useMemo(() => {
    if (!upnpState?.connected || upnpState.mode !== 'direct-file') return snapshot;
    const activeId = upnpState.currentTrackId || snapshot.currentTrackId;
    const activeTrack = activeId ? tracksById.get(activeId) : null;
    return {
      ...snapshot,
      isPlaying: upnpState.transportState === 'PLAYING',
      isLoading: upnpState.transportState === 'TRANSITIONING',
      currentTrackId: activeId,
      currentTime: upnpDisplayTime,
      duration: upnpState.duration > 0 ? upnpState.duration : activeTrack?.duration || 0,
      isGaplessArmed: upnpState.gaplessArmed,
      crossfade: {
        ...snapshot.crossfade,
        active: false,
      },
      vu: { left: 0, right: 0 },
    };
  }, [upnpState, snapshot, upnpDisplayTime, tracksById]);

  const currentTrack = displaySnapshot.currentTrackId ? tracksById.get(displaySnapshot.currentTrackId) || null : null;
  const outgoingTrack = snapshot.crossfade.outgoingTrackId
    ? tracksById.get(snapshot.crossfade.outgoingTrackId) || null
    : null;
  const incomingTrack = snapshot.crossfade.incomingTrackId
    ? tracksById.get(snapshot.crossfade.incomingTrackId) || null
    : null;

  return (
    <div className="app-shell ytm-mode">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="audio/*,.flac,.wav,.aiff,.aif,.alac,.m4a,.mp3,.ogg,.opus,.aac,.webm"
        style={{ display: 'none' }}
        onChange={(e) => void handleFileInputChange(e)}
      />
      <input
        ref={playlistImportRef}
        type="file"
        accept=".m3u,.m3u8,.json"
        style={{ display: 'none' }}
        onChange={(e) => void handleImportPlaylistFile(e)}
      />

      {isOsDragging && (
        <div className="global-drop-banner">
          Drop audio files to import, onto a playlist to organize, or onto the queue to schedule
        </div>
      )}

      {pendingPermissionIds.length > 0 && (
        <div className="permission-banner floating-permission-banner" role="status">
          <ShieldCheck size={15} className="perm-icon" />
          <span>
            {pendingPermissionIds.length} saved {pendingPermissionIds.length === 1 ? 'file needs' : 'files need'} read permission after reload.
          </span>
          <button type="button" className="toolbar-btn primary" onClick={() => void handleRestorePermissions()}>
            Restore file access
          </button>
          <button
            type="button"
            className="icon-btn-xs"
            aria-label="Dismiss permission banner"
            onClick={() => setPendingPermissionIds([])}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <PlayerShell
          tracks={tracks}
          playlists={playlists}
          tracksById={tracksById}
          currentTrack={currentTrack}
          outgoingTrack={outgoingTrack}
          incomingTrack={incomingTrack}
          snapshot={displaySnapshot}
          volume={volume}
          muted={muted}
          shuffle={shuffle}
          repeat={repeat}
          crossfadeEnabled={crossfadeEnabled}
          crossfadeDuration={crossfadeDuration}
          crossfadeCurve={crossfadeCurve}
          eqOpen={eqOpen}
          eqEnabled={eqEnabled}
          eqBands={eqBands}
          eqPreampDb={eqPreampDb}
          eqAutoPreamp={eqAutoPreamp}
          eqMode={eqMode}
          eqProfiles={allEqProfiles}
          eqActiveProfileId={eqActiveProfileId}
          eqAutoSwitchGenre={eqAutoSwitchGenre}
          getEqFrequencyResponse={getEqFrequencyResponse}
          isCurrentFavorite={currentTrack ? favoriteTrackKeys.includes(getTrackFavoriteKey(currentTrack)) : false}
          onToggleFavoriteCurrent={() => handleToggleFavoriteTrack(currentTrack)}
          coverAccentEnabled={coverAccentEnabled}
          upnpState={upnpState}
          queue={queue}
          currentQueueUid={currentQueueUid}
          tidarrStatus={tidarrStatus}
          tidalJobs={tidalJobs}
          isImportingFolder={isImportingTidarrFolder}
          theme={theme}
          focusSearchTick={searchFocusTick}
          onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          onTogglePlay={() => void handleTogglePlay()}
          onPrev={() => void handlePrev()}
          onNext={() => void handleNext()}
          onSeek={handleSeekUnified}
          onVolumeChange={handleVolumeUnified}
          onToggleMute={handleMuteUnified}
          onToggleShuffle={() => setShuffle((s) => !s)}
          onCycleRepeat={() =>
            setRepeat((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'))
          }
          onToggleCrossfade={() => setCrossfadeEnabled((c) => !c)}
          onCrossfadeDurationChange={setCrossfadeDuration}
          onCrossfadeCurveChange={setCrossfadeCurve}
          onToggleEqDrawer={() => setEqOpen((o) => !o)}
          onToggleEqEnabled={() => setEqEnabled((e) => !e)}
          onChangeEqMode={setEqMode}
          onChangeEqBand={handleChangeEqBand}
          onChangeEqPreamp={setEqPreampDb}
          onToggleAutoPreamp={() => setEqAutoPreamp((v) => !v)}
          onSelectEqProfile={(id) => handleSelectEqProfile(id, false)}
          onSaveEqProfile={handleSaveEqProfile}
          onDeleteEqProfile={handleDeleteEqProfile}
          onToggleAutoSwitchGenre={() => {
            lastGenreAutoTrackIdRef.current = null;
            setEqAutoSwitchGenre((v) => !v);
          }}
          onResetEq={handleResetEq}
          onPlayTrack={(id, ctx) => void handlePlayTrackFromList(id, ctx)}
          onPlaySingleTrack={(id, ctx) => void handlePlaySingleTrack(id, ctx)}
          onPlayRecommended={(rec, mode) => void handlePlayRecommendedTrack(rec, mode)}
          onPlayAll={(list, opts) => void handlePlayAll(list, opts)}
          onQueueAll={handleQueueAll}
          onPlayNextMany={handlePlayNextMany}
          onAddToQueueMany={(ids) => handleAddToQueueMany(ids)}
          onCreatePlaylist={handleCreatePlaylist}
          onRenamePlaylist={handleRenamePlaylist}
          onDeletePlaylist={handleDeletePlaylist}
          onImportPlaylist={() => playlistImportRef.current?.click()}
          onChooseFiles={() => fileInputRef.current?.click()}
          onDropFilesOnPlaylist={(targetId, dt) => {
            void extractDroppedAudio(dt).then((entries) => {
              void importAudioEntries(
                entries,
                targetId === 'all' ? { kind: 'library' } : { kind: 'playlist', playlistId: targetId }
              );
            });
          }}
          onDropTracksOnPlaylist={handleAddTracksToPlaylist}
          onDropFilesOnStage={(dt) => {
            void extractDroppedAudio(dt).then((entries) => {
              void importAudioEntries(entries, { kind: 'library' });
            });
          }}
          onJumpToQueueItem={(uid) => void playQueueItem(uid, true)}
          onRemoveQueueItem={handleRemoveQueueItem}
          onReorderQueue={handleReorderQueue}
          onDropFilesAtIndex={(dt, index) => {
            void extractDroppedAudio(dt).then((entries) => {
              void importAudioEntries(entries, { kind: 'queue', index });
            });
          }}
          onDropTracksAtIndex={(trackIds, index) => handleAddToQueueMany(trackIds, index)}
          onClearQueue={handleClearQueue}
          onSaveQueueAsPlaylist={handleSaveQueueAsPlaylist}
          autoplayEnabled={autoplayEnabled && !autoplaySuppressedForAlbum}
          autoplayPausedForAlbum={autoplayEnabled && autoplaySuppressedForAlbum}
          discoveryMode={discoveryMode}
          isLoadingAutoplay={isLoadingAutoplay}
          onToggleAutoplay={handleToggleAutoplay}
          onCycleDiscoveryMode={handleCycleDiscoveryMode}
          onRefreshAutoplay={() => {
            const cur = findTrackById(snapshot.currentTrackId);
            if (cur) void refillAutoplayQueue(cur, { replaceExisting: true, force: true });
          }}
          onPromoteAutoplayItem={handlePromoteAutoplayItem}
          onOpenTasteModal={handleOpenTasteModal}
          activeArtist={activeArtist}
          canArtistGoBack={artistStack.length > 1}
          onOpenArtist={handleOpenArtist}
          onArtistBack={handleArtistBack}
          onClearArtist={handleClearArtist}
          onPlayTidalList={(list, opts) => void handlePlayTidalTrackList(list, opts)}
          onRefreshTidarrStatus={() => refreshTidarrStatus(true)}
          onSaveTidarrConfig={handleSaveTidarrConfig}
          onToggleAutoDownload={handleToggleAutoDownload}
          onTidalAction={(track, mode) => void handleTidalAction(track, mode)}
          onManualDownload={(track) => void handleTidalManualDownload(track)}
          onImportFolder={() => void handleImportTidarrFolder()}
          onOpenSignalModal={() => setSignalModalOpen(true)}
          onOpenUpnpModal={() => {
            setUpnpModalOpen(true);
            void handleScanUpnp();
          }}
          onDisconnectUpnp={() => void handleDisconnectUpnp()}
        />

      {tasteModalOpen && (
        <Suspense fallback={null}>
          <TasteModal
            profile={tasteProfile}
            discoveryMode={discoveryMode}
            autoplayEnabled={autoplayEnabled && !autoplaySuppressedForAlbum}
            loading={tasteLoading}
            onChangeDiscoveryMode={handleChangeDiscoveryMode}
            onToggleAutoplay={handleToggleAutoplay}
            onRefresh={() => void refreshTasteProfile()}
            onReset={handleResetTasteProfile}
            onClose={() => setTasteModalOpen(false)}
            onOpenArtist={handleOpenArtist}
          />
        </Suspense>
      )}

      {signalModalOpen && (
        <Suspense fallback={null}>
          <SignalModal
            track={currentTrack}
            snapshot={displaySnapshot}
            upnpState={upnpState}
            silenceAwareCrossfade={silenceAwareCrossfade}
            autoGaplessAlbum={autoGaplessAlbum}
            replayGainEnabled={replayGainEnabled}
            coverAccentEnabled={coverAccentEnabled}
            outputDeviceId={outputDeviceId}
            onToggleSilenceAware={() => setSilenceAwareCrossfade((v) => !v)}
            onToggleAutoGapless={() => {
              setAutoGaplessUserToggled(true);
              setAutoGaplessAlbum((v) => !v);
            }}
            onToggleReplayGain={() => setReplayGainEnabled((v) => !v)}
            onToggleCoverAccent={() => setCoverAccentEnabled((v) => !v)}
            onSelectOutputDevice={(id) => void handleSelectOutputDevice(id)}
            onClose={() => setSignalModalOpen(false)}
          />
        </Suspense>
      )}

      {upnpModalOpen && (
        <Suspense fallback={null}>
          <UpnpModal
            devices={upnpDevices}
            state={upnpState}
            castMode={upnpCastMode}
            lanIps={upnpLanIps}
            scanning={upnpScanning}
            onScan={() => void handleScanUpnp()}
            onChangeCastMode={(mode) => void handleChangeUpnpCastMode(mode)}
            onAddDevice={handleAddUpnpDevice}
            onConnect={(udn) => handleConnectUpnp(udn)}
            onDisconnect={handleDisconnectUpnp}
            onClose={() => setUpnpModalOpen(false)}
          />
        </Suspense>
      )}

      {toasts.length > 0 && (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast-item ${toast.tone || 'info'}`}>
              <span>{toast.message}</span>
              {toast.actionLabel && toast.onAction && (
                <button
                  type="button"
                  className="toast-action-btn"
                  onClick={() => {
                    toast.onAction?.();
                    dismissToast(toast.id);
                  }}
                >
                  {toast.actionLabel}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
