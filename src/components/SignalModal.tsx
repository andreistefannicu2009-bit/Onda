import React, { useEffect, useState } from 'react';
import { CheckCircle2, X } from 'lucide-react';
import type { EngineSnapshot, Track, UpnpState } from '../types/audio';
import { formatFileSize, formatSampleRate } from '../utils/format';

interface SignalModalProps {
  track: Track | null;
  snapshot: EngineSnapshot;
  upnpState?: UpnpState | null;
  silenceAwareCrossfade: boolean;
  autoGaplessAlbum: boolean;
  replayGainEnabled: boolean;
  coverAccentEnabled: boolean;
  outputDeviceId: string;
  onToggleSilenceAware: () => void;
  onToggleAutoGapless: () => void;
  onToggleReplayGain: () => void;
  onToggleCoverAccent: () => void;
  onSelectOutputDevice: (deviceId: string) => void;
  onClose: () => void;
}

export const SignalModal: React.FC<SignalModalProps> = ({
  track,
  snapshot,
  upnpState,
  silenceAwareCrossfade,
  autoGaplessAlbum,
  replayGainEnabled,
  coverAccentEnabled,
  outputDeviceId,
  onToggleSilenceAware,
  onToggleAutoGapless,
  onToggleReplayGain,
  onToggleCoverAccent,
  onSelectOutputDevice,
  onClose,
}) => {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const sinkSupported =
    typeof AudioContext !== 'undefined' &&
    'setSinkId' in AudioContext.prototype;

  useEffect(() => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    void navigator.mediaDevices
      .enumerateDevices()
      .then((list) => setDevices(list.filter((d) => d.kind === 'audiooutput')))
      .catch(() => setDevices([]));
  }, []);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="signal-modal-title"
      onClick={onClose}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2 id="signal-modal-title" className="modal-title">
              Signal path &amp; audio settings
            </h2>
            <p className="modal-sub">
              {snapshot.eqEnabled || replayGainEnabled
                ? '32-bit float PCM processing with zero dynamic compression'
                : 'Direct bit-transparent PCM routing with zero compression'}
            </p>
          </div>
          <button type="button" className="icon-btn-sm" onClick={onClose} aria-label="Close inspector">
            <X size={16} />
          </button>
        </div>

        <div className="signal-flow">
          <div className="signal-node">
            <span className="signal-node-title">Source</span>
            <span className="signal-node-detail mono-num">
              {track
                ? `${track.format}${track.bitsPerSample ? ` ${track.bitsPerSample}b` : ''} ${formatSampleRate(track.sampleRate)}`
                : 'Untouched file'}
            </span>
          </div>
          <div className="signal-arrow" aria-hidden="true" />
          <div className={`signal-node ${replayGainEnabled ? 'active-node' : ''}`}>
            <span className="signal-node-title">Gain bus</span>
            <span className="signal-node-detail mono-num">
              {replayGainEnabled
                ? `${snapshot.activeGainDb >= 0 ? '+' : ''}${snapshot.activeGainDb.toFixed(1)} dB linear`
                : '32-bit float'}
            </span>
          </div>
          {snapshot.eqEnabled && (
            <>
              <div className="signal-arrow amber" aria-hidden="true" />
              <div className="signal-node active-eq-node">
                <span className="signal-node-title">Equalizer</span>
                <span className="signal-node-detail mono-num">
                  10-band · Preamp{' '}
                  {snapshot.eqEffectivePreampDb >= 0
                    ? `+${snapshot.eqEffectivePreampDb.toFixed(1)}`
                    : snapshot.eqEffectivePreampDb.toFixed(1)}{' '}
                  dB
                </span>
              </div>
            </>
          )}
          <div className="signal-arrow" aria-hidden="true" />
          <div className={`signal-node ${upnpState?.connected ? 'active-node' : ''}`}>
            <span className="signal-node-title">Output</span>
            <span className="signal-node-detail mono-num">
              {upnpState?.connected
                ? `DLNA · ${upnpState.deviceName}`
                : snapshot.audioContextSampleRate
                  ? `${formatSampleRate(snapshot.audioContextSampleRate)} device`
                  : 'System default'}
            </span>
          </div>
        </div>

        <div className="modal-section">
          <label htmlFor="output-device-select" className="modal-field-label">
            Audio output device
          </label>
          <select
            id="output-device-select"
            className="modal-select"
            value={outputDeviceId}
            disabled={!sinkSupported}
            onChange={(e) => onSelectOutputDevice(e.target.value)}
          >
            <option value="">System default output</option>
            {devices
              .filter((d) => d.deviceId && d.deviceId !== 'default')
              .map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `Audio output ${i + 1}`}
                </option>
              ))}
          </select>
          {!sinkSupported && (
            <span className="modal-hint">
              Device switching requires Chromium 110+ (Edge or Chrome).
            </span>
          )}
        </div>

        <div className="modal-toggles">
          <button
            type="button"
            className="modal-toggle-row"
            onClick={onToggleSilenceAware}
            aria-pressed={silenceAwareCrossfade}
          >
            <div className="toggle-text">
              <span className="toggle-title">Silence-aware crossfade</span>
              <span className="toggle-sub">Trim leading and trailing silence during transitions</span>
            </div>
            <span className={`hw-switch ${silenceAwareCrossfade ? 'on' : ''}`} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="modal-toggle-row"
            onClick={onToggleAutoGapless}
            aria-pressed={autoGaplessAlbum}
          >
            <div className="toggle-text">
              <span className="toggle-title">Auto-gapless albums</span>
              <span className="toggle-sub">Play consecutive album tracks without crossfade</span>
            </div>
            <span className={`hw-switch ${autoGaplessAlbum ? 'on' : ''}`} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="modal-toggle-row"
            onClick={onToggleReplayGain}
            aria-pressed={replayGainEnabled}
          >
            <div className="toggle-text">
              <span className="toggle-title">ReplayGain loudness matching</span>
              <span className="toggle-sub">Match volume using pure linear gain, zero compression</span>
            </div>
            <span className={`hw-switch ${replayGainEnabled ? 'on' : ''}`} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="modal-toggle-row"
            onClick={onToggleCoverAccent}
            aria-pressed={coverAccentEnabled}
          >
            <div className="toggle-text">
              <span className="toggle-title">Cover-art deck accent</span>
              <span className="toggle-sub">Tint waveform and playhead from active artwork</span>
            </div>
            <span className={`hw-switch ${coverAccentEnabled ? 'on' : ''}`} aria-hidden="true" />
          </button>
        </div>

        <div className="signal-checks">
          <div className="signal-check-row">
            <CheckCircle2 size={14} className="check-ok" />
            <span>No DynamicsCompressorNode or limiter anywhere in the graph</span>
          </div>
          <div className="signal-check-row">
            <CheckCircle2 size={14} className="check-ok" />
            <span>EQ is hard-bypassed when turned off (zero filter stages)</span>
          </div>
        </div>

        {track && (
          <div className="signal-file-meta">
            <div className="meta-pair">
              <span className="meta-k">File</span>
              <span className="meta-v">{track.fileName}</span>
            </div>
            <div className="meta-pair">
              <span className="meta-k">Codec</span>
              <span className="meta-v mono-num">{track.codec}</span>
            </div>
            <div className="meta-pair">
              <span className="meta-k">Channels</span>
              <span className="meta-v mono-num">{track.channels === 1 ? 'Mono' : `${track.channels} ch stereo`}</span>
            </div>
            <div className="meta-pair">
              <span className="meta-k">Size</span>
              <span className="meta-v mono-num">{formatFileSize(track.fileSize)}</span>
            </div>
            {(track.leadInSeconds || track.trailOutSeconds) ? (
              <div className="meta-pair">
                <span className="meta-k">Silence trim</span>
                <span className="meta-v mono-num">
                  In {(track.leadInSeconds || 0).toFixed(2)}s / Out {(track.trailOutSeconds || 0).toFixed(2)}s
                </span>
              </div>
            ) : null}
            <div className="meta-pair">
              <span className="meta-k">Storage</span>
              <span className="meta-v">
                {track.downloadState === 'stream-only' && !track.serverFilePath
                  ? 'Tidal live stream (via Tidarr)'
                  : track.storageMode === 'local-server'
                    ? 'Local server stream (zero copy)'
                    : track.storageMode === 'handle'
                      ? 'Direct disk handle (zero copy)'
                      : track.storageMode === 'blob'
                        ? 'Local IndexedDB (untouched original)'
                        : 'Current session memory'}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
