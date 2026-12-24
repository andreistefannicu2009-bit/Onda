import React, { useState } from 'react';
import {
  GripVertical,
  ListPlus,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { ArtistOpenRequest, DiscoveryMode, QueueItem, Track } from '../types/audio';
import { formatSampleRate, formatTime } from '../utils/format';
import { ArtistLinks } from './ArtistLinks';

interface QueuePanelProps {
  queue: QueueItem[];
  currentQueueUid: string | null;
  tracksById: Map<string, Track>;
  isPlaying: boolean;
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
  onSaveAsPlaylist: (name: string) => void;
  onToggleAutoplay: () => void;
  onCycleDiscoveryMode: () => void;
  onRefreshAutoplay: () => void;
  onPromoteAutoplayItem: (uid: string) => void;
  onOpenTasteModal: () => void;
  onOpenArtist?: (req: ArtistOpenRequest) => void;
}

const MODE_LABELS: Record<DiscoveryMode, string> = {
  familiar: 'Familiar',
  balanced: 'Balanced',
  discover: 'Discover',
};

export const QueuePanel: React.FC<QueuePanelProps> = ({
  queue,
  currentQueueUid,
  tracksById,
  isPlaying,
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
  onSaveAsPlaylist,
  onToggleAutoplay,
  onCycleDiscoveryMode,
  onRefreshAutoplay,
  onPromoteAutoplayItem,
  onOpenTasteModal,
  onOpenArtist,
}) => {
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [savingPlaylist, setSavingPlaylist] = useState(false);
  const [playlistName, setPlaylistName] = useState('');

  const isAcceptedDrag = (dt: DataTransfer) => {
    const types = Array.from(dt.types);
    return (
      types.includes('Files') ||
      types.includes('application/x-onda-track') ||
      types.includes('application/x-onda-tracks') ||
      types.includes('application/x-onda-queue-item')
    );
  };

  const activeIdx = queue.findIndex((q) => q.uid === currentQueueUid);
  const firstAutoplayIdx = queue.findIndex((q) => Boolean(q.isAutoplay));
  const hasAutoplayItems = firstAutoplayIdx >= 0;

  const handleSlotDragOver = (e: React.DragEvent, index: number) => {
    if (!isAcceptedDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const isReorder = Array.from(e.dataTransfer.types).includes('application/x-onda-queue-item');
    if (!isReorder && index === activeIdx) {
      setDropIndex(index + 1);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    setDropIndex(after ? index + 1 : index);
  };

  const handlePanelDragOver = (e: React.DragEvent) => {
    if (!isAcceptedDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropIndex(queue.length);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const targetIdx = dropIndex ?? queue.length;
    setDropIndex(null);

    const queueRaw = e.dataTransfer.getData('application/x-onda-queue-item');
    if (queueRaw) {
      try {
        const parsed = JSON.parse(queueRaw) as { uid?: string };
        if (parsed.uid) {
          onReorderQueue(parsed.uid, targetIdx);
          return;
        }
      } catch {
        // ignore invalid payload
      }
    }

    const multiRaw = e.dataTransfer.getData('application/x-onda-tracks');
    if (multiRaw) {
      try {
        const parsed = JSON.parse(multiRaw) as string[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          onDropTracksAtIndex(parsed, targetIdx);
          return;
        }
      } catch {
        // ignore invalid payload
      }
    }

    const trackId = e.dataTransfer.getData('application/x-onda-track');
    if (trackId) {
      onDropTracksAtIndex([trackId], targetIdx);
      return;
    }

    if (e.dataTransfer.files?.length || e.dataTransfer.items?.length) {
      onDropFilesAtIndex(e.dataTransfer, targetIdx);
    }
  };

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = playlistName.trim();
    if (trimmed) {
      onSaveAsPlaylist(trimmed);
    }
    setPlaylistName('');
    setSavingPlaylist(false);
  };

  const renderAutoplayHeader = () => (
    <div className="queue-autoplay-header" aria-label="Autoplay recommendations controls">
      <div className="queue-autoplay-left">
        <span className="queue-autoplay-title">Autoplay</span>
        {autoplayPausedForAlbum ? (
          <span
            className="queue-album-badge"
            title="Autoplay is paused while playing an album"
          >
            Album
          </span>
        ) : (
          <button
            type="button"
            className="queue-autoplay-pill"
            onClick={onCycleDiscoveryMode}
            title="Click to cycle mix balance: Familiar → Balanced → Discover"
          >
            {MODE_LABELS[discoveryMode]}
          </button>
        )}
        <button
          type="button"
          className="icon-btn-xs"
          onClick={onOpenTasteModal}
          aria-label="Open taste profile"
          title="View your taste profile & listening habits"
        >
          <Sparkles size={12} />
        </button>
      </div>
      <div className="queue-autoplay-right">
        <button
          type="button"
          className="icon-btn-xs"
          onClick={onRefreshAutoplay}
          disabled={!autoplayEnabled || isLoadingAutoplay}
          aria-label="Refresh autoplay recommendations"
          title="Refresh recommendations"
        >
          <RefreshCw size={12} className={isLoadingAutoplay ? 'spin' : ''} />
        </button>
        <button
          type="button"
          className="queue-autoplay-switch-btn"
          onClick={onToggleAutoplay}
          role="switch"
          aria-checked={autoplayEnabled}
          aria-label={
            autoplayPausedForAlbum
              ? 'Autoplay paused for album — click to re-enable'
              : autoplayEnabled
                ? 'Disable autoplay'
                : 'Enable autoplay'
          }
          title={
            autoplayPausedForAlbum
              ? 'Autoplay paused for album — click to re-enable'
              : autoplayEnabled
                ? 'Autoplay ON'
                : 'Autoplay OFF'
          }
        >
          <span className={`hw-switch ${autoplayEnabled ? 'on' : ''}`} aria-hidden="true" />
        </button>
      </div>
    </div>
  );

  const renderQueueItem = (item: QueueItem, idx: number) => {
    const track = tracksById.get(item.trackId);
    if (!track) return null;
    const isCurrent = item.uid === currentQueueUid;
    const isPast = activeIdx >= 0 && idx < activeIdx;
    const isAuto = Boolean(item.isAutoplay);

    return (
      <React.Fragment key={item.uid}>
        {isAuto && idx === firstAutoplayIdx && renderAutoplayHeader()}
        {dropIndex === idx && <div className="queue-insert-line" />}
        <div
          className={`queue-item ${isCurrent ? 'current' : ''} ${isPast ? 'past' : ''} ${isAuto ? 'autoplay-item' : ''}`}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(
              'application/x-onda-queue-item',
              JSON.stringify({ uid: item.uid, trackId: item.trackId })
            );
            e.dataTransfer.effectAllowed = 'move';
          }}
          onDragOver={(e) => handleSlotDragOver(e, idx)}
        >
          <span className="queue-grip" aria-hidden="true">
            <GripVertical size={13} />
          </span>

          <div
            role="button"
            tabIndex={0}
            className="queue-item-body"
            onClick={() => onJumpToQueueItem(item.uid)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onJumpToQueueItem(item.uid);
              }
            }}
            title={`Jump to ${track.title}`}
          >
            <span className="queue-item-title">
              {isCurrent && (
                <span
                  className={`queue-live-dot ${isPlaying ? 'playing' : ''}`}
                  aria-hidden="true"
                />
              )}
              <span className="queue-item-title-text">{track.title}</span>
              {isAuto && item.isNewDiscovery && (
                <span className="queue-new-badge">New</span>
              )}
            </span>
            <span className="queue-item-sub">
              <ArtistLinks
                artist={track.artist}
                trackTitle={track.title}
                tidalId={track.tidalId}
                onOpenArtist={onOpenArtist}
                className="queue-item-artist"
              />
              <span
                className={`queue-item-fmt mono-num ${
                  track.downloadState === 'downloading'
                    ? 'status-downloading'
                    : track.downloadState === 'streaming'
                      ? 'status-streaming'
                      : track.downloadState === 'stream-only'
                        ? 'status-stream-only'
                        : track.downloadState === 'error'
                          ? 'status-error'
                          : ''
                }`}
              >
                {track.downloadState === 'downloading'
                  ? 'Downloading…'
                  : track.downloadState === 'streaming'
                    ? 'Streaming · FLAC…'
                    : track.downloadState === 'stream-only'
                      ? 'Stream'
                      : track.downloadState === 'error'
                        ? 'Download failed'
                        : `${track.format} ${formatSampleRate(track.sampleRate).replace(' kHz', 'k')}`}
              </span>
            </span>
            {isAuto && item.reason && (
              <span className="queue-item-reason">{item.reason}</span>
            )}
          </div>

          <span className="queue-item-time mono-num">{formatTime(track.duration)}</span>

          <div className="queue-item-actions">
            {isAuto && (
              <button
                type="button"
                className="queue-remove-btn queue-promote-btn"
                aria-label={`Keep ${track.title} in queue`}
                title="Keep in manual queue"
                onClick={(e) => {
                  e.stopPropagation();
                  onPromoteAutoplayItem(item.uid);
                }}
              >
                <Plus size={13} />
              </button>
            )}
            <button
              type="button"
              className="queue-remove-btn"
              aria-label={
                isAuto
                  ? `Not interested in ${track.title}`
                  : `Remove ${track.title} from queue`
              }
              title={isAuto ? 'Not interested — remove' : 'Remove from queue'}
              onClick={(e) => {
                e.stopPropagation();
                onRemoveQueueItem(item.uid);
              }}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      </React.Fragment>
    );
  };

  return (
    <aside
      className={`queue-panel ${dropIndex !== null ? 'queue-drop-active' : ''}`}
      aria-label="Playback queue"
      onDragOver={handlePanelDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setDropIndex(null);
        }
      }}
      onDrop={handleDrop}
    >
      <div className="queue-header">
        <div>
          <h2 className="queue-title">Up next</h2>
          <span className="queue-count mono-num">
            {queue.length} {queue.length === 1 ? 'track' : 'tracks'}
          </span>
        </div>
        {queue.length > 0 && (
          <button
            type="button"
            className="text-action-btn danger"
            onClick={onClearQueue}
            title="Clear queue"
          >
            <Trash2 size={13} />
            <span>Clear</span>
          </button>
        )}
      </div>

      <div className="queue-list">
        {queue.length === 0 ? (
          <>
            <div className={`queue-empty ${dropIndex !== null ? 'active' : ''}`}>
              <p className="queue-empty-title">Drop files here to queue</p>
              <p className="queue-empty-sub">
                Play any song and Autoplay will automatically fill Up next with tailored lossless recommendations.
              </p>
            </div>
            {renderAutoplayHeader()}
          </>
        ) : (
          <>
            {queue.map((item, idx) => renderQueueItem(item, idx))}
            {!hasAutoplayItems && renderAutoplayHeader()}
            {autoplayEnabled && isLoadingAutoplay && !hasAutoplayItems && (
              <div className="queue-autoplay-loading">
                <Loader2 size={13} className="spin" />
                <span>Finding tracks for your vibe…</span>
              </div>
            )}
            {dropIndex === queue.length && <div className="queue-insert-line" />}
          </>
        )}
      </div>

      <div className="queue-footer">
        {savingPlaylist ? (
          <form className="save-queue-form" onSubmit={handleSaveSubmit}>
            <input
              autoFocus
              type="text"
              value={playlistName}
              onChange={(e) => setPlaylistName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSavingPlaylist(false);
                  setPlaylistName('');
                }
              }}
              placeholder="New playlist name"
              className="playlist-inline-input"
              maxLength={48}
            />
            <button type="submit" className="toolbar-btn primary">
              Save
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="toolbar-btn queue-save-btn"
            disabled={queue.length === 0}
            onClick={() => {
              setSavingPlaylist(true);
              setPlaylistName(`Queue ${new Date().toLocaleDateString()}`);
            }}
          >
            <ListPlus size={14} />
            <span>Save as playlist</span>
          </button>
        )}
      </div>
    </aside>
  );
};
