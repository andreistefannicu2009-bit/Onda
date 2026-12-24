import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Plus, RotateCcw, Save, Trash2, X } from 'lucide-react';
import type { EqBand, EqFilterType, EqMode, EqProfile } from '../types/audio';
import { clampFreq, clampGain, clampQ } from '../utils/eq';

export interface EqDrawerProps {
  enabled: boolean;
  bands: EqBand[];
  preampDb: number;
  autoPreamp: boolean;
  effectivePreampDb: number;
  mode: EqMode;
  profiles: EqProfile[];
  activeProfileId: string | null;
  autoSwitchGenre: boolean;
  currentTrackGenres?: string[];
  getFrequencyResponse: (freqHz: Float32Array<ArrayBuffer>) => {
    filterDb: Float32Array;
    totalDb: Float32Array;
    effectivePreampDb: number;
  } | null;
  onToggleEnabled: () => void;
  onChangeMode: (mode: EqMode) => void;
  onChangeBand: (index: number, patch: Partial<EqBand>) => void;
  onChangePreamp: (db: number) => void;
  onToggleAutoPreamp: () => void;
  onSelectProfile: (profileId: string) => void;
  onSaveProfile: (name: string, genreTags: string[], overwriteId?: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onToggleAutoSwitchGenre: () => void;
  onReset: () => void;
  onClose: () => void;
}

const FILTER_TYPES: Array<{ value: EqFilterType; label: string }> = [
  { value: 'peaking', label: 'Peaking' },
  { value: 'lowshelf', label: 'Low Shelf' },
  { value: 'highshelf', label: 'High Shelf' },
  { value: 'lowpass', label: 'Low Pass' },
  { value: 'highpass', label: 'High Pass' },
];

const CURVE_GRID_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const CURVE_MIN_HZ = 20;
const CURVE_MAX_HZ = 20000;
const CURVE_MIN_DB = -15;
const CURVE_MAX_DB = 15;

function formatFreq(hz: number): string {
  if (hz >= 1000) {
    const k = hz / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(hz));
}

function formatDb(val: number): string {
  if (Math.abs(val) < 0.05) return '0.0';
  return val > 0 ? `+${val.toFixed(1)}` : val.toFixed(1);
}

function freqToSlider(hz: number): number {
  const minLog = Math.log10(CURVE_MIN_HZ);
  const maxLog = Math.log10(CURVE_MAX_HZ);
  return Math.max(0, Math.min(1000, ((Math.log10(Math.max(CURVE_MIN_HZ, Math.min(CURVE_MAX_HZ, hz))) - minLog) / (maxLog - minLog)) * 1000));
}

function sliderToFreq(pos: number): number {
  const minLog = Math.log10(CURVE_MIN_HZ);
  const maxLog = Math.log10(CURVE_MAX_HZ);
  return clampFreq(Math.pow(10, minLog + ((maxLog - minLog) * pos) / 1000));
}

function freqToX(hz: number, w: number): number {
  const minLog = Math.log10(CURVE_MIN_HZ);
  const maxLog = Math.log10(CURVE_MAX_HZ);
  return ((Math.log10(Math.max(CURVE_MIN_HZ, Math.min(CURVE_MAX_HZ, hz))) - minLog) / (maxLog - minLog)) * w;
}

function dbToY(db: number, h: number): number {
  const clamped = Math.max(CURVE_MIN_DB, Math.min(CURVE_MAX_DB, db));
  return ((CURVE_MAX_DB - clamped) / (CURVE_MAX_DB - CURVE_MIN_DB)) * h;
}

export const EqDrawer: React.FC<EqDrawerProps> = ({
  enabled,
  bands,
  preampDb,
  autoPreamp,
  effectivePreampDb,
  mode,
  profiles,
  activeProfileId,
  autoSwitchGenre,
  currentTrackGenres,
  getFrequencyResponse,
  onToggleEnabled,
  onChangeMode,
  onChangeBand,
  onChangePreamp,
  onToggleAutoPreamp,
  onSelectProfile,
  onSaveProfile,
  onDeleteProfile,
  onToggleAutoSwitchGenre,
  onReset,
  onClose,
}) => {
  const [selectedBandIdx, setSelectedBandIdx] = useState(0);
  const [editorMode, setEditorMode] = useState<'none' | 'new' | 'edit'>('none');
  const [profileName, setProfileName] = useState('');
  const [profileTags, setProfileTags] = useState('');
  const [canvasTick, setCanvasTick] = useState(0);

  const curveWrapRef = useRef<HTMLDivElement | null>(null);
  const curveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) || null,
    [profiles, activeProfileId]
  );

  const selectedBand = bands[selectedBandIdx] || bands[0];
  const isPassFilter = selectedBand?.type === 'lowpass' || selectedBand?.type === 'highpass';

  // Resize observer so frequency response canvas stays crisp and fits fluidly
  useEffect(() => {
    const el = curveWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setCanvasTick((t) => t + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Draw live BiquadFilterNode.getFrequencyResponse() curve
  useEffect(() => {
    const wrap = curveWrapRef.current;
    const canvas = curveCanvasRef.current;
    if (!wrap || !canvas) return;
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(120, Math.round(rect.width));
    const h = Math.max(60, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const styles = getComputedStyle(document.documentElement);
    const inkMuted = styles.getPropertyValue('--ink-muted').trim() || '#8e98aa';
    const signal = styles.getPropertyValue('--signal').trim() || '#2b5eff';
    const amber = styles.getPropertyValue('--xfade-amber').trim() || '#e6952e';
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';

    // Grid lines (frequency)
    ctx.lineWidth = 1;
    ctx.font = '9.5px "JetBrains Mono", monospace';
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'center';
    for (const f of CURVE_GRID_FREQS) {
      const x = Math.round(freqToX(f, w)) + 0.5;
      ctx.strokeStyle = isLight ? 'rgba(20,23,31,0.08)' : 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();

      ctx.fillStyle = inkMuted;
      ctx.globalAlpha = 0.72;
      ctx.fillText(formatFreq(f), x, h - 2);
      ctx.globalAlpha = 1;
    }

    // Grid lines (dB)
    for (const db of [-12, 0, 12]) {
      const y = Math.round(dbToY(db, h)) + 0.5;
      ctx.strokeStyle =
        db === 0
          ? isLight
            ? 'rgba(20,23,31,0.22)'
            : 'rgba(255,255,255,0.18)'
          : isLight
            ? 'rgba(20,23,31,0.08)'
            : 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // Compute exact Web Audio BiquadFilterNode frequency response
    const samples = 180;
    const freqs = new Float32Array(new ArrayBuffer(samples * 4));
    const minLog = Math.log10(CURVE_MIN_HZ);
    const maxLog = Math.log10(CURVE_MAX_HZ);
    for (let i = 0; i < samples; i++) {
      freqs[i] = Math.pow(10, minLog + ((maxLog - minLog) * i) / (samples - 1));
    }

    const resp = getFrequencyResponse(freqs);
    if (!resp) return;
    const { filterDb, totalDb } = resp;
    const zeroY = dbToY(0, h);

    // Filled area under filter curve
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    for (let i = 0; i < samples; i++) {
      const x = (i / (samples - 1)) * w;
      const y = dbToY(filterDb[i], h);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, zeroY);
    ctx.closePath();
    ctx.fillStyle = enabled ? signal : inkMuted;
    ctx.globalAlpha = enabled ? 0.16 : 0.08;
    ctx.fill();
    ctx.globalAlpha = 1;

    // Effective output curve (includes preamp offset) when preamp != 0
    if (Math.abs(resp.effectivePreampDb) >= 0.05) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = enabled ? amber : inkMuted;
      ctx.globalAlpha = enabled ? 0.85 : 0.45;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i < samples; i++) {
        const x = (i / (samples - 1)) * w;
        const y = dbToY(totalDb[i], h);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Main EQ filter response curve
    ctx.strokeStyle = enabled ? signal : inkMuted;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = 0; i < samples; i++) {
      const x = (i / (samples - 1)) * w;
      const y = dbToY(filterDb[i], h);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Band control dots
    bands.forEach((band, idx) => {
      const x = freqToX(band.freq, w);
      const y = dbToY(band.type === 'lowpass' || band.type === 'highpass' ? 0 : band.gain, h);
      const isSelected = mode === 'parametric' && idx === selectedBandIdx;
      ctx.beginPath();
      ctx.arc(x, y, isSelected ? 5 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? amber : enabled ? signal : inkMuted;
      ctx.fill();
      if (isSelected) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    });
  }, [bands, enabled, mode, selectedBandIdx, preampDb, autoPreamp, effectivePreampDb, getFrequencyResponse, canvasTick]);

  const handleCurveClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = curveCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    let nearest = 0;
    let bestDist = Infinity;
    bands.forEach((band, idx) => {
      const bx = freqToX(band.freq, rect.width);
      const dist = Math.abs(bx - x);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = idx;
      }
    });
    setSelectedBandIdx(nearest);
    if (mode !== 'parametric') onChangeMode('parametric');
  };

  const openNewProfileEditor = () => {
    setProfileName('');
    setProfileTags(currentTrackGenres?.join(', ') || '');
    setEditorMode('new');
  };

  const openEditProfileEditor = () => {
    if (!activeProfile || activeProfile.builtIn) return;
    setProfileName(activeProfile.name);
    setProfileTags(activeProfile.genreTags.join(', '));
    setEditorMode('edit');
  };

  const handleSubmitProfile = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = profileName.trim();
    if (!trimmed) return;
    const tags = profileTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    onSaveProfile(trimmed, tags, editorMode === 'edit' && activeProfile && !activeProfile.builtIn ? activeProfile.id : undefined);
    setEditorMode('none');
  };

  return (
    <section className="eq-drawer" aria-label="10-band equalizer">
      <div className="eq-drawer-header">
        <div className="eq-title-row">
          <span className="eq-title">Equalizer</span>
          <button
            type="button"
            className={`eq-power-btn ${enabled ? 'active' : ''}`}
            onClick={onToggleEnabled}
            aria-pressed={enabled}
            title={enabled ? 'Bypass EQ (strictly bit-transparent when OFF)' : 'Enable 10-band EQ'}
          >
            {enabled ? 'Active' : 'Bypassed'}
          </button>

          <div className="curve-switcher eq-mode-switch" role="tablist" aria-label="EQ mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'graphic'}
              className={`curve-pill ${mode === 'graphic' ? 'active' : ''}`}
              onClick={() => onChangeMode('graphic')}
            >
              Graphic
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'parametric'}
              className={`curve-pill ${mode === 'parametric' ? 'active' : ''}`}
              onClick={() => onChangeMode('parametric')}
            >
              Parametric
            </button>
          </div>
        </div>

        <div className="eq-header-right">
          <select
            className="eq-profile-select"
            aria-label="EQ profile"
            value={activeProfileId || '__custom__'}
            onChange={(e) => {
              const val = e.target.value;
              if (val && val !== '__custom__') onSelectProfile(val);
            }}
          >
            {!activeProfileId && <option value="__custom__">Custom</option>}
            <optgroup label="Built-in">
              {profiles
                .filter((p) => p.builtIn)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </optgroup>
            {profiles.some((p) => !p.builtIn) && (
              <optgroup label="Custom profiles">
                {profiles
                  .filter((p) => !p.builtIn)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </optgroup>
            )}
          </select>

          <button
            type="button"
            className="eq-mini-btn"
            onClick={openNewProfileEditor}
            title="Save current EQ as a new genre profile"
            aria-label="Save new EQ profile"
          >
            <Plus size={12} />
            <span>Save</span>
          </button>

          {activeProfile && !activeProfile.builtIn && (
            <>
              <button
                type="button"
                className="icon-btn-xs"
                onClick={openEditProfileEditor}
                title={`Edit "${activeProfile.name}"`}
                aria-label="Edit active EQ profile"
              >
                <Save size={12} />
              </button>
              <button
                type="button"
                className="icon-btn-xs danger"
                onClick={() => onDeleteProfile(activeProfile.id)}
                title={`Delete "${activeProfile.name}"`}
                aria-label="Delete active EQ profile"
              >
                <Trash2 size={12} />
              </button>
            </>
          )}

          <button
            type="button"
            className={`eq-auto-genre-btn ${autoSwitchGenre ? 'active' : ''}`}
            onClick={onToggleAutoSwitchGenre}
            aria-pressed={autoSwitchGenre}
            title="Automatically switch EQ profile based on current track genre"
          >
            Auto-genre
          </button>

          <button
            type="button"
            className="icon-btn-xs"
            onClick={onReset}
            title="Reset EQ to flat"
            aria-label="Reset EQ"
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className="icon-btn-xs"
            onClick={onClose}
            title="Close EQ drawer"
            aria-label="Close EQ drawer"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {editorMode !== 'none' && (
        <form className="eq-profile-editor" onSubmit={handleSubmitProfile}>
          <input
            type="text"
            autoFocus
            value={profileName}
            onChange={(e) => setProfileName(e.target.value)}
            placeholder="Profile name (e.g. Late Night Vinyl)"
            className="eq-editor-input"
            maxLength={36}
            aria-label="Profile name"
          />
          <input
            type="text"
            value={profileTags}
            onChange={(e) => setProfileTags(e.target.value)}
            placeholder="Genres (comma separated: rock, indie)"
            className="eq-editor-input tags"
            aria-label="Profile genre tags"
          />
          <button type="submit" className="toolbar-btn primary eq-editor-btn">
            <Check size={12} />
            <span>{editorMode === 'edit' ? 'Update' : 'Create'}</span>
          </button>
          <button
            type="button"
            className="toolbar-btn eq-editor-btn"
            onClick={() => setEditorMode('none')}
          >
            Cancel
          </button>
        </form>
      )}

      {/* Preamp + Frequency Response Curve */}
      <div className={`eq-top-visual-row ${enabled ? '' : 'dimmed'}`}>
        <div className="eq-preamp-col">
          <div className="eq-preamp-head">
            <span className="eq-sub-label">Preamp</span>
            <span className="eq-preamp-val mono-num">{formatDb(preampDb)} dB</span>
          </div>
          <input
            type="range"
            min={-12}
            max={12}
            step={0.5}
            value={preampDb}
            onChange={(e) => onChangePreamp(Number(e.target.value))}
            onDoubleClick={() => onChangePreamp(0)}
            aria-label="EQ Preamp gain in dB"
            className="hw-slider eq-preamp-slider"
          />
          <div className="eq-preamp-foot">
            <button
              type="button"
              className={`eq-auto-pill ${autoPreamp ? 'active' : ''}`}
              onClick={onToggleAutoPreamp}
              aria-pressed={autoPreamp}
              title="Auto-reduce preamp to prevent clipping from boosted bands"
            >
              Auto anti-clip
            </button>
            <span className="eq-eff-badge mono-num" title="Effective preamp gain applied to eqPreamp">
              Eff {formatDb(effectivePreampDb)} dB
            </span>
          </div>
        </div>

        <div ref={curveWrapRef} className="eq-curve-wrap">
          <canvas
            ref={curveCanvasRef}
            className="eq-curve-canvas"
            onClick={handleCurveClick}
            title="Click near a node to edit in Parametric mode"
          />
        </div>
      </div>

      {/* Graphic 10-Band Mode */}
      {mode === 'graphic' ? (
        <div className={`eq-bands-grid ${enabled ? '' : 'dimmed'}`}>
          {bands.map((band, idx) => (
            <div key={idx} className="eq-band-col">
              <span className="eq-db-readout mono-num">
                {band.type === 'lowpass' || band.type === 'highpass'
                  ? band.type === 'lowpass'
                    ? 'LP'
                    : 'HP'
                  : formatDb(band.gain)}
              </span>
              <div className="eq-slider-wrap">
                <input
                  type="range"
                  min={-12}
                  max={12}
                  step={0.5}
                  disabled={band.type === 'lowpass' || band.type === 'highpass'}
                  value={band.gain}
                  onChange={(e) => onChangeBand(idx, { gain: clampGain(Number(e.target.value)) })}
                  onDoubleClick={() => onChangeBand(idx, { gain: 0 })}
                  aria-label={`${formatFreq(band.freq)} Hz band`}
                  className="eq-vertical-slider"
                />
              </div>
              <span className="eq-freq-label mono-num">{formatFreq(band.freq)}</span>
            </div>
          ))}
        </div>
      ) : (
        /* Parametric Mode */
        <div className={`eq-parametric-wrap ${enabled ? '' : 'dimmed'}`}>
          <div className="eq-band-tabs" role="tablist" aria-label="Select EQ band">
            {bands.map((band, idx) => {
              const active = idx === selectedBandIdx;
              const pass = band.type === 'lowpass' || band.type === 'highpass';
              return (
                <button
                  key={idx}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`eq-band-tab ${active ? 'active' : ''}`}
                  onClick={() => setSelectedBandIdx(idx)}
                >
                  <span className="eq-band-tab-num mono-num">B{idx + 1}</span>
                  <span className="eq-band-tab-freq mono-num">{formatFreq(band.freq)}</span>
                  <span className="eq-band-tab-gain mono-num">
                    {pass ? (band.type === 'lowpass' ? 'LP' : 'HP') : `${formatDb(band.gain)}dB`}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedBand && (
            <div className="eq-param-controls">
              <div className="eq-param-type-row">
                <span className="eq-sub-label">Band {selectedBandIdx + 1} Type</span>
                <div className="curve-switcher eq-type-switcher" role="group" aria-label="Filter type">
                  {FILTER_TYPES.map((ft) => (
                    <button
                      key={ft.value}
                      type="button"
                      className={`curve-pill ${selectedBand.type === ft.value ? 'active' : ''}`}
                      onClick={() => onChangeBand(selectedBandIdx, { type: ft.value })}
                    >
                      {ft.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="eq-param-sliders">
                <label className="eq-param-field">
                  <span className="eq-param-field-head">
                    <span>Freq (Hz)</span>
                    <input
                      type="number"
                      min={20}
                      max={20000}
                      value={Math.round(selectedBand.freq)}
                      onChange={(e) => onChangeBand(selectedBandIdx, { freq: clampFreq(Number(e.target.value)) })}
                      className="eq-num-input mono-num"
                      aria-label="Band frequency Hz"
                    />
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={1000}
                    step={1}
                    value={Math.round(freqToSlider(selectedBand.freq))}
                    onChange={(e) => onChangeBand(selectedBandIdx, { freq: sliderToFreq(Number(e.target.value)) })}
                    className="hw-slider"
                    aria-label="Band frequency slider"
                  />
                </label>

                <label className={`eq-param-field ${isPassFilter ? 'disabled' : ''}`}>
                  <span className="eq-param-field-head">
                    <span>Gain (dB)</span>
                    <span className="mono-num eq-param-val">
                      {isPassFilter ? 'N/A' : `${formatDb(selectedBand.gain)} dB`}
                    </span>
                  </span>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={0.5}
                    disabled={isPassFilter}
                    value={selectedBand.gain}
                    onChange={(e) => onChangeBand(selectedBandIdx, { gain: clampGain(Number(e.target.value)) })}
                    onDoubleClick={() => onChangeBand(selectedBandIdx, { gain: 0 })}
                    className="hw-slider"
                    aria-label="Band gain slider"
                  />
                </label>

                <label className="eq-param-field">
                  <span className="eq-param-field-head">
                    <span>Q</span>
                    <span className="mono-num eq-param-val">{selectedBand.q.toFixed(1)}</span>
                  </span>
                  <input
                    type="range"
                    min={0.2}
                    max={12}
                    step={0.1}
                    value={selectedBand.q}
                    onChange={(e) => onChangeBand(selectedBandIdx, { q: clampQ(Number(e.target.value)) })}
                    className="hw-slider"
                    aria-label="Band Q factor slider"
                  />
                </label>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
