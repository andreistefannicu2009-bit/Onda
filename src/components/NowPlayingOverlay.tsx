import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ListEnd,
  ListStart,
  Loader2,
  Music2,
  Play,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { fetchAutoplayNext } from '../api/recommend';
import type {
  ArtistOpenRequest,
  DiscoveryMode,
  QueueItem,
  RecommendedTrack,
  Track,
} from '../types/audio';
import { formatSampleRate, formatTime } from '../utils/format';
import { ArtistLinks } from './ArtistLinks';
import { LyricsPanel } from './LyricsPanel';
import { QueuePanel } from './QueuePanel';

export type NowPlayingTab = 'queue' | 'similar' | 'credits' | 'lyrics';

interface NowPlayingOverlayProps {
  track: Track;
  activeTab: NowPlayingTab;
  onChangeTab: (tab: NowPlayingTab) => void;
  onClose: () => void;
  currentTime: number;
  isPlaying: boolean;
  onSeek: (timeSeconds: number) => void;
  // QueuePanel passthrough
  queue: QueueItem[];
  currentQueueUid: string | null;
  tracksById: Map<string, Track>;
  autoplayEnabled: boolean;
  autoplayPausedForAlbum?: boolean;
  discoveryMode: DiscoveryMode;
  isLoadingAutoplay: boolean;
  onJumpToQueueItem: (uid: string) => void;
  onRemoveQueueItem: (uid: string) => void;
  onReorderQueue: (fromUid: string, toIndex: number) => void;
  onDropFilesAtIndex: (dt: DataTransfer, index: number) => void;
  onDropTracksAtIndex: (trackIds: string[], index: number) => void;
  onClearQueue: () => void;
  onSaveQueueAsPlaylist: (name: string) => void;
  onToggleAutoplay: () => void;
  onCycleDiscoveryMode: () => void;
  onRefreshAutoplay: () => void;
  onPromoteAutoplayItem: (uid: string) => void;
  onOpenTasteModal: () => void;
  onPlayRecommended: (rec: RecommendedTrack, mode: 'play' | 'queue' | 'play-next') => void;
  onOpenArtist?: (req: ArtistOpenRequest) => void;
  onOpenSignalModal: () => void;
}

const TABS: Array<{ id: NowPlayingTab; label: string }> = [
  { id: 'queue', label: 'Up next' },
  { id: 'similar', label: 'Similar tracks' },
  { id: 'credits', label: 'Credits' },
  { id: 'lyrics', label: 'Lyrics' },
];

export const NowPlayingOverlay: React.FC<NowPlayingOverlayProps> = ({
  track,
  activeTab,
  onChangeTab,
  onClose,
  currentTime,
  isPlaying,
  onSeek,
  queue,
  currentQueueUid,
  tracksById,
  autoplayEnabled,
  autoplayPausedForAlbum = false,
  discoveryMode,
  isLoadingAutoplay,
  onJumpToQueueItem,
  onRemoveQueueItem,
  onReorderQueue,
  onDropFilesAtIndex,
  onDropTracksAtIndex,
  onClearQueue,
  onSaveQueueAsPlaylist,
  onToggleAutoplay,
  onCycleDiscoveryMode,
  onRefreshAutoplay,
  onPromoteAutoplayItem,
  onOpenTasteModal,
  onPlayRecommended,
  onOpenArtist,
  onOpenSignalModal,
}) => {
  const [similarTracks, setSimilarTracks] = useState<RecommendedTrack[]>([]);
  const [similarLoading, setSimilarLoading] = useState(false);
  const [similarError, setSimilarError] = useState<string | null>(null);
  const similarCacheRef = useRef<Map<string, RecommendedTrack[]>>(new Map());
  const [artFailed, setArtFailed] = useState(false);

  useEffect(() => {
    setArtFailed(false);
  }, [track.artworkUrl]);

  // Escape closes immersive overlay
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loadSimilar = async (force = false, signal?: AbortSignal) => {
    const key = `${track.artist.toLowerCase()}::${track.title.toLowerCase()}::${discoveryMode}`;
    if (!force && similarCacheRef.current.has(key)) {
      setSimilarTracks(similarCacheRef.current.get(key) || []);
      setSimilarError(null);
      setSimilarLoading(false);
      return;
    }
    setSimilarLoading(true);
    setSimilarError(null);
    try {
      const res = await fetchAutoplayNext(
        {
          seedTrack: {
            title: track.title,
            artist: track.artist,
            album: track.album,
            genre: track.genre,
            duration: track.duration,
            tidalId: track.tidalId ?? null,
            localPath: track.serverFilePath ?? null,
          },
          recentTracks: [],
          excludeKeys: [],
          count: 10,
          discoveryMode,
        },
        signal
      );
      if (signal?.aborted) return;
      similarCacheRef.current.set(key, res.recommendations);
      setSimilarTracks(res.recommendations);
    } catch (err) {
      if (signal?.aborted) return;
      setSimilarError(err instanceof Error ? err.message : 'Could not load similar tracks.');
      setSimilarTracks([]);
    } finally {
      if (!signal?.aborted) setSimilarLoading(false);
    }
  };

  useEffect(() => {
    if (activeTab !== 'similar') return;
    const controller = new AbortController();
    void loadSimilar(false, controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, track.id, discoveryMode]);

  const sourceLabel = track.serverFilePath
    ? 'Local disk (lossless)'
    : track.tidalId
      ? 'Tidal stream (via Tidarr)'
      : 'Local library file';

  const qualityLabel =
    track.bitsPerSample && track.sampleRate
      ? `${track.bitsPerSample}-bit / ${formatSampleRate(track.sampleRate)}`
      : formatSampleRate(track.sampleRate);

  return (
    <section
      className="np-overlay"
      role="dialog"
      aria-modal="false"
      aria-label={`Now playing: ${track.title}`}
    >
      {/* Full-bleed blurred album art backdrop */}
      <div className="np-backdrop" aria-hidden="true">
        {track.artworkUrl && !artFailed ? (
          <img src={track.artworkUrl} alt="" className="np-backdrop-img" />
        ) : (
          <div
            className="np-backdrop-fallback"
            style={
              track.accentColor
                ? ({ '--np-accent': track.accentColor } as React.CSSProperties)
                : undefined
            }
          />
        )}
        <div className="np-scrim" />
      </div>

      {/* Top Bar: Minimize + Tidal Pill Tabs */}
      <div className="np-topbar">
        <button
          type="button"
          className="np-collapse-btn"
          onClick={onClose}
          aria-label="Close now playing view"
          title="Close (Esc)"
        >
          <ChevronDown size={18} />
          <span>Minimize</span>
        </button>

        <div className="np-tabs" role="tablist" aria-label="Now playing view">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              className={`np-tab ${activeTab === t.id ? 'active' : ''}`}
              onClick={() => onChangeTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Split Stage: Large Square Cover Left + Active Panel Right */}
      <div className="np-stage">
        <div className="np-art-col">
          <div className="np-cover-card">
            {track.artworkUrl && !artFailed ? (
              <img
                src={track.artworkUrl}
                alt={track.album || track.title}
                className="np-cover-img"
                onError={() => setArtFailed(true)}
              />
            ) : (
              <div className="np-cover-fallback" aria-hidden="true">
                <Music2 size={72} strokeWidth={1.2} />
              </div>
            )}
          </div>
          <div className="np-art-caption">
            <h1 className="np-track-title">{track.title}</h1>
            <div className="np-track-sub">
              <ArtistLinks
                artist={track.artist}
                trackTitle={track.title}
                tidalId={track.tidalId}
                onOpenArtist={(req) => {
                  onClose();
                  onOpenArtist?.(req);
                }}
              />
              {track.album && <span className="np-album-sep">· {track.album}</span>}
            </div>
          </div>
        </div>

        <div className="np-panel-col">
          {activeTab === 'lyrics' && (
            <LyricsPanel
              variant="immersive"
              track={track}
              currentTime={currentTime}
              onSeek={onSeek}
              onClose={onClose}
              onOpenArtist={(req) => {
                onClose();
                onOpenArtist?.(req);
              }}
            />
          )}

          {activeTab === 'queue' && (
            <div className="np-queue-wrap">
              <QueuePanel
                queue={queue}
                currentQueueUid={currentQueueUid}
                tracksById={tracksById}
                isPlaying={isPlaying}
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
                onOpenArtist={(req) => {
                  onClose();
                  onOpenArtist?.(req);
                }}
              />
            </div>
          )}

          {activeTab === 'similar' && (
            <div className="np-similar-wrap" role="region" aria-label="Similar tracks">
              <div className="np-subpanel-head">
                <span>Similar to {track.title}</span>
                <button
                  type="button"
                  className="np-ghost-btn"
                  disabled={similarLoading}
                  onClick={() => void loadSimilar(true)}
                >
                  <RefreshCw size={13} className={similarLoading ? 'spin' : ''} />
                  <span>Refresh</span>
                </button>
              </div>

              {similarLoading ? (
                <div className="np-empty-state">
                  <Loader2 size={20} className="spin" />
                  <span>Finding similar tracks…</span>
                </div>
              ) : similarError ? (
                <div className="np-empty-state">
                  <span>{similarError}</span>
                  <button
                    type="button"
                    className="np-ghost-btn"
                    onClick={() => void loadSimilar(true)}
                  >
                    Retry
                  </button>
                </div>
              ) : similarTracks.length === 0 ? (
                <div className="np-empty-state">
                  <span>No similar tracks available right now.</span>
                </div>
              ) : (
                <div className="np-similar-list">
                  {similarTracks.map((rec) => (
                    <div
                      key={rec.id}
                      className="np-similar-row"
                      onDoubleClick={() => onPlayRecommended(rec, 'play')}
                    >
                      <button
                        type="button"
                        className="np-sim-cover"
                        aria-label={`Play ${rec.title}`}
                        onClick={() => onPlayRecommended(rec, 'play')}
                      >
                        {rec.coverUrl ? (
                          <img src={rec.coverUrl} alt="" loading="lazy" />
                        ) : (
                          <Music2 size={16} />
                        )}
                        <span className="np-sim-play-overlay">
                          <Play size={14} fill="currentColor" />
                        </span>
                      </button>

                      <div className="np-sim-meta">
                        <div className="np-sim-title">{rec.title}</div>
                        <div className="np-sim-sub">
                          <ArtistLinks
                            artist={rec.artist}
                            trackTitle={rec.title}
                            tidalId={rec.tidalId}
                            onOpenArtist={(req) => {
                              onClose();
                              onOpenArtist?.(req);
                            }}
                          />
                          {rec.reason && <span className="np-sim-reason"> · {rec.reason}</span>}
                        </div>
                      </div>

                      <div className="np-sim-actions">
                        <button
                          type="button"
                          className="np-sim-btn"
                          title="Play next"
                          aria-label={`Play ${rec.title} next`}
                          onClick={() => onPlayRecommended(rec, 'play-next')}
                        >
                          <ListStart size={14} />
                        </button>
                        <button
                          type="button"
                          className="np-sim-btn"
                          title="Add to queue"
                          aria-label={`Add ${rec.title} to queue`}
                          onClick={() => onPlayRecommended(rec, 'queue')}
                        >
                          <ListEnd size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'credits' && (
            <div className="np-credits-wrap" role="region" aria-label="Track credits and specs">
              <div className="np-credits-card">
                <h2 className="np-credits-heading">Track &amp; Audio Details</h2>
                <dl className="np-credits-grid">
                  <div>
                    <dt>Title</dt>
                    <dd>{track.title}</dd>
                  </div>
                  <div>
                    <dt>Artist</dt>
                    <dd>
                      <ArtistLinks
                        artist={track.artist}
                        trackTitle={track.title}
                        tidalId={track.tidalId}
                        onOpenArtist={(req) => {
                          onClose();
                          onOpenArtist?.(req);
                        }}
                      />
                    </dd>
                  </div>
                  <div>
                    <dt>Album</dt>
                    <dd>{track.album || '—'}</dd>
                  </div>
                  <div>
                    <dt>Duration</dt>
                    <dd className="mono-num">{track.duration > 0 ? formatTime(track.duration) : '—'}</dd>
                  </div>
                  <div>
                    <dt>Format</dt>
                    <dd className="mono-num">
                      {track.format} {track.lossless ? '· Lossless' : ''}
                    </dd>
                  </div>
                  <div>
                    <dt>Resolution</dt>
                    <dd className="mono-num">{qualityLabel}</dd>
                  </div>
                  {track.bitrate && (
                    <div>
                      <dt>Bitrate</dt>
                      <dd className="mono-num">{track.bitrate} kbps</dd>
                    </div>
                  )}
                  <div>
                    <dt>Channels</dt>
                    <dd className="mono-num">
                      {track.channels === 2 ? 'Stereo (2.0)' : `${track.channels} ch`}
                    </dd>
                  </div>
                  {track.genre && track.genre.length > 0 && (
                    <div>
                      <dt>Genre</dt>
                      <dd>{track.genre.join(', ')}</dd>
                    </div>
                  )}
                  {track.year && (
                    <div>
                      <dt>Year</dt>
                      <dd className="mono-num">{track.year}</dd>
                    </div>
                  )}
                  <div>
                    <dt>Source</dt>
                    <dd>{sourceLabel}</dd>
                  </div>
                  {typeof track.replayGainDb === 'number' && (
                    <div>
                      <dt>ReplayGain</dt>
                      <dd className="mono-num">
                        {track.replayGainDb >= 0 ? `+${track.replayGainDb.toFixed(1)}` : track.replayGainDb.toFixed(1)} dB
                      </dd>
                    </div>
                  )}
                </dl>

                <button
                  type="button"
                  className="np-signal-btn"
                  onClick={onOpenSignalModal}
                >
                  <ShieldCheck size={14} />
                  <span>Inspect lossless signal path</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
