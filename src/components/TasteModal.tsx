import React, { useState } from 'react';
import { RefreshCw, RotateCcw, Sparkles, X } from 'lucide-react';
import type {
  ArtistOpenRequest,
  DiscoveryMode,
  TasteProfileSummary,
  TimePeriodKey,
} from '../types/audio';

interface TasteModalProps {
  profile: TasteProfileSummary | null;
  discoveryMode: DiscoveryMode;
  autoplayEnabled: boolean;
  loading: boolean;
  onChangeDiscoveryMode: (mode: DiscoveryMode) => void;
  onToggleAutoplay: () => void;
  onRefresh: () => void;
  onReset: () => Promise<void>;
  onClose: () => void;
  onOpenArtist?: (req: ArtistOpenRequest) => void;
}

const MODE_OPTIONS: Array<{ value: DiscoveryMode; label: string; desc: string }> = [
  {
    value: 'familiar',
    label: 'Familiar',
    desc: 'Prioritizes your library favorites and closely related deep cuts.',
  },
  {
    value: 'balanced',
    label: 'Balanced',
    desc: 'Mixes ~65% fresh discoveries with ~35% familiar artists & vibes.',
  },
  {
    value: 'discover',
    label: 'Discover',
    desc: 'Pushes mostly brand-new artists matched to your session graph.',
  },
];

const PERIOD_LABELS: Array<{ key: TimePeriodKey; label: string }> = [
  { key: 'morning', label: 'Morning' },
  { key: 'afternoon', label: 'Afternoon' },
  { key: 'evening', label: 'Evening' },
  { key: 'night', label: 'Night' },
];

export const TasteModal: React.FC<TasteModalProps> = ({
  profile,
  discoveryMode,
  autoplayEnabled,
  loading,
  onChangeDiscoveryMode,
  onToggleAutoplay,
  onRefresh,
  onReset,
  onClose,
  onOpenArtist,
}) => {
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  const activeDesc = MODE_OPTIONS.find((o) => o.value === discoveryMode)?.desc || '';

  const handleResetClick = async () => {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    setResetting(true);
    try {
      await onReset();
      setConfirmReset(false);
    } finally {
      setResetting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Your taste profile"
      onClick={onClose}
    >
      <div className="modal-card taste-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="taste-modal-title-row">
            <Sparkles size={16} className="taste-sparkle-icon" />
            <h2 className="modal-title">Your taste profile</h2>
          </div>
          <button
            type="button"
            className="icon-btn-sm"
            onClick={onClose}
            aria-label="Close taste profile"
          >
            <X size={16} />
          </button>
        </div>

        <div className="taste-modal-body">
          <div className="taste-summary-card">
            <p className="taste-vibe-line">
              {profile?.vibeSummary || 'Analyzing your music library and listening habits…'}
            </p>
            <div className="taste-stats-row mono-num">
              <div className="taste-stat">
                <span className="taste-stat-val">{profile?.totalListens ?? 0}</span>
                <span className="taste-stat-label">Listens</span>
              </div>
              <div className="taste-stat">
                <span className="taste-stat-val">{profile?.completionRate ?? 100}%</span>
                <span className="taste-stat-label">Completion</span>
              </div>
              <div className="taste-stat">
                <span className="taste-stat-val" style={{ textTransform: 'capitalize' }}>
                  {profile?.peakPeriod || 'evening'}
                </span>
                <span className="taste-stat-label">Peak time</span>
              </div>
              <div className="taste-stat">
                <span className="taste-stat-val">{profile?.libraryAnalyzedCount ?? 0}</span>
                <span className="taste-stat-label">Indexed</span>
              </div>
            </div>
          </div>

          <div className="taste-control-block">
            <div className="taste-control-head">
              <span className="taste-section-label">Autoplay mix balance</span>
              <button
                type="button"
                className="taste-autoplay-inline"
                onClick={onToggleAutoplay}
                role="switch"
                aria-checked={autoplayEnabled}
              >
                <span>{autoplayEnabled ? 'Autoplay on' : 'Autoplay off'}</span>
                <span className={`hw-switch ${autoplayEnabled ? 'on' : ''}`} aria-hidden="true" />
              </button>
            </div>
            <div className="curve-switcher taste-mode-group" role="radiogroup" aria-label="Discovery mode">
              {MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={discoveryMode === opt.value}
                  className={`curve-pill ${discoveryMode === opt.value ? 'active' : ''}`}
                  onClick={() => onChangeDiscoveryMode(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="taste-mode-desc">{activeDesc}</p>
          </div>

          <div className="taste-cols">
            <div className="taste-col">
              <h3 className="taste-section-label">Top genres</h3>
              {profile && profile.topGenres.length > 0 ? (
                <div className="taste-bars">
                  {profile.topGenres.map((g) => (
                    <div key={g.name} className="taste-bar-row">
                      <span className="taste-bar-name">{g.name}</span>
                      <div className="taste-bar-track">
                        <div className="taste-bar-fill genre" style={{ width: `${g.pct}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="taste-empty-hint">
                  Play a few tracks to build genre affinities.
                </p>
              )}
            </div>

            <div className="taste-col">
              <h3 className="taste-section-label">Top artists</h3>
              {profile && profile.topArtists.length > 0 ? (
                <div className="taste-bars">
                  {profile.topArtists.slice(0, 6).map((a) => (
                    <div key={a.name} className="taste-bar-row">
                      {onOpenArtist ? (
                        <button
                          type="button"
                          className="taste-bar-name artist-link-btn"
                          onClick={() => onOpenArtist({ name: a.name })}
                          title={`Open ${a.name}`}
                        >
                          {a.name}
                        </button>
                      ) : (
                        <span className="taste-bar-name">{a.name}</span>
                      )}
                      <div className="taste-bar-track">
                        <div className="taste-bar-fill" style={{ width: `${a.pct}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="taste-empty-hint">
                  Artist rankings appear after your library scan or first listen.
                </p>
              )}
            </div>
          </div>

          <div className="taste-time-block">
            <h3 className="taste-section-label">Listening patterns by time of day</h3>
            <div className="taste-time-grid">
              {PERIOD_LABELS.map(({ key, label }) => {
                const bucket = profile?.timeBuckets?.[key];
                const isPeak = profile?.peakPeriod === key && (bucket?.listens || 0) > 0;
                return (
                  <div key={key} className={`taste-time-cell ${isPeak ? 'peak' : ''}`}>
                    <div className="taste-time-top">
                      <span>{label}</span>
                      <span className="mono-num">{bucket?.listens ?? 0}</span>
                    </div>
                    <span className="taste-time-detail">
                      {bucket?.topGenres?.length
                        ? bucket.topGenres.join(', ')
                        : bucket?.topArtists?.length
                          ? bucket.topArtists.join(', ')
                          : 'No listens yet'}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {profile && profile.topTransitions.length > 0 && (
            <div className="taste-transitions-block">
              <h3 className="taste-section-label">Learned session bridges</h3>
              <div className="taste-transitions-list">
                {profile.topTransitions.map((t, i) => (
                  <span key={`${t.from}-${t.to}-${i}`} className="taste-transition-chip">
                    {t.from} → {t.to}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="taste-modal-footer">
          <button
            type="button"
            className="toolbar-btn"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            <span>Refresh profile</span>
          </button>
          <button
            type="button"
            className={`toolbar-btn ${confirmReset ? 'danger-btn' : ''}`}
            onClick={() => void handleResetClick()}
            disabled={resetting}
          >
            <RotateCcw size={13} />
            <span>{confirmReset ? 'Confirm reset history' : 'Reset listening history'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
