import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Mic2, RefreshCw, X } from 'lucide-react';
import { fetchTrackLyrics, parseLrcText } from '../api/lyrics';
import type { ArtistOpenRequest, LyricsResponse, LyricsSource, Track } from '../types/audio';
import { ArtistLinks } from './ArtistLinks';

interface LyricsPanelProps {
  track: Track | null;
  currentTime: number;
  variant?: 'drawer' | 'immersive';
  onSeek: (timeSeconds: number) => void;
  onClose: () => void;
  onOpenArtist?: (req: ArtistOpenRequest) => void;
}

const SOURCE_LABELS: Record<LyricsSource, string> = {
  'local-lrc': 'Local .lrc',
  embedded: 'Embedded tag',
  lrclib: 'LRCLIB',
  'plain-fallback': 'Web text',
  none: '',
};

export const LyricsPanel: React.FC<LyricsPanelProps> = ({
  track,
  currentTime,
  variant = 'drawer',
  onSeek,
  onClose,
  onOpenArtist,
}) => {
  const [lyrics, setLyrics] = useState<LyricsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [userScrolling, setUserScrolling] = useState(false);

  const activeLineRef = useRef<HTMLButtonElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollResumeTimerRef = useRef<number | null>(null);

  const trackKey = track
    ? `${track.id}::${track.title}::${track.artist}::${track.serverFilePath || ''}::${track.tidalId || ''}`
    : '';

  const loadLyrics = async (refresh = false, signal?: AbortSignal) => {
    if (!track) {
      setLyrics(null);
      setError(null);
      setLoading(false);
      return;
    }

    // Fast offline path for browser-dropped files with embedded lyrics and no server path
    if (!refresh && !track.serverFilePath && track.embeddedLyrics?.trim()) {
      const syncedLines = parseLrcText(track.embeddedLyrics);
      setLyrics({
        status: syncedLines.length > 0 ? 'synced' : 'plain',
        source: 'embedded',
        syncedLines,
        plainLyrics: syncedLines.length > 0 ? syncedLines.map((l) => l.text).join('\n') : track.embeddedLyrics.trim(),
        cached: true,
        trackTitle: track.title,
        artistName: track.artist,
      });
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    setUserScrolling(false);
    try {
      const res = await fetchTrackLyrics(
        {
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration: track.duration,
          localPath: track.serverFilePath ?? null,
          tidalId: track.tidalId ?? null,
          refresh,
        },
        signal
      );
      if (signal?.aborted) return;
      setLyrics(res);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : 'Could not load lyrics.');
      setLyrics(null);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void loadLyrics(false, controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey]);

  const activeIndex = useMemo(() => {
    if (!lyrics || lyrics.status !== 'synced' || lyrics.syncedLines.length === 0) return -1;
    const ms = currentTime * 1000 + 150;
    let idx = -1;
    for (let i = 0; i < lyrics.syncedLines.length; i++) {
      if (lyrics.syncedLines[i].timeMs <= ms) idx = i;
      else break;
    }
    return idx;
  }, [lyrics, currentTime]);

  // Smooth auto-scroll to active line unless user scrolled manually
  useEffect(() => {
    if (userScrolling || activeIndex < 0) return;
    activeLineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [activeIndex, userScrolling]);

  useEffect(() => {
    return () => {
      if (scrollResumeTimerRef.current !== null) {
        clearTimeout(scrollResumeTimerRef.current);
      }
    };
  }, []);

  const handleManualScrollIntent = () => {
    if (!lyrics || lyrics.status !== 'synced') return;
    setUserScrolling(true);
    if (scrollResumeTimerRef.current !== null) {
      clearTimeout(scrollResumeTimerRef.current);
    }
    scrollResumeTimerRef.current = window.setTimeout(() => {
      setUserScrolling(false);
    }, 3500);
  };

  const sourceLabel = lyrics ? SOURCE_LABELS[lyrics.source] : '';

  return (
    <div
      className={`ytm-lyrics-panel ${variant === 'immersive' ? 'immersive' : ''}`}
      role="region"
      aria-label="Track lyrics"
    >
      {variant === 'drawer' ? (
        <div className="ytm-lyrics-head">
          <div className="ytm-lyrics-head-meta">
            <div className="ytm-lyrics-title-row">
              <Mic2 size={14} className="ytm-lyrics-icon" />
              <h2 className="ytm-lyrics-heading">Lyrics</h2>
              {sourceLabel && (
                <span className="ytm-lyrics-source-badge">
                  {lyrics?.status === 'synced' ? 'Synced · ' : ''}
                  {sourceLabel}
                  {lyrics?.cached ? ' · Cached' : ''}
                </span>
              )}
            </div>
            {track && (
              <div className="ytm-lyrics-track-sub">
                <span className="ytm-lyrics-track-name">{track.title}</span>
                <span className="ytm-lyrics-sep">·</span>
                <ArtistLinks
                  artist={track.artist}
                  trackTitle={track.title}
                  tidalId={track.tidalId}
                  onOpenArtist={onOpenArtist}
                />
              </div>
            )}
          </div>

          <div className="ytm-lyrics-head-actions">
            {track && (
              <button
                type="button"
                className="icon-btn-xs"
                onClick={() => void loadLyrics(true)}
                disabled={loading}
                aria-label="Refresh lyrics"
                title="Refresh lyrics"
              >
                <RefreshCw size={13} className={loading ? 'spin' : ''} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn-xs"
              onClick={onClose}
              aria-label="Close lyrics"
              title="Close lyrics"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      ) : (
        <div className="ytm-lyrics-imm-meta">
          {sourceLabel && (
            <span className="ytm-lyrics-source-badge imm">
              {lyrics?.status === 'synced' ? 'Synced · ' : ''}
              {sourceLabel}
              {lyrics?.cached ? ' · Cached' : ''}
            </span>
          )}
          {track && (
            <button
              type="button"
              className="ytm-lyrics-imm-refresh"
              onClick={() => void loadLyrics(true)}
              disabled={loading}
              aria-label="Refresh lyrics"
              title="Refresh lyrics"
            >
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="ytm-lyrics-body"
        onWheel={handleManualScrollIntent}
        onTouchMove={handleManualScrollIntent}
      >
        {!track ? (
          <div className="ytm-lyrics-empty">
            <Mic2 size={24} strokeWidth={1.5} />
            <p className="ytm-lyrics-empty-title">No track playing</p>
            <p className="ytm-lyrics-empty-sub">Play any song to view synced lyrics.</p>
          </div>
        ) : loading ? (
          <div className="ytm-lyrics-empty">
            <Loader2 size={20} className="spin" />
            <p className="ytm-lyrics-empty-sub">Looking up lyrics…</p>
          </div>
        ) : error ? (
          <div className="ytm-lyrics-empty">
            <p className="ytm-lyrics-empty-title">Could not load lyrics</p>
            <p className="ytm-lyrics-empty-sub">{error}</p>
            <button
              type="button"
              className="toolbar-btn"
              onClick={() => void loadLyrics(true)}
            >
              Retry
            </button>
          </div>
        ) : lyrics?.status === 'synced' && lyrics.syncedLines.length > 0 ? (
          <div className="ytm-lyrics-synced-list">
            {lyrics.syncedLines.map((line, idx) => {
              const isActive = idx === activeIndex;
              const isPast = activeIndex >= 0 && idx < activeIndex;
              return (
                <button
                  key={`${line.timeMs}-${idx}`}
                  ref={isActive ? activeLineRef : null}
                  type="button"
                  className={`ytm-lyric-line ${isActive ? 'active' : isPast ? 'past' : ''}`}
                  onClick={() => {
                    setUserScrolling(false);
                    onSeek(line.timeMs / 1000);
                  }}
                >
                  {line.text || '♪'}
                </button>
              );
            })}
          </div>
        ) : lyrics?.status === 'plain' && lyrics.plainLyrics ? (
          <div className="ytm-lyrics-plain">
            {lyrics.plainLyrics.split('\n').map((line, idx) => (
              <p key={idx} className={line.trim() ? 'ytm-lyric-plain-line' : 'ytm-lyric-plain-gap'}>
                {line || '\u00A0'}
              </p>
            ))}
          </div>
        ) : lyrics?.status === 'instrumental' ? (
          <div className="ytm-lyrics-empty">
            <Mic2 size={24} strokeWidth={1.5} />
            <p className="ytm-lyrics-empty-title">Instrumental track</p>
            <p className="ytm-lyrics-empty-sub">No vocals were detected for this track.</p>
          </div>
        ) : (
          <div className="ytm-lyrics-empty">
            <Mic2 size={24} strokeWidth={1.5} />
            <p className="ytm-lyrics-empty-title">No lyrics found</p>
            <p className="ytm-lyrics-empty-sub">
              This track may be instrumental or obscure. Add a matching <code>.lrc</code> file next to the audio file to display synced lyrics offline.
            </p>
          </div>
        )}
      </div>

      {userScrolling && lyrics?.status === 'synced' && (
        <button
          type="button"
          className="ytm-lyrics-follow-btn"
          onClick={() => {
            setUserScrolling(false);
            activeLineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }}
        >
          Follow playback
        </button>
      )}
    </div>
  );
};
