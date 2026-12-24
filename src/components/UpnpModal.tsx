import React, { useState } from 'react';
import {
  Cast,
  Check,
  Laptop,
  Loader2,
  Plus,
  RefreshCw,
  Speaker,
  X,
} from 'lucide-react';
import type { UpnpCastMode, UpnpDevice, UpnpState } from '../types/audio';

interface UpnpModalProps {
  devices: UpnpDevice[];
  state: UpnpState | null;
  castMode: UpnpCastMode;
  lanIps: string[];
  scanning: boolean;
  onScan: () => void;
  onChangeCastMode: (mode: UpnpCastMode) => void;
  onAddDevice: (address: string) => Promise<void>;
  onConnect: (udn: string) => Promise<void>;
  onDisconnect: () => Promise<void>;
  onClose: () => void;
}

export const UpnpModal: React.FC<UpnpModalProps> = ({
  devices,
  state,
  castMode,
  lanIps,
  scanning,
  onScan,
  onChangeCastMode,
  onAddDevice,
  onConnect,
  onDisconnect,
  onClose,
}) => {
  const [manualAddress, setManualAddress] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyUdn, setBusyUdn] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const isConnected = Boolean(state?.connected);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualAddress.trim();
    if (!trimmed) return;
    setAdding(true);
    setLocalError(null);
    try {
      await onAddDevice(trimmed);
      setManualAddress('');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not reach receiver.');
    } finally {
      setAdding(false);
    }
  };

  const handleSelectDevice = async (udn: string) => {
    setBusyUdn(udn);
    setLocalError(null);
    try {
      await onConnect(udn);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to connect.');
    } finally {
      setBusyUdn(null);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upnp-modal-title"
      onClick={onClose}
    >
      <div className="modal-card upnp-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2 id="upnp-modal-title" className="modal-title">
              UPnP / DLNA Hi-Res output
            </h2>
            <p className="modal-sub">
              Bit-perfect zero-transcode streaming over your LAN
              {lanIps.length > 0 ? ` (${lanIps[0]})` : ''}
            </p>
          </div>
          <div className="upnp-header-btns">
            <button
              type="button"
              className="toolbar-btn"
              onClick={onScan}
              disabled={scanning}
              title="Scan local network for AVRs and DLNA receivers"
            >
              {scanning ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              <span>{scanning ? 'Scanning…' : 'Rescan'}</span>
            </button>
            <button type="button" className="icon-btn-sm" onClick={onClose} aria-label="Close UPnP panel">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="upnp-mode-box">
          <div className="upnp-mode-pills" role="radiogroup" aria-label="UPnP streaming mode">
            <button
              type="button"
              role="radio"
              aria-checked={castMode === 'live-mix'}
              className={`upnp-mode-pill ${castMode === 'live-mix' ? 'active' : ''}`}
              onClick={() => onChangeCastMode('live-mix')}
            >
              Live Mix (Crossfade + EQ)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={castMode === 'direct-file'}
              className={`upnp-mode-pill ${castMode === 'direct-file' ? 'active' : ''}`}
              onClick={() => onChangeCastMode('direct-file')}
            >
              Direct File (Native DAC)
            </button>
          </div>
          <span className="upnp-mode-hint">
            {castMode === 'live-mix'
              ? 'Full dual-deck crossfade, EQ & ReplayGain streamed as lossless LPCM (recommended for Sony/AVRs).'
              : 'Raw unmodified FLAC/WAV pass-through straight to receiver DAC (no crossfade).'}
          </span>
        </div>

        {isConnected && state && (
          <div className="upnp-telemetry">
            <div className="upnp-telemetry-top">
              <div className="upnp-telemetry-title">
                <Cast size={14} className="upnp-live-icon" />
                <span>Casting to {state.deviceName}</span>
              </div>
              <button
                type="button"
                className="toolbar-btn"
                onClick={() => void onDisconnect()}
              >
                Disconnect
              </button>
            </div>
            <div className="upnp-telemetry-meta mono-num">
              <span>{state.streamFormat || 'Waiting for track'}</span>
              <span>·</span>
              <span>
                {state.mode === 'live-mix'
                  ? 'Live Mix · Crossfade + EQ'
                  : state.gaplessArmed
                    ? 'Gapless armed'
                    : 'Direct HTTP stream'}
              </span>
              {state.mediaBaseUrl && (
                <>
                  <span>·</span>
                  <span>{state.mediaBaseUrl.replace('http://', '')}</span>
                </>
              )}
            </div>
            {state.error && <div className="upnp-inline-error">{state.error}</div>}
          </div>
        )}

        <div className="upnp-device-list" role="list">
          <button
            type="button"
            className={`upnp-device-row ${!isConnected ? 'active' : ''}`}
            onClick={() => {
              if (isConnected) void onDisconnect();
            }}
          >
            <div className="upnp-device-icon">
              <Laptop size={16} />
            </div>
            <div className="upnp-device-info">
              <span className="upnp-device-name">This PC</span>
              <span className="upnp-device-sub">Local 32-bit float audio engine</span>
            </div>
            <span className="upnp-device-action">
              {!isConnected ? (
                <span className="upnp-connected-chip">
                  <Check size={12} /> Active
                </span>
              ) : (
                'Switch'
              )}
            </span>
          </button>

          {devices.map((dev) => {
            const active = isConnected && state?.activeUdn === dev.udn;
            const busy = busyUdn === dev.udn;
            const subtitle = [dev.manufacturer, dev.modelName].filter(Boolean).join(' · ') || dev.host;

            return (
              <button
                key={dev.udn}
                type="button"
                className={`upnp-device-row ${active ? 'active' : ''}`}
                disabled={busy}
                onClick={() => {
                  if (active) return;
                  void handleSelectDevice(dev.udn);
                }}
              >
                <div className="upnp-device-icon">
                  <Speaker size={16} />
                </div>
                <div className="upnp-device-info">
                  <span className="upnp-device-name-row">
                    <span className="upnp-device-name">{dev.friendlyName}</span>
                    {dev.hiResCapable && (
                      <span className="upnp-hires-badge mono-num">Hi-Res</span>
                    )}
                  </span>
                  <span className="upnp-device-sub">
                    {subtitle}
                    {dev.host ? ` · ${dev.host}` : ''}
                    {dev.formats.length > 0 ? ` · ${dev.formats.slice(0, 3).join('/')}` : ''}
                  </span>
                </div>
                <span className="upnp-device-action">
                  {busy ? (
                    <Loader2 size={14} className="spin" />
                  ) : active ? (
                    <span className="upnp-connected-chip">
                      <Check size={12} /> Connected
                    </span>
                  ) : (
                    'Connect'
                  )}
                </span>
              </button>
            );
          })}
        </div>

        {devices.length === 0 && !scanning && (
          <div className="upnp-empty-hint">
            No DLNA theater receivers discovered yet. Make sure your AVR/speaker is powered on,
            connected to the same local network, and Windows Firewall allows Private network access.
          </div>
        )}

        <form className="upnp-manual-form" onSubmit={(e) => void handleManualSubmit(e)}>
          <input
            type="text"
            className="modal-select upnp-manual-input"
            value={manualAddress}
            onChange={(e) => setManualAddress(e.target.value)}
            placeholder="Add receiver by IP (e.g. 192.168.1.50) or XML URL"
          />
          <button
            type="submit"
            className="toolbar-btn primary"
            disabled={adding || !manualAddress.trim()}
          >
            {adding ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            <span>Add</span>
          </button>
        </form>

        {localError && <div className="upnp-inline-error">{localError}</div>}
      </div>
    </div>
  );
};
