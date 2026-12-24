import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  ListEnd,
  ListStart,
  Loader2,
  Music2,
  Play,
  Radio,
  Shuffle,
  X,
} from 'lucide-react';
import { getSimilarArtists } from '../api/recommend';
import { buildLocalCoverUrl, getTidalAlbumTracks, getTidalArtist } from '../api/tidal';
import type {
  ArtistAlbumSummary,
  ArtistOpenRequest,
  ArtistPageData,
  SimilarArtistSummary,
  TidalDownloadJob,
  TidalSearchTrack,
  Track,
} from '../types/audio';
import { formatTime } from '../utils/format';
import { ArtistLinks } from './ArtistLinks';

interface ArtistPageProps {
  request: ArtistOpenRequest;
  canGoBack: boolean;
  libraryTracks: Track[];
  currentTrack: Track | null;
  isPlaying: boolean;
  tidalJobs: Record<string, TidalDownloadJob>;
  autoDownload: boolean;
  onBack: () => void;
  onOpenArtist: (req: ArtistOpenRequest) => void;
  onPlayTidalTrack: (track: TidalSearchTrack, mode: 'play' | 'queue' | 'play-next') => void;
  onPlayTidalList: (
    tracks: TidalSearchTrack[],
    opts?: { shuffle?: boolean; radio?: boolean; label?: string; isAlbum?: boolean }
  ) => void;
  onManualDownload: (track: TidalSearchTrack) => void;
  onPlayLibraryTrack: (trackId: string, contextTracks: Track[]) => void;
  onPlayLibraryAll: (tracks: Track[]) => void;
  onTogglePlay: () => void;
}

function normArtistKey(s: string): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function artistInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase() || 'A';
}

const ArtImg: React.FC<{ src: string | null; fallback: React.ReactNode }> = ({
  src,
  fallback,
}) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (!src || failed) return <>{fallback}</>;
  return <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
};

export const ArtistPage: React.FC<ArtistPageProps> = ({
  request,
  canGoBack,
  libraryTracks,
  currentTrack,
  isPlaying,
  tidalJobs,
  autoDownload,
  onBack,
  onOpenArtist,
  onPlayTidalTrack,
  onPlayTidalList,
  onManualDownload,
  onPlayLibraryTrack,
  onPlayLibraryAll,
  onTogglePlay,
}) => {
  const [data, setData] = useState<ArtistPageData | null>(null);
  const [ytmSimilar, setYtmSimilar] = useState<SimilarArtistSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bioExpanded, setBioExpanded] = useState(false);
  const [showAllSongs, setShowAllSongs] = useState(false);
  const [albumFilter, setAlbumFilter] = useState<'all' | 'ALBUM' | 'SINGLES'>('all');

  const [openAlbum, setOpenAlbum] = useState<ArtistAlbumSummary | null>(null);
  const [albumTracks, setAlbumTracks] = useState<TidalSearchTrack[]>([]);
  const [albumLoading, setAlbumLoading] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setData(null);
    setError(null);
    setBioExpanded(false);
    setShowAllSongs(false);
    setOpenAlbum(null);
    setAlbumTracks([]);
    setYtmSimilar([]);

    void (async () => {
      try {
        const res = await getTidalArtist(request, controller.signal);
        if (controller.signal.aborted) return;
        setData(res);
        setLoading(false);

        if ((res.similarArtists?.length || 0) < 4) {
          const fallback = await getSimilarArtists(
            res.name || request.name,
            request.trackTitle || res.topTracks[0]?.title || null,
            controller.signal
          );
          if (!controller.signal.aborted && fallback.length > 0) {
            setYtmSimilar(
              fallback.map((s) => ({
                id: null,
                name: s.name,
                pictureUrl: null,
                source: 'ytm',
              }))
            );
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load artist.');
        setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [request.name, request.artistId, request.tidalId, request.trackTitle]);

  const handleOpenAlbum = async (album: ArtistAlbumSummary) => {
    if (openAlbum?.id === album.id) {
      setOpenAlbum(null);
      setAlbumTracks([]);
      return;
    }
    setOpenAlbum(album);
    setAlbumTracks([]);
    setAlbumLoading(true);
    try {
      const tracks = await getTidalAlbumTracks(album.id);
      setAlbumTracks(tracks);
    } catch {
      setAlbumTracks([]);
    } finally {
      setAlbumLoading(false);
    }
  };

  // Merge IndexedDB library tracks by this artist with backend local disk tracks
  const ownedTracks = useMemo(() => {
    const targetNorm = normArtistKey(data?.name || request.name);
    const matchesLib = libraryTracks.filter((t) => {
      const aNorm = normArtistKey(t.artist);
      if (!aNorm || !targetNorm) return false;
      return (
        aNorm === targetNorm ||
        aNorm.split(/\s*(?:,|&|feat|ft|x)\s*/i).some((p) => normArtistKey(p) === targetNorm) ||
        (targetNorm.length >= 3 && aNorm.includes(targetNorm))
      );
    });

    const seenPaths = new Set<string>();
    const seenTitles = new Set<string>();
    const combined: Array<{ key: string; libTrack: Track | null; tidalTrack: TidalSearchTrack }> = [];

    for (const lt of matchesLib) {
      const pKey = (lt.serverFilePath || '').toLowerCase();
      const tKey = normArtistKey(lt.title);
      if (pKey) seenPaths.add(pKey);
      if (tKey) seenTitles.add(tKey);
      const isHiRes =
        lt.lossless && ((lt.bitsPerSample && lt.bitsPerSample > 16) || lt.sampleRate > 48000);
      combined.push({
        key: `lib:${lt.id}`,
        libTrack: lt,
        tidalTrack: {
          id: lt.tidalId || `lib:${lt.id}`,
          title: lt.title,
          version: null,
          fullTitle: lt.title,
          artist: lt.artist,
          album: lt.album,
          duration: lt.duration,
          explicit: false,
          audioQuality: isHiRes ? 'HI_RES_LOSSLESS' : lt.lossless ? 'LOSSLESS' : 'HIGH',
          coverUrl: lt.artworkUrl || (lt.serverFilePath ? buildLocalCoverUrl(lt.serverFilePath) : null),
          coverUrlLarge: lt.artworkUrl || (lt.serverFilePath ? buildLocalCoverUrl(lt.serverFilePath) : null),
          tidalUrl: lt.tidalId ? `https://tidal.com/browse/track/${lt.tidalId}` : '',
          localPath: lt.serverFilePath || null,
          downloadStatus: 'ready',
        },
      });
    }

    for (const dt of data?.localTracks || []) {
      const pKey = (dt.localPath || '').toLowerCase();
      const tKey = normArtistKey(dt.title);
      if ((pKey && seenPaths.has(pKey)) || (tKey && seenTitles.has(tKey))) continue;
      if (pKey) seenPaths.add(pKey);
      if (tKey) seenTitles.add(tKey);
      combined.push({ key: `disk:${dt.id}`, libTrack: null, tidalTrack: dt });
    }

    return combined;
  }, [data?.name, data?.localTracks, libraryTracks, request.name]);

  const mergedSimilar = useMemo(() => {
    const out: SimilarArtistSummary[] = [];
    const seen = new Set<string>();
    const selfNorm = normArtistKey(data?.name || request.name);
    for (const s of [...(data?.similarArtists || []), ...ytmSimilar]) {
      const k = normArtistKey(s.name);
      if (!k || k === selfNorm || seen.has(k)) continue;
      seen.add(k);
      out.push(s);
      if (out.length >= 12) break;
    }
    return out;
  }, [data?.similarArtists, data?.name, ytmSimilar, request.name]);

  const filteredAlbums = useMemo(() => {
    const list = data?.albums || [];
    if (albumFilter === 'ALBUM') return list.filter((a) => a.type === 'ALBUM');
    if (albumFilter === 'SINGLES') return list.filter((a) => a.type !== 'ALBUM');
    return list;
  }, [data?.albums, albumFilter]);

  const topTracks = data?.topTracks || [];
  const visibleTopTracks = showAllSongs ? topTracks : topTracks.slice(0, 5);
  const ownedOnlyExtras = useMemo(() => {
    const topKeys = new Set(topTracks.map((t) => normArtistKey(t.title)));
    return ownedTracks.filter((item) => !topKeys.has(normArtistKey(item.tidalTrack.title)));
  }, [ownedTracks, topTracks]);

  const displayName = data?.name || request.name;
  const heroArt = data?.pictureUrl || ownedTracks[0]?.tidalTrack.coverUrlLarge || null;
  const isTrackCurrent = (t: TidalSearchTrack) =>
    Boolean(
      currentTrack &&
        ((t.id.startsWith('lib:') && currentTrack.id === t.id.slice(4)) ||
          (currentTrack.tidalId && currentTrack.tidalId === t.id) ||
          (t.localPath && currentTrack.serverFilePath && t.localPath === currentTrack.serverFilePath))
    );

  const renderQualityBadge = (q: string) => {
    if (q === 'HI_RES_LOSSLESS') return <span className="tidal-badge hires mono-num">HI-RES</span>;
    if (q === 'LOSSLESS') return <span className="tidal-badge lossless mono-num">FLAC</span>;
    return <span className="tidal-badge std mono-num">{q || 'HIGH'}</span>;
  };

  const handleHeroPlay = (shuffle = false, radio = false) => {
    if (topTracks.length > 0) {
      onPlayTidalList(topTracks, { shuffle, radio, label: displayName });
      return;
    }
    const libList = ownedTracks.map((o) => o.libTrack).filter((t): t is Track => Boolean(t));
    if (libList.length > 0) {
      if (radio) {
        onPlayLibraryTrack(libList[0].id, libList);
      } else {
        const list = shuffle ? [...libList].sort(() => Math.random() - 0.5) : libList;
        onPlayLibraryAll(list);
      }
      return;
    }
    if (ownedTracks.length > 0) {
      onPlayTidalList(
        ownedTracks.map((o) => o.tidalTrack),
        { shuffle, radio, label: displayName }
      );
    }
  };

  return (
    <section
      className="artist-page artist-page-ytm"
      aria-label={`${displayName} artist page`}
    >
      <div className="artist-topbar">
        <button
          type="button"
          className="artist-back-btn"
          onClick={onBack}
          title={canGoBack ? 'Back to previous artist' : 'Back'}
        >
          <ArrowLeft size={15} />
          <span>{canGoBack ? 'Back' : 'Back'}</span>
        </button>

        <div className="artist-topbar-meta">
          {data?.online === false && <span className="tidal-badge">Offline · Local library</span>}
          {ownedTracks.length > 0 && (
            <span className="tidal-badge on-disk mono-num">
              {ownedTracks.length} on disk
            </span>
          )}
        </div>
      </div>

      <div className="artist-scroll">
        <header className="artist-hero">
          {heroArt && (
            <div
              className="artist-hero-backdrop"
              style={{ backgroundImage: `url(${heroArt})` }}
              aria-hidden="true"
            />
          )}
          <div className="artist-avatar">
            <ArtImg
              src={heroArt}
              fallback={<span className="artist-avatar-initials">{artistInitials(displayName)}</span>}
            />
          </div>

          <div className="artist-hero-info">
            <h1 className="artist-hero-name">{displayName}</h1>
            <div className="artist-hero-sub mono-num">
              {topTracks.length > 0 && <span>{topTracks.length} top songs</span>}
              {data?.albums.length ? <span>{data.albums.length} releases</span> : null}
              {ownedTracks.length > 0 && <span>{ownedTracks.length} in your library</span>}
            </div>

            {data?.bio && (
              <div className="artist-bio-wrap">
                <p className={`artist-bio ${bioExpanded ? 'expanded' : ''}`}>{data.bio}</p>
                {data.bio.length > 180 && (
                  <button
                    type="button"
                    className="artist-bio-toggle"
                    onClick={() => setBioExpanded((e) => !e)}
                  >
                    {bioExpanded ? 'Show less' : 'Show more'}
                  </button>
                )}
              </div>
            )}

            <div className="artist-hero-actions">
              <button
                type="button"
                className="artist-cta primary"
                disabled={topTracks.length === 0 && ownedTracks.length === 0}
                onClick={() => handleHeroPlay(false, false)}
              >
                <Play size={15} fill="currentColor" />
                <span>Play</span>
              </button>
              <button
                type="button"
                className="artist-cta secondary"
                disabled={topTracks.length === 0 && ownedTracks.length === 0}
                onClick={() => handleHeroPlay(true, false)}
              >
                <Shuffle size={14} />
                <span>Shuffle</span>
              </button>
              <button
                type="button"
                className="artist-cta secondary"
                disabled={topTracks.length === 0 && ownedTracks.length === 0}
                onClick={() => handleHeroPlay(false, true)}
                title="Play first track and start smart Autoplay radio"
              >
                <Radio size={14} />
                <span>Radio</span>
              </button>
            </div>
          </div>
        </header>

        {loading ? (
          <div className="artist-loading-state">
            <Loader2 size={18} className="spin" />
            <span>Loading {request.name}…</span>
          </div>
        ) : error && ownedTracks.length === 0 ? (
          <div className="artist-empty-state">
            <p>{error}</p>
          </div>
        ) : (
          <>
            {/* Top Songs */}
            {topTracks.length > 0 && (
              <section className="artist-section" aria-label="Top songs">
                <div className="artist-section-head">
                  <h2 className="artist-section-title">Top songs</h2>
                  {topTracks.length > 5 && (
                    <button
                      type="button"
                      className="artist-text-btn"
                      onClick={() => setShowAllSongs((s) => !s)}
                    >
                      {showAllSongs ? 'Show less' : `Show all (${topTracks.length})`}
                    </button>
                  )}
                </div>

                <div className="artist-song-list">
                  {visibleTopTracks.map((track) => {
                    const job = tidalJobs[track.id];
                    const liveStatus = track.localPath
                      ? 'ready'
                      : job?.status || track.downloadStatus || null;
                    const isCurrent = isTrackCurrent(track);
                    return (
                      <div
                        key={track.id}
                        className={`artist-song-row ${isCurrent ? 'playing' : ''}`}
                        onDoubleClick={() => onPlayTidalTrack(track, 'play')}
                      >
                        <button
                          type="button"
                          className="artist-song-art"
                          aria-label={`Play ${track.fullTitle}`}
                          onClick={() => (isCurrent ? onTogglePlay() : onPlayTidalTrack(track, 'play'))}
                        >
                          <ArtImg src={track.coverUrl} fallback={<Music2 size={16} />} />
                          <span className="artist-song-overlay">
                            {isCurrent && isPlaying ? (
                              <span className="ytm-eq-bars" aria-hidden="true">
                                <span />
                                <span />
                                <span />
                              </span>
                            ) : (
                              <Play size={15} fill="currentColor" />
                            )}
                          </span>
                        </button>

                        <div className="artist-song-meta">
                          <div className="artist-song-title-line">
                            <span className="artist-song-title">{track.fullTitle}</span>
                            {track.explicit && <span className="tidal-explicit">E</span>}
                          </div>
                          <div className="artist-song-sub">
                            <ArtistLinks
                              artist={track.artist}
                              trackTitle={track.title}
                              tidalId={track.id}
                              onOpenArtist={onOpenArtist}
                            />
                            {track.album ? ` — ${track.album}` : ''}
                          </div>
                        </div>

                        <div className="artist-song-badges">
                          {renderQualityBadge(track.audioQuality)}
                          {liveStatus === 'ready' && <span className="tidal-badge on-disk">On disk</span>}
                        </div>

                        <div className="artist-song-actions">
                          {liveStatus === 'ready' ? (
                            <button
                              type="button"
                              className="row-icon-btn downloaded"
                              disabled
                              title="Saved on disk"
                            >
                              <CheckCircle2 size={14} />
                            </button>
                          ) : liveStatus === 'downloading' || liveStatus === 'streaming' ? (
                            <button type="button" className="row-icon-btn" disabled>
                              <Loader2 size={14} className="spin" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="row-icon-btn"
                              onClick={() => onManualDownload(track)}
                              title="Download FLAC to PC"
                              aria-label={`Download ${track.fullTitle}`}
                            >
                              <Download size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="row-icon-btn"
                            onClick={() => onPlayTidalTrack(track, 'play-next')}
                            title={autoDownload ? 'Download & play next' : 'Play next'}
                            aria-label={`Play ${track.fullTitle} next`}
                          >
                            <ListStart size={14} />
                          </button>
                          <button
                            type="button"
                            className="row-icon-btn"
                            onClick={() => onPlayTidalTrack(track, 'queue')}
                            title={autoDownload ? 'Download & add to queue' : 'Add to queue'}
                            aria-label={`Add ${track.fullTitle} to queue`}
                          >
                            <ListEnd size={14} />
                          </button>
                        </div>

                        <span className="artist-song-dur mono-num">
                          {track.duration > 0 ? formatTime(track.duration) : '—'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* In your library / On disk */}
            {ownedOnlyExtras.length > 0 && (
              <section className="artist-section" aria-label="In your library">
                <div className="artist-section-head">
                  <h2 className="artist-section-title">
                    {topTracks.length > 0 ? 'More in your library' : 'In your library'}
                  </h2>
                  <span className="artist-section-count mono-num">
                    {ownedOnlyExtras.length} {ownedOnlyExtras.length === 1 ? 'track' : 'tracks'}
                  </span>
                </div>

                <div className="artist-song-list">
                  {ownedOnlyExtras.slice(0, 12).map(({ key, libTrack, tidalTrack }) => {
                    const isCurrent = isTrackCurrent(tidalTrack);
                    const libContext = ownedTracks
                      .map((o) => o.libTrack)
                      .filter((t): t is Track => Boolean(t));
                    return (
                      <div
                        key={key}
                        className={`artist-song-row ${isCurrent ? 'playing' : ''}`}
                        onDoubleClick={() =>
                          libTrack
                            ? onPlayLibraryTrack(libTrack.id, libContext)
                            : onPlayTidalTrack(tidalTrack, 'play')
                        }
                      >
                        <button
                          type="button"
                          className="artist-song-art"
                          aria-label={`Play ${tidalTrack.fullTitle}`}
                          onClick={() =>
                            isCurrent
                              ? onTogglePlay()
                              : libTrack
                                ? onPlayLibraryTrack(libTrack.id, libContext)
                                : onPlayTidalTrack(tidalTrack, 'play')
                          }
                        >
                          <ArtImg src={tidalTrack.coverUrl} fallback={<Music2 size={16} />} />
                          <span className="artist-song-overlay">
                            <Play size={15} fill="currentColor" />
                          </span>
                        </button>
                        <div className="artist-song-meta">
                          <div className="artist-song-title-line">
                            <span className="artist-song-title">{tidalTrack.fullTitle}</span>
                          </div>
                          <div className="artist-song-sub">
                            {tidalTrack.album || tidalTrack.artist}
                          </div>
                        </div>
                        <div className="artist-song-badges">
                          {renderQualityBadge(tidalTrack.audioQuality)}
                          <span className="tidal-badge on-disk">On disk</span>
                        </div>
                        <div className="artist-song-actions">
                          <button
                            type="button"
                            className="row-icon-btn"
                            onClick={() => onPlayTidalTrack(tidalTrack, 'play-next')}
                            title="Play next"
                          >
                            <ListStart size={14} />
                          </button>
                          <button
                            type="button"
                            className="row-icon-btn"
                            onClick={() => onPlayTidalTrack(tidalTrack, 'queue')}
                            title="Add to queue"
                          >
                            <ListEnd size={14} />
                          </button>
                        </div>
                        <span className="artist-song-dur mono-num">
                          {tidalTrack.duration > 0 ? formatTime(tidalTrack.duration) : '—'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Discography */}
            {data && data.albums.length > 0 && (
              <section className="artist-section" aria-label="Discography">
                <div className="artist-section-head">
                  <h2 className="artist-section-title">Discography</h2>
                  <div className="curve-switcher" role="tablist" aria-label="Release filter">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'ALBUM', label: 'Albums' },
                        { id: 'SINGLES', label: 'Singles & EPs' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="tab"
                        aria-selected={albumFilter === opt.id}
                        className={`curve-pill ${albumFilter === opt.id ? 'active' : ''}`}
                        onClick={() => setAlbumFilter(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="artist-albums-shelf">
                  {filteredAlbums.map((album) => {
                    const isOpen = openAlbum?.id === album.id;
                    return (
                      <div
                        key={album.id}
                        className={`artist-album-card ${isOpen ? 'open' : ''}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => void handleOpenAlbum(album)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void handleOpenAlbum(album);
                          }
                        }}
                      >
                        <div className="artist-album-art">
                          <ArtImg src={album.coverUrl} fallback={<Music2 size={28} />} />
                          <button
                            type="button"
                            className="artist-album-play-fab"
                            aria-label={`Play ${album.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void getTidalAlbumTracks(album.id).then((tracks) => {
                                if (tracks.length > 0) {
                                  onPlayTidalList(tracks, { label: album.title, isAlbum: true });
                                }
                              });
                            }}
                          >
                            <Play size={15} fill="currentColor" />
                          </button>
                        </div>
                        <div className="artist-album-title">{album.title}</div>
                        <div className="artist-album-sub mono-num">
                          {album.year || ''}
                          {album.year ? ' · ' : ''}
                          {album.type === 'EP' ? 'EP' : album.type === 'SINGLE' ? 'Single' : 'Album'}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {openAlbum && (
                  <div className="artist-album-drawer" role="region" aria-label={openAlbum.title}>
                    <div className="artist-album-drawer-head">
                      <div className="artist-album-drawer-art">
                        <ArtImg src={openAlbum.coverUrl} fallback={<Music2 size={22} />} />
                      </div>
                      <div className="artist-album-drawer-info">
                        <h3>{openAlbum.title}</h3>
                        <span className="mono-num">
                          {openAlbum.year ? `${openAlbum.year} · ` : ''}
                          {albumTracks.length || openAlbum.numberOfTracks} tracks
                        </span>
                      </div>
                      <div className="artist-album-drawer-actions">
                        <button
                          type="button"
                          className="artist-cta primary"
                          disabled={albumTracks.length === 0}
                          onClick={() =>
                            onPlayTidalList(albumTracks, { label: openAlbum.title, isAlbum: true })
                          }
                        >
                          <Play size={13} fill="currentColor" />
                          <span>Play album</span>
                        </button>
                        <button
                          type="button"
                          className="artist-cta secondary"
                          disabled={albumTracks.length === 0}
                          onClick={() => albumTracks.forEach((t) => onPlayTidalTrack(t, 'queue'))}
                        >
                          <ListEnd size={13} />
                          <span>Queue</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          onClick={() => {
                            setOpenAlbum(null);
                            setAlbumTracks([]);
                          }}
                          aria-label="Close album tracklist"
                        >
                          <X size={15} />
                        </button>
                      </div>
                    </div>

                    {albumLoading ? (
                      <div className="artist-loading-state">
                        <Loader2 size={15} className="spin" />
                        <span>Loading album tracks…</span>
                      </div>
                    ) : (
                      <div className="artist-song-list compact">
                        {albumTracks.map((t, idx) => (
                          <div
                            key={t.id}
                            className={`artist-song-row compact ${isTrackCurrent(t) ? 'playing' : ''}`}
                            onDoubleClick={() => onPlayTidalTrack(t, 'play')}
                          >
                            <button
                              type="button"
                              className="artist-track-num mono-num"
                              onClick={() => onPlayTidalTrack(t, 'play')}
                            >
                              {idx + 1}
                            </button>
                            <div className="artist-song-meta">
                              <span className="artist-song-title">{t.fullTitle}</span>
                            </div>
                            <div className="artist-song-badges">
                              {renderQualityBadge(t.audioQuality)}
                              {t.localPath && <span className="tidal-badge on-disk">On disk</span>}
                            </div>
                            <div className="artist-song-actions">
                              <button
                                type="button"
                                className="row-icon-btn"
                                onClick={() => onPlayTidalTrack(t, 'play-next')}
                                title="Play next"
                              >
                                <ListStart size={13} />
                              </button>
                              <button
                                type="button"
                                className="row-icon-btn"
                                onClick={() => onPlayTidalTrack(t, 'queue')}
                                title="Add to queue"
                              >
                                <ListEnd size={13} />
                              </button>
                            </div>
                            <span className="artist-song-dur mono-num">
                              {t.duration > 0 ? formatTime(t.duration) : '—'}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Fans also like / Similar Artists */}
            {mergedSimilar.length > 0 && (
              <section className="artist-section" aria-label="Fans also like">
                <div className="artist-section-head">
                  <h2 className="artist-section-title">Fans also like</h2>
                </div>
                <div className="artist-similar-row">
                  {mergedSimilar.map((sim) => (
                    <button
                      key={`${sim.source}-${sim.id || sim.name}`}
                      type="button"
                      className="artist-similar-card"
                      onClick={() =>
                        onOpenArtist({
                          name: sim.name,
                          artistId: sim.id,
                        })
                      }
                    >
                      <div className="artist-similar-avatar">
                        <ArtImg
                          src={sim.pictureUrl}
                          fallback={<span>{artistInitials(sim.name)}</span>}
                        />
                      </div>
                      <span className="artist-similar-name">{sim.name}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {topTracks.length === 0 && ownedTracks.length === 0 && !data?.albums.length && (
              <div className="artist-empty-state">
                <p>No songs or releases found for {displayName}.</p>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
};
