import {
  DEFAULT_EQ_GAINS,
  EQ_FREQUENCIES,
  type CrossfadeCurve,
  type DeckId,
  type EngineSnapshot,
  type EqBand,
} from '../types/audio';
import { createDefaultEqBands, sanitizeEqBands } from '../utils/eq';

interface DeckNode {
  id: DeckId;
  audio: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  rgGain: GainNode | null;
  gain: GainNode | null;
  objectUrl: string | null;
  sourceUrl: string | null;
  pauseTimerId: number | null;
  trackId: string | null;
  loaded: boolean;
  leadInSeconds: number;
  trailOutSeconds: number;
  gainDb: number;
}

interface ActiveCrossfade {
  startCtxTime: number;
  duration: number;
  outgoingDeck: DeckId;
  incomingDeck: DeckId;
  outgoingTrackId: string | null;
  incomingTrackId: string | null;
  timerId: number | null;
}

export interface ResolvedTrackSource {
  trackId: string;
  file?: File;
  url?: string;
  durationHint: number;
  queueUid?: string;
  replayGainDb?: number | null;
  leadInSeconds?: number;
  trailOutSeconds?: number;
  isGaplessAlbum?: boolean;
}

export interface AudioEngineCallbacks {
  onSnapshot: (snapshot: EngineSnapshot) => void;
  onRequestNextTrack: (isAutoAdvance: boolean) => Promise<ResolvedTrackSource | null>;
  onAutoAdvanceCommitted: (trackId: string, queueUid?: string) => void;
  onTrackEndedNoNext: () => void;
  onError: (message: string) => void;
}

const CURVE_POINTS = 256;

function buildFadeCurves(curve: CrossfadeCurve): { fadeOut: Float32Array; fadeIn: Float32Array } {
  const fadeOut = new Float32Array(CURVE_POINTS);
  const fadeIn = new Float32Array(CURVE_POINTS);

  for (let i = 0; i < CURVE_POINTS; i++) {
    const t = i / (CURVE_POINTS - 1);
    if (curve === 'equal-power') {
      fadeOut[i] = Math.cos((t * Math.PI) / 2);
      fadeIn[i] = Math.sin((t * Math.PI) / 2);
    } else if (curve === 's-curve') {
      fadeOut[i] = 0.5 * (1 + Math.cos(t * Math.PI));
      fadeIn[i] = 0.5 * (1 - Math.cos(t * Math.PI));
    } else {
      fadeOut[i] = 1 - t;
      fadeIn[i] = t;
    }
  }

  return { fadeOut, fadeIn };
}

function perceptualVolume(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  return clamped === 0 ? 0 : Math.pow(clamped, 2.2);
}

function dbToLinear(db: number): number {
  const clamped = Math.max(-12, Math.min(6, db));
  return Math.min(1.5, Math.pow(10, clamped / 20));
}

function computeRms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    sum += buf[i] * buf[i];
  }
  const rms = Math.sqrt(sum / buf.length);
  return Math.min(1, Math.pow(rms * 2.2, 0.72));
}

const LPCM_WORKLET_CODE = `
class OndaLpcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = (options.processorOptions && options.processorOptions.targetRate) || 48000;
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.blockFrames = 1024;
    this.buf = new ArrayBuffer(this.blockFrames * 4);
    this.view = new DataView(this.buf);
    this.writeIdx = 0;
    this.prevL = 0;
    this.prevR = 0;
  }

  emitFrame(l, r) {
    const cl = l > 1 ? 1 : l < -1 ? -1 : l;
    const cr = r > 1 ? 1 : r < -1 ? -1 : r;
    const sl = cl < 0 ? Math.round(cl * 32768) : Math.round(cl * 32767);
    const sr = cr < 0 ? Math.round(cr * 32768) : Math.round(cr * 32767);
    const off = this.writeIdx * 4;
    this.view.setInt16(off, sl, false);
    this.view.setInt16(off + 2, sr, false);
    this.writeIdx++;
    if (this.writeIdx >= this.blockFrames) {
      const out = this.buf;
      this.port.postMessage(out, [out]);
      this.buf = new ArrayBuffer(this.blockFrames * 4);
      this.view = new DataView(this.buf);
      this.writeIdx = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const chL = input[0];
    const chR = input.length > 1 ? input[1] : chL;
    const len = chL.length;

    if (Math.abs(this.ratio - 1) < 0.0001) {
      for (let i = 0; i < len; i++) {
        this.emitFrame(chL[i], chR[i]);
      }
      return true;
    }

    let pos = this.phase;
    while (pos < len) {
      const idx0 = Math.floor(pos);
      const frac = pos - idx0;
      const l0 = idx0 < 0 ? this.prevL : chL[idx0];
      const r0 = idx0 < 0 ? this.prevR : chR[idx0];
      const l1 = idx0 + 1 < len ? chL[idx0 + 1] : chL[len - 1];
      const r1 = idx0 + 1 < len ? chR[idx0 + 1] : chR[len - 1];
      this.emitFrame(l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac);
      pos += this.ratio;
    }
    this.phase = pos - len;
    this.prevL = chL[len - 1];
    this.prevR = chR[len - 1];
    return true;
  }
}
registerProcessor('onda-lpcm-processor', OndaLpcmProcessor);
`;

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private preMasterBus: GainNode | null = null;
  private masterGain: GainNode | null = null;
  private eqPreamp: GainNode | null = null;
  private eqFilters: BiquadFilterNode[] = [];
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;
  private analyserMix: AnalyserNode | null = null;
  private analyserSinkGain: GainNode | null = null;
  private localCastMuted = false;
  private workletLoaded = false;
  private workletNode: AudioWorkletNode | null = null;
  private scriptFallbackNode: ScriptProcessorNode | null = null;
  private silentSinkGain: GainNode | null = null;
  private bufL = new Float32Array(512);
  private bufR = new Float32Array(512);

  private decks: Record<DeckId, DeckNode>;
  private activeDeckId: DeckId = 'A';
  private isPlaying = false;
  private isLoading = false;
  private volume = 0.85;
  private muted = false;
  private crossfadeEnabled = true;
  private crossfadeDuration = 4.0;
  private crossfadeCurve: CrossfadeCurve = 'equal-power';
  private repeatOne = false;
  private silenceAwareCrossfade = true;
  private autoGaplessAlbum = true;
  private replayGainEnabled = false;
  private eqEnabled = false;
  private eqGains: number[] = [...DEFAULT_EQ_GAINS];
  private eqBands: EqBand[] = createDefaultEqBands();
  private eqPreampDb = 0;
  private eqAutoPreamp = true;
  private eqEffectivePreampDb = 0;
  private offlineResponseCtx: OfflineAudioContext | null = null;
  private outputDeviceId = '';

  private activeCrossfade: ActiveCrossfade | null = null;
  private preloadedNext: ResolvedTrackSource | null = null;
  private preloadInFlight = false;
  private preloadEpoch = 0;
  private playEpoch = 0;
  private activeTransitionEpoch: number | null = null;
  private activeWaitAbort: (() => void) | null = null;
  private lastPreloadCheckForTrackId: string | null = null;
  private autoCrossfadeArmed = false;

  private get transitionInFlight(): boolean {
    return this.activeTransitionEpoch !== null;
  }

  private bumpPlayEpoch(): number {
    this.playEpoch += 1;
    if (this.activeWaitAbort) {
      const abort = this.activeWaitAbort;
      this.activeWaitAbort = null;
      abort();
    }
    return this.playEpoch;
  }

  private clearDeckPauseTimer(deck: DeckNode): void {
    if (deck.pauseTimerId !== null) {
      clearTimeout(deck.pauseTimerId);
      deck.pauseTimerId = null;
    }
  }

  private isRemoteStreamUrl(url?: string | null): boolean {
    if (!url) return false;
    if (url.includes('/api/library/')) return false;
    return (
      url.includes('/api/tidal/play/') ||
      url.includes('/api/tidal/stream') ||
      /^https?:\/\//i.test(url)
    );
  }

  private withStreamRefresh(url: string): string {
    try {
      const parsed = new URL(url, window.location.origin);
      parsed.searchParams.set('refresh', '1');
      parsed.searchParams.set('_t', String(Date.now()));
      if (/^https?:\/\//i.test(url)) {
        return parsed.toString();
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      const sep = url.includes('?') ? '&' : '?';
      return `${url}${sep}refresh=1&_t=${Date.now()}`;
    }
  }

  private rafId: number | null = null;
  private monitorIntervalId: number | null = null;
  private lastEmitTime = 0;
  private smoothVuL = 0;
  private smoothVuR = 0;
  private callbacks: AudioEngineCallbacks;

  constructor(callbacks: AudioEngineCallbacks) {
    this.callbacks = callbacks;
    this.decks = {
      A: this.createDeckNode('A'),
      B: this.createDeckNode('B'),
    };
    this.startLoop();
  }

  private createDeckNode(id: DeckId): DeckNode {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.crossOrigin = 'anonymous';
    audio.preservesPitch = true;

    audio.addEventListener('ended', () => {
      if (this.activeDeckId === id && !this.activeCrossfade) {
        this.handleActiveDeckEnded();
      }
    });

    audio.addEventListener('error', () => {
      if (
        this.activeDeckId === id &&
        audio.src &&
        !this.isLoading &&
        !this.transitionInFlight &&
        this.isPlaying
      ) {
        this.callbacks.onError('Could not decode this audio file with the browser audio engine.');
        this.isPlaying = false;
        this.isLoading = false;
        this.emitSnapshot(true);
      }
    });

    return {
      id,
      audio,
      source: null,
      rgGain: null,
      gain: null,
      objectUrl: null,
      sourceUrl: null,
      pauseTimerId: null,
      trackId: null,
      loaded: false,
      leadInSeconds: 0,
      trailOutSeconds: 0,
      gainDb: 0,
    };
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'playback' });

      if (this.outputDeviceId && typeof this.ctx.setSinkId === 'function') {
        void this.ctx.setSinkId(this.outputDeviceId).catch(() => {
          // Fallback to default output device
        });
      }

      // Strictly bit-transparent 32-bit float PCM routing by default:
      // DeckA -> rgGainA -> deckAGain \
      //                                 -> preMasterBus -> masterGain -> destination (NO compressor, NO limiter)
      // DeckB -> rgGainB -> deckBGain /
      // When EQ is explicitly enabled, deck gains route through eqPreamp -> 10 BiquadFilters -> preMasterBus.
      // Passive metering & live UPnP LPCM tap branch off preMasterBus so VU/spectrum stay live when casting.
      this.preMasterBus = this.ctx.createGain();
      this.preMasterBus.gain.value = 1;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted || this.localCastMuted ? 0 : perceptualVolume(this.volume);
      this.preMasterBus.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);

      this.eqPreamp = this.ctx.createGain();
      this.eqPreamp.gain.value = 1;
      this.eqFilters = this.eqBands.map((band) => {
        const filter = this.ctx!.createBiquadFilter();
        filter.type = band.type;
        filter.frequency.value = band.freq;
        filter.Q.value = band.q;
        filter.gain.value = band.type === 'lowpass' || band.type === 'highpass' ? 0 : band.gain;
        return filter;
      });
      this.eqPreamp.connect(this.eqFilters[0]);
      for (let i = 0; i < this.eqFilters.length - 1; i++) {
        this.eqFilters[i].connect(this.eqFilters[i + 1]);
      }
      this.eqFilters[this.eqFilters.length - 1].connect(this.preMasterBus);

      const splitter = this.ctx.createChannelSplitter(2);
      this.analyserL = this.ctx.createAnalyser();
      this.analyserR = this.ctx.createAnalyser();
      this.analyserL.fftSize = 1024;
      this.analyserR.fftSize = 1024;
      this.analyserL.smoothingTimeConstant = 0.65;
      this.analyserR.smoothingTimeConstant = 0.65;

      this.analyserMix = this.ctx.createAnalyser();
      this.analyserMix.fftSize = 2048;
      this.analyserMix.smoothingTimeConstant = 0.72;
      this.analyserMix.minDecibels = -92;
      this.analyserMix.maxDecibels = -12;

      // Zero-gain sink guarantees Chromium's audio thread actively pulls all
      // analyser branches without adding anything to the audible output.
      this.analyserSinkGain = this.ctx.createGain();
      this.analyserSinkGain.gain.value = 0;
      this.analyserSinkGain.connect(this.ctx.destination);

      this.preMasterBus.connect(splitter);
      splitter.connect(this.analyserL, 0);
      splitter.connect(this.analyserR, 1);
      this.analyserL.connect(this.analyserSinkGain);
      this.analyserR.connect(this.analyserSinkGain);

      this.preMasterBus.connect(this.analyserMix);
      this.analyserMix.connect(this.analyserSinkGain);

      // Attach each HTMLAudioElement to a MediaElementAudioSourceNode EXACTLY ONCE.
      for (const id of ['A', 'B'] as DeckId[]) {
        const deck = this.decks[id];
        deck.source = this.ctx.createMediaElementSource(deck.audio);
        deck.rgGain = this.ctx.createGain();
        deck.rgGain.gain.value = this.replayGainEnabled ? dbToLinear(deck.gainDb) : 1;
        deck.gain = this.ctx.createGain();
        deck.gain.gain.value = id === this.activeDeckId ? 1 : 0;
        deck.source.connect(deck.rgGain);
        deck.rgGain.connect(deck.gain);
      }

      this.rewireSignalChain();
      this.applyEqValues();
    }

    return this.ctx;
  }

  private rewireSignalChain(): void {
    if (!this.ctx || !this.preMasterBus || !this.eqPreamp) return;
    for (const id of ['A', 'B'] as DeckId[]) {
      const g = this.decks[id].gain;
      if (!g) continue;
      try {
        g.disconnect();
      } catch {
        // ignore if already disconnected
      }
      if (this.eqEnabled) {
        g.connect(this.eqPreamp);
      } else {
        g.connect(this.preMasterBus);
      }
    }
  }

  public getEqFrequencyResponse(freqHz: Float32Array<ArrayBuffer>): {
    filterDb: Float32Array;
    totalDb: Float32Array;
    effectivePreampDb: number;
  } | null {
    const n = freqHz.length;
    if (n === 0) return null;

    // Build accurate nodes from current eqBands (avoiding stale async target ramp)
    let ctx: BaseAudioContext | null = this.offlineResponseCtx;
    if (!ctx && typeof OfflineAudioContext !== 'undefined') {
      this.offlineResponseCtx = new OfflineAudioContext(1, 1, 48000);
      ctx = this.offlineResponseCtx;
    }
    if (!ctx) return null;

    const combinedMag = new Float32Array(n);
    combinedMag.fill(1);
    const mag = new Float32Array(n);
    const phase = new Float32Array(n);

    for (const band of this.eqBands) {
      const f = ctx.createBiquadFilter();
      f.type = band.type;
      f.frequency.value = band.freq;
      f.Q.value = band.q;
      f.gain.value = band.type === 'lowpass' || band.type === 'highpass' ? 0 : band.gain;
      f.getFrequencyResponse(freqHz, mag, phase);
      for (let i = 0; i < n; i++) {
        combinedMag[i] *= mag[i];
      }
    }

    const filterDb = new Float32Array(n);
    let maxDb = 0;
    for (let i = 0; i < n; i++) {
      const db = 20 * Math.log10(Math.max(1e-6, combinedMag[i]));
      filterDb[i] = db;
      if (db > maxDb) maxDb = db;
    }

    const manual = Math.max(-12, Math.min(12, this.eqPreampDb));
    const effectivePreampDb = this.eqAutoPreamp
      ? Math.max(-24, Math.min(12, Number((manual - Math.max(0, maxDb)).toFixed(2))))
      : manual;

    const totalDb = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      totalDb[i] = filterDb[i] + effectivePreampDb;
    }

    return { filterDb, totalDb, effectivePreampDb };
  }

  private applyEqValues(): void {
    const manual = Math.max(-12, Math.min(12, this.eqPreampDb));
    if (this.ctx && this.eqFilters.length > 0) {
      const now = this.ctx.currentTime;
      for (let i = 0; i < this.eqFilters.length; i++) {
        const band = this.eqBands[i];
        if (!band) continue;
        const filter = this.eqFilters[i];
        filter.type = band.type;
        filter.frequency.setTargetAtTime(band.freq, now, 0.015);
        filter.Q.setTargetAtTime(band.q, now, 0.015);
        const effGain = band.type === 'lowpass' || band.type === 'highpass' ? 0 : band.gain;
        filter.gain.setTargetAtTime(effGain, now, 0.015);
      }
    }

    // Compute exact combined peak boost using BiquadFilterNode.getFrequencyResponse
    const n = 64;
    const freqs = new Float32Array(new ArrayBuffer(n * 4));
    const minLog = Math.log10(20);
    const maxLog = Math.log10(20000);
    for (let i = 0; i < n; i++) {
      freqs[i] = Math.pow(10, minLog + ((maxLog - minLog) * i) / (n - 1));
    }
    const resp = this.getEqFrequencyResponse(freqs);
    if (resp) {
      this.eqEffectivePreampDb = resp.effectivePreampDb;
    } else {
      const peakBoostDb = Math.max(0, ...this.eqBands.map((b) => (b.type === 'lowpass' || b.type === 'highpass' ? 0 : b.gain)));
      this.eqEffectivePreampDb = this.eqAutoPreamp
        ? Math.max(-24, Math.min(12, Number((manual - peakBoostDb).toFixed(2))))
        : manual;
    }

    if (this.ctx && this.eqPreamp) {
      const now = this.ctx.currentTime;
      this.eqPreamp.gain.setTargetAtTime(dbToLinear(this.eqEffectivePreampDb), now, 0.015);
    }
  }

  private applyReplayGain(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (const id of ['A', 'B'] as DeckId[]) {
      const deck = this.decks[id];
      if (!deck.rgGain) continue;
      const target = this.replayGainEnabled ? dbToLinear(deck.gainDb) : 1;
      deck.rgGain.gain.setTargetAtTime(target, now, 0.02);
    }
  }

  private async resumeContext(): Promise<AudioContext> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx;
  }

  private getStandbyDeckId(activeId: DeckId = this.activeDeckId): DeckId {
    return activeId === 'A' ? 'B' : 'A';
  }

  private revokeDeckUrl(deck: DeckNode): void {
    if (deck.objectUrl) {
      URL.revokeObjectURL(deck.objectUrl);
      deck.objectUrl = null;
    }
  }

  private loadFileIntoDeck(
    deck: DeckNode,
    source: ResolvedTrackSource,
    overrideUrl?: string
  ): void {
    this.clearDeckPauseTimer(deck);
    deck.audio.pause();
    this.revokeDeckUrl(deck);
    let srcUrl = '';
    if (overrideUrl) {
      deck.objectUrl = null;
      deck.sourceUrl = source.file ? null : (source.url || overrideUrl);
      srcUrl = overrideUrl;
    } else if (source.file) {
      srcUrl = URL.createObjectURL(source.file);
      deck.objectUrl = srcUrl;
      deck.sourceUrl = null;
    } else if (source.url) {
      deck.objectUrl = null;
      deck.sourceUrl = source.url;
      srcUrl = source.url;
    } else {
      deck.objectUrl = null;
      deck.sourceUrl = null;
      this.callbacks.onError('Missing audio source for playback.');
      return;
    }
    deck.trackId = source.trackId;
    deck.loaded = false;
    deck.leadInSeconds = source.leadInSeconds ?? 0;
    deck.trailOutSeconds = source.trailOutSeconds ?? 0;
    deck.gainDb = typeof source.replayGainDb === 'number' ? source.replayGainDb : 0;
    if (this.ctx && deck.rgGain) {
      deck.rgGain.gain.setValueAtTime(
        this.replayGainEnabled ? dbToLinear(deck.gainDb) : 1,
        this.ctx.currentTime
      );
    }
    deck.audio.src = srcUrl;
    deck.audio.load();
  }

  private waitForCanPlay(
    audio: HTMLAudioElement,
    timeoutMs = 4500,
    isStale?: () => boolean
  ): Promise<'ready' | 'error' | 'timeout' | 'aborted'> {
    if (isStale?.()) {
      return Promise.resolve('aborted');
    }
    if (audio.readyState >= 2 && !audio.error) {
      return Promise.resolve('ready');
    }
    if (audio.error) {
      return Promise.resolve('error');
    }
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: 'ready' | 'error' | 'timeout' | 'aborted') => {
        if (settled) return;
        settled = true;
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('loadeddata', onReady);
        audio.removeEventListener('error', onError);
        clearTimeout(timer);
        if (this.activeWaitAbort === onAbort) {
          this.activeWaitAbort = null;
        }
        resolve(result);
      };
      const onReady = () => settle(isStale?.() ? 'aborted' : 'ready');
      const onError = () => settle(isStale?.() ? 'aborted' : 'error');
      const onAbort = () => settle('aborted');
      const timer = window.setTimeout(
        () => settle(isStale?.() ? 'aborted' : 'timeout'),
        timeoutMs
      );
      this.activeWaitAbort = onAbort;
      audio.addEventListener('canplay', onReady);
      audio.addEventListener('loadeddata', onReady);
      audio.addEventListener('error', onError);
    });
  }

  public configure(opts: {
    volume?: number;
    muted?: boolean;
    crossfadeEnabled?: boolean;
    crossfadeDuration?: number;
    crossfadeCurve?: CrossfadeCurve;
    repeatOne?: boolean;
    silenceAwareCrossfade?: boolean;
    autoGaplessAlbum?: boolean;
    replayGainEnabled?: boolean;
    eqEnabled?: boolean;
    eqGains?: number[];
    eqBands?: EqBand[];
    eqPreampDb?: number;
    eqAutoPreamp?: boolean;
  }): void {
    if (opts.volume !== undefined) {
      this.volume = Math.max(0, Math.min(1, opts.volume));
      this.applyMasterGain();
    }
    if (opts.muted !== undefined) {
      this.muted = opts.muted;
      this.applyMasterGain();
    }
    if (opts.crossfadeEnabled !== undefined) {
      this.crossfadeEnabled = opts.crossfadeEnabled;
      if (!this.crossfadeEnabled) {
        this.autoCrossfadeArmed = false;
      }
    }
    if (opts.crossfadeDuration !== undefined) {
      this.crossfadeDuration = Math.max(0.5, Math.min(12, opts.crossfadeDuration));
    }
    if (opts.crossfadeCurve !== undefined) {
      this.crossfadeCurve = opts.crossfadeCurve;
    }
    if (opts.repeatOne !== undefined) {
      this.repeatOne = opts.repeatOne;
    }
    if (opts.silenceAwareCrossfade !== undefined) {
      this.silenceAwareCrossfade = opts.silenceAwareCrossfade;
    }
    if (opts.autoGaplessAlbum !== undefined) {
      this.autoGaplessAlbum = opts.autoGaplessAlbum;
    }
    if (opts.replayGainEnabled !== undefined) {
      this.replayGainEnabled = opts.replayGainEnabled;
      this.applyReplayGain();
    }
    let eqDirty = false;
    if (opts.eqBands !== undefined) {
      this.eqBands = sanitizeEqBands(opts.eqBands, this.eqGains);
      this.eqGains = this.eqBands.map((b) => b.gain);
      eqDirty = true;
    } else if (opts.eqGains !== undefined) {
      this.eqGains = opts.eqGains.slice(0, EQ_FREQUENCIES.length);
      this.eqBands = this.eqBands.map((band, idx) => ({
        ...band,
        gain: Math.max(-12, Math.min(12, this.eqGains[idx] ?? 0)),
      }));
      eqDirty = true;
    }
    if (opts.eqPreampDb !== undefined) {
      this.eqPreampDb = Math.max(-12, Math.min(12, opts.eqPreampDb));
      eqDirty = true;
    }
    if (opts.eqAutoPreamp !== undefined) {
      this.eqAutoPreamp = Boolean(opts.eqAutoPreamp);
      eqDirty = true;
    }
    if (eqDirty) {
      this.applyEqValues();
    }
    if (opts.eqEnabled !== undefined && opts.eqEnabled !== this.eqEnabled) {
      this.eqEnabled = opts.eqEnabled;
      this.rewireSignalChain();
    }
    this.emitSnapshot(true);
  }

  public async setOutputDevice(deviceId: string): Promise<boolean> {
    this.outputDeviceId = deviceId;
    const ctx = this.ensureContext();
    if (typeof ctx.setSinkId !== 'function') {
      return false;
    }
    try {
      await ctx.setSinkId(deviceId);
      this.emitSnapshot(true);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read passive side-branch time-domain & FFT frequency data for visualizers.
   * Never touches the audio output path.
   */
  public readVisualizerData(
    timeDomain: Uint8Array<ArrayBuffer>,
    frequency: Uint8Array<ArrayBuffer>
  ): boolean {
    const analyser = this.analyserMix || this.analyserL;
    if (!analyser) return false;
    const activeDeck = this.decks[this.activeDeckId];
    const playing =
      this.isPlaying ||
      Boolean(this.activeCrossfade) ||
      (!activeDeck.audio.paused && !activeDeck.audio.ended);
    if (playing && this.ctx?.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    analyser.getByteTimeDomainData(timeDomain);
    analyser.getByteFrequencyData(frequency);
    return playing;
  }

  /**
   * Cancels all scheduled automation (including any active setValueCurveAtTime that
   * started before `now`) and anchors the gain at its current value to prevent
   * Chromium NotSupportedError when overlapping curves.
   */
  private clearAndAnchorGain(param: AudioParam, now: number, explicitValue?: number): number {
    const current = explicitValue !== undefined ? explicitValue : param.value;
    param.cancelScheduledValues(0);
    param.setValueAtTime(current, now);
    return current;
  }

  public updateTrackAnalysis(
    trackId: string,
    leadInSeconds: number,
    trailOutSeconds: number,
    gainDb: number | null
  ): void {
    for (const id of ['A', 'B'] as DeckId[]) {
      const deck = this.decks[id];
      if (deck.trackId !== trackId) continue;
      deck.leadInSeconds = leadInSeconds;
      deck.trailOutSeconds = trailOutSeconds;
      if (typeof gainDb === 'number' && Number.isFinite(gainDb)) {
        deck.gainDb = gainDb;
        if (this.ctx && deck.rgGain) {
          const target = this.replayGainEnabled ? dbToLinear(deck.gainDb) : 1;
          deck.rgGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
        }
      }
    }
  }

  public invalidatePreload(): void {
    this.preloadEpoch += 1;
    this.preloadedNext = null;
    this.lastPreloadCheckForTrackId = null;
    this.autoCrossfadeArmed = false;
  }

  public async setLiveCastOutput(
    enabled: boolean,
    onPcmChunk?: (chunk: ArrayBuffer, sampleRate: number) => void
  ): Promise<number> {
    if (!enabled) {
      this.localCastMuted = false;
      if (this.workletNode) {
        try {
          this.workletNode.port.onmessage = null;
          this.workletNode.disconnect();
        } catch {
          // ignore
        }
        this.workletNode = null;
      }
      if (this.scriptFallbackNode) {
        try {
          this.scriptFallbackNode.onaudioprocess = null;
          this.scriptFallbackNode.disconnect();
        } catch {
          // ignore
        }
        this.scriptFallbackNode = null;
      }
      if (this.silentSinkGain) {
        try {
          this.silentSinkGain.disconnect();
        } catch {
          // ignore
        }
        this.silentSinkGain = null;
      }
      this.applyMasterGain();
      return 0;
    }

    const ctx = await this.resumeContext();
    if (!this.preMasterBus) return 48000;

    // Clean up any existing tap before attaching a new one
    await this.setLiveCastOutput(false);

    const targetRate = ctx.sampleRate === 44100 ? 44100 : 48000;
    this.silentSinkGain = ctx.createGain();
    this.silentSinkGain.gain.value = 0;
    this.silentSinkGain.connect(ctx.destination);

    let usedWorklet = false;
    if (ctx.audioWorklet) {
      try {
        if (!this.workletLoaded) {
          const blob = new Blob([LPCM_WORKLET_CODE], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          try {
            await ctx.audioWorklet.addModule(url);
            this.workletLoaded = true;
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        const node = new AudioWorkletNode(ctx, 'onda-lpcm-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: { targetRate },
        });
        node.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
          if (onPcmChunk && ev.data instanceof ArrayBuffer) {
            onPcmChunk(ev.data, targetRate);
          }
        };
        this.preMasterBus.connect(node);
        node.connect(this.silentSinkGain);
        this.workletNode = node;
        usedWorklet = true;
      } catch {
        usedWorklet = false;
      }
    }

    if (!usedWorklet) {
      const sp = ctx.createScriptProcessor(2048, 2, 2);
      const ratio = ctx.sampleRate / targetRate;
      sp.onaudioprocess = (ev) => {
        if (!onPcmChunk) return;
        const chL = ev.inputBuffer.getChannelData(0);
        const chR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : chL;
        const outFrames = Math.floor(chL.length / ratio);
        const buf = new ArrayBuffer(outFrames * 4);
        const view = new DataView(buf);
        for (let i = 0; i < outFrames; i++) {
          const idx = Math.min(chL.length - 1, Math.floor(i * ratio));
          const l = Math.max(-1, Math.min(1, chL[idx]));
          const r = Math.max(-1, Math.min(1, chR[idx]));
          view.setInt16(i * 4, l < 0 ? Math.round(l * 32768) : Math.round(l * 32767), false);
          view.setInt16(i * 4 + 2, r < 0 ? Math.round(r * 32768) : Math.round(r * 32767), false);
        }
        onPcmChunk(buf, targetRate);
      };
      this.preMasterBus.connect(sp);
      sp.connect(this.silentSinkGain);
      this.scriptFallbackNode = sp;
    }

    this.localCastMuted = true;
    this.applyMasterGain();
    return targetRate;
  }

  private applyMasterGain(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const target = this.muted || this.localCastMuted ? 0 : perceptualVolume(this.volume);
    this.clearAndAnchorGain(this.masterGain.gain, now);
    this.masterGain.gain.linearRampToValueAtTime(target, now + 0.02);
  }

  private cancelCrossfade(settleToIncoming = false): void {
    if (!this.activeCrossfade) return;
    const xf = this.activeCrossfade;
    if (xf.timerId !== null) {
      clearTimeout(xf.timerId);
    }
    this.activeCrossfade = null;

    if (this.ctx) {
      const now = this.ctx.currentTime;
      const outDeck = this.decks[xf.outgoingDeck];
      const inDeck = this.decks[xf.incomingDeck];

      if (outDeck.gain) {
        this.clearAndAnchorGain(outDeck.gain.gain, now);
        outDeck.gain.gain.linearRampToValueAtTime(0, now + 0.12);
      }
      if (inDeck.gain && settleToIncoming) {
        this.clearAndAnchorGain(inDeck.gain.gain, now);
        inDeck.gain.gain.linearRampToValueAtTime(1, now + 0.08);
      }

      this.clearDeckPauseTimer(outDeck);
      const timerId = window.setTimeout(() => {
        if (
          outDeck.pauseTimerId === timerId &&
          !this.activeCrossfade &&
          this.activeDeckId !== outDeck.id
        ) {
          outDeck.pauseTimerId = null;
          outDeck.audio.pause();
          outDeck.audio.currentTime = 0;
        }
      }, 140);
      outDeck.pauseTimerId = timerId;
    }
  }

  public async playTrack(source: ResolvedTrackSource, allowCrossfade = true): Promise<void> {
    const epoch = this.bumpPlayEpoch();
    const ctx = await this.resumeContext();
    if (epoch !== this.playEpoch) return;

    const activeDeck = this.decks[this.activeDeckId];

    const shouldCrossfade =
      allowCrossfade &&
      this.crossfadeEnabled &&
      this.isPlaying &&
      activeDeck.trackId !== null &&
      activeDeck.trackId !== source.trackId &&
      !activeDeck.audio.paused;

    if (shouldCrossfade) {
      const manualDuration = Math.min(this.crossfadeDuration, 2.0);
      await this.startCrossfadeTo(source, manualDuration, false, false, epoch);
      return;
    }

    // Immediate clean start / switch
    this.cancelCrossfade(false);
    this.clearDeckPauseTimer(this.decks.A);
    this.clearDeckPauseTimer(this.decks.B);
    this.invalidatePreload();
    this.isLoading = true;
    this.emitSnapshot(true);

    const standbyDeck = this.decks[this.getStandbyDeckId()];
    standbyDeck.audio.pause();
    standbyDeck.audio.currentTime = 0;
    if (standbyDeck.gain) {
      const now = ctx.currentTime;
      this.clearAndAnchorGain(standbyDeck.gain.gain, now, 0);
    }

    const isRemote = this.isRemoteStreamUrl(source.url);
    const timeoutMs = isRemote ? 12000 : 4500;
    let retriedStream = false;

    this.loadFileIntoDeck(activeDeck, source);
    let readyState = await this.waitForCanPlay(
      activeDeck.audio,
      timeoutMs,
      () => epoch !== this.playEpoch
    );
    if (readyState === 'aborted' || epoch !== this.playEpoch) return;

    if (readyState !== 'ready' && isRemote && source.url) {
      retriedStream = true;
      this.loadFileIntoDeck(activeDeck, source, this.withStreamRefresh(source.url));
      readyState = await this.waitForCanPlay(
        activeDeck.audio,
        timeoutMs,
        () => epoch !== this.playEpoch
      );
      if (readyState === 'aborted' || epoch !== this.playEpoch) return;
    }

    activeDeck.loaded = true;
    try {
      activeDeck.audio.currentTime = 0;
    } catch {
      // ignore if stream metadata not yet seekable
    }

    if (activeDeck.gain) {
      const now = ctx.currentTime;
      this.clearAndAnchorGain(activeDeck.gain.gain, now, 0);
      activeDeck.gain.gain.linearRampToValueAtTime(1, now + 0.015);
    }

    try {
      this.clearDeckPauseTimer(activeDeck);
      await activeDeck.audio.play();
      if (epoch !== this.playEpoch) return;
      this.isPlaying = true;
    } catch (err) {
      if (epoch !== this.playEpoch) return;
      const errName = (err as { name?: string } | null)?.name;
      if (!retriedStream && isRemote && source.url) {
        this.loadFileIntoDeck(activeDeck, source, this.withStreamRefresh(source.url));
        const retryReady = await this.waitForCanPlay(
          activeDeck.audio,
          timeoutMs,
          () => epoch !== this.playEpoch
        );
        if (retryReady === 'aborted' || epoch !== this.playEpoch) return;
        try {
          this.clearDeckPauseTimer(activeDeck);
          await activeDeck.audio.play();
          if (epoch !== this.playEpoch) return;
          this.isPlaying = true;
          return;
        } catch (retryErr) {
          if (epoch !== this.playEpoch) return;
          const retryName = (retryErr as { name?: string } | null)?.name;
          if (retryName === 'AbortError' && epoch !== this.playEpoch) return;
        }
      }
      if (errName === 'AbortError' && epoch !== this.playEpoch) return;
      this.isPlaying = false;
      this.callbacks.onError(
        isRemote
          ? 'Could not start stream. Please try again.'
          : 'Playback was blocked. Click Play again to start audio.'
      );
    } finally {
      if (epoch === this.playEpoch) {
        this.isLoading = false;
        this.emitSnapshot(true);
      }
    }
  }

  public async togglePlay(): Promise<void> {
    const activeDeck = this.decks[this.activeDeckId];
    if (!activeDeck.trackId) return;

    if (this.isPlaying) {
      await this.pause();
    } else {
      await this.resume();
    }
  }

  public async pause(): Promise<void> {
    if (!this.isPlaying) return;
    const ctx = this.ensureContext();
    const now = ctx.currentTime;

    if (this.masterGain) {
      this.clearAndAnchorGain(this.masterGain.gain, now);
      this.masterGain.gain.linearRampToValueAtTime(0, now + 0.015);
    }

    window.setTimeout(() => {
      this.decks.A.audio.pause();
      this.decks.B.audio.pause();
      this.isPlaying = false;
      this.emitSnapshot(true);
    }, 18);
  }

  public async resume(): Promise<void> {
    const activeDeck = this.decks[this.activeDeckId];
    if (!activeDeck.trackId) return;
    const epoch = this.bumpPlayEpoch();
    const ctx = await this.resumeContext();
    if (epoch !== this.playEpoch) return;
    const now = ctx.currentTime;
    const isRemote = this.isRemoteStreamUrl(activeDeck.sourceUrl);

    const recoverRemoteStream = async (): Promise<boolean> => {
      if (!isRemote || !activeDeck.sourceUrl) return false;
      const resumeAt = Number.isFinite(activeDeck.audio.currentTime)
        ? activeDeck.audio.currentTime
        : 0;
      this.isLoading = true;
      this.emitSnapshot(true);
      try {
        this.clearDeckPauseTimer(activeDeck);
        activeDeck.audio.src = this.withStreamRefresh(activeDeck.sourceUrl);
        activeDeck.audio.load();
        const ready = await this.waitForCanPlay(
          activeDeck.audio,
          12000,
          () => epoch !== this.playEpoch
        );
        if (ready !== 'ready' || epoch !== this.playEpoch) return false;
        const dur = Number.isFinite(activeDeck.audio.duration) ? activeDeck.audio.duration : 0;
        if (resumeAt > 0.25 && (dur <= 0 || resumeAt < dur - 0.5)) {
          try {
            activeDeck.audio.currentTime = resumeAt;
          } catch {
            // ignore seek failure on non-seekable stream
          }
        }
        await activeDeck.audio.play();
        return epoch === this.playEpoch;
      } catch {
        return false;
      } finally {
        if (epoch === this.playEpoch) {
          this.isLoading = false;
        }
      }
    };

    try {
      if (activeDeck.audio.error && isRemote) {
        const ok = await recoverRemoteStream();
        if (epoch !== this.playEpoch) return;
        this.isPlaying = ok;
        if (!ok) {
          this.callbacks.onError('Could not resume stream after inactivity. Please try again.');
        }
      } else {
        this.clearDeckPauseTimer(activeDeck);
        await activeDeck.audio.play();
        if (epoch !== this.playEpoch) return;
        this.isPlaying = true;
      }

      if (this.isPlaying) {
        if (this.activeCrossfade) {
          const other = this.decks[this.getStandbyDeckId()];
          if (other.trackId) {
            void other.audio.play().catch(() => {});
          }
        }
        if (this.masterGain) {
          const target = this.muted || this.localCastMuted ? 0 : perceptualVolume(this.volume);
          const t = this.ctx ? this.ctx.currentTime : now;
          this.clearAndAnchorGain(this.masterGain.gain, t, 0);
          this.masterGain.gain.linearRampToValueAtTime(target, t + 0.015);
        }
      }
    } catch {
      if (epoch !== this.playEpoch) return;
      if (isRemote) {
        const ok = await recoverRemoteStream();
        if (epoch !== this.playEpoch) return;
        this.isPlaying = ok;
        if (ok && this.masterGain) {
          const target = this.muted || this.localCastMuted ? 0 : perceptualVolume(this.volume);
          const t = this.ctx ? this.ctx.currentTime : now;
          this.clearAndAnchorGain(this.masterGain.gain, t, 0);
          this.masterGain.gain.linearRampToValueAtTime(target, t + 0.015);
        } else if (!ok) {
          this.callbacks.onError('Could not resume stream after inactivity. Please try again.');
        }
      } else {
        this.isPlaying = false;
      }
    }
    if (epoch === this.playEpoch) {
      this.emitSnapshot(true);
    }
  }

  public stop(): void {
    this.bumpPlayEpoch();
    this.cancelCrossfade(false);
    this.clearDeckPauseTimer(this.decks.A);
    this.clearDeckPauseTimer(this.decks.B);
    this.invalidatePreload();
    this.decks.A.audio.pause();
    this.decks.B.audio.pause();
    this.decks.A.audio.currentTime = 0;
    this.decks.B.audio.currentTime = 0;
    this.isPlaying = false;
    this.isLoading = false;
    this.emitSnapshot(true);
  }

  public seek(targetSeconds: number): void {
    const activeDeck = this.decks[this.activeDeckId];
    if (!activeDeck.trackId) return;
    const dur = Number.isFinite(activeDeck.audio.duration) ? activeDeck.audio.duration : 0;
    const clamped = Math.max(0, Math.min(dur || targetSeconds, targetSeconds));

    if (this.activeCrossfade) {
      this.cancelCrossfade(true);
    }

    if (this.ctx && activeDeck.gain && this.isPlaying) {
      const now = this.ctx.currentTime;
      this.clearAndAnchorGain(activeDeck.gain.gain, now);
      activeDeck.gain.gain.linearRampToValueAtTime(0, now + 0.01);
      window.setTimeout(() => {
        activeDeck.audio.currentTime = clamped;
        if (this.ctx && activeDeck.gain) {
          const t = this.ctx.currentTime;
          this.clearAndAnchorGain(activeDeck.gain.gain, t, 0);
          activeDeck.gain.gain.linearRampToValueAtTime(1, t + 0.012);
        }
        this.emitSnapshot(true);
      }, 12);
    } else {
      activeDeck.audio.currentTime = clamped;
      this.emitSnapshot(true);
    }

    this.autoCrossfadeArmed = false;
  }

  private async startCrossfadeTo(
    source: ResolvedTrackSource,
    requestedDuration: number,
    isAuto: boolean,
    isGapless = false,
    manualEpoch?: number
  ): Promise<void> {
    if (isAuto && this.transitionInFlight) return;
    const epoch = manualEpoch ?? this.bumpPlayEpoch();
    this.activeTransitionEpoch = epoch;

    try {
      const ctx = await this.resumeContext();
      if (epoch !== this.playEpoch) return;

      if (this.activeCrossfade) {
        this.cancelCrossfade(true);
      }

      const outgoingId = this.activeDeckId;
      const incomingId = this.getStandbyDeckId(outgoingId);
      const outgoingDeck = this.decks[outgoingId];
      const incomingDeck = this.decks[incomingId];
      const outgoingTrackIdBefore = outgoingDeck.trackId;
      const isRemote = this.isRemoteStreamUrl(source.url);
      const timeoutMs = isRemote ? 12000 : 4500;
      let retriedStream = false;

      this.clearDeckPauseTimer(incomingDeck);

      if (
        incomingDeck.trackId !== source.trackId ||
        !incomingDeck.audio.src ||
        incomingDeck.audio.error !== null ||
        (isRemote && incomingDeck.audio.readyState < 2)
      ) {
        this.loadFileIntoDeck(incomingDeck, source);
      }

      // ALWAYS ensure standby deck has buffered enough frames before attempting play()
      if (incomingDeck.audio.readyState < 2 || incomingDeck.audio.error !== null) {
        const ready = await this.waitForCanPlay(
          incomingDeck.audio,
          timeoutMs,
          () => epoch !== this.playEpoch
        );
        if (ready === 'aborted' || epoch !== this.playEpoch) return;

        if (ready !== 'ready' && isRemote && source.url) {
          retriedStream = true;
          this.loadFileIntoDeck(incomingDeck, source, this.withStreamRefresh(source.url));
          const retryReady = await this.waitForCanPlay(
            incomingDeck.audio,
            timeoutMs,
            () => epoch !== this.playEpoch
          );
          if (retryReady === 'aborted' || epoch !== this.playEpoch) return;
        }
      }
      incomingDeck.loaded = true;

      if (
        epoch !== this.playEpoch ||
        this.activeDeckId !== outgoingId ||
        outgoingDeck.trackId !== outgoingTrackIdBefore ||
        !this.isPlaying
      ) {
        return;
      }

      const tryPlayIncoming = async (): Promise<boolean> => {
        this.clearDeckPauseTimer(incomingDeck);
        try {
          await incomingDeck.audio.play();
          return epoch === this.playEpoch;
        } catch {
          if (epoch !== this.playEpoch) return false;
          if (!retriedStream && isRemote && source.url) {
            retriedStream = true;
            this.loadFileIntoDeck(incomingDeck, source, this.withStreamRefresh(source.url));
            const retryReady = await this.waitForCanPlay(
              incomingDeck.audio,
              timeoutMs,
              () => epoch !== this.playEpoch
            );
            if (retryReady === 'aborted' || epoch !== this.playEpoch) return false;
            try {
              this.clearDeckPauseTimer(incomingDeck);
              await incomingDeck.audio.play();
              return epoch === this.playEpoch;
            } catch {
              return false;
            }
          }
          return false;
        }
      };

      // If outgoing deck finished while standby deck was buffering, promote cleanly without fading an ended element
      if (outgoingDeck.audio.ended) {
        try {
          incomingDeck.audio.currentTime = 0;
        } catch {
          // ignore
        }
        const ok = await tryPlayIncoming();
        if (epoch !== this.playEpoch) return;
        if (!ok) {
          this.callbacks.onError(
            isRemote
              ? 'Could not start incoming stream. Please try again.'
              : 'Could not start incoming track.'
          );
          return;
        }
        if (this.ctx && outgoingDeck.gain) {
          this.clearAndAnchorGain(outgoingDeck.gain.gain, this.ctx.currentTime, 0);
        }
        if (this.ctx && incomingDeck.gain) {
          this.clearAndAnchorGain(incomingDeck.gain.gain, this.ctx.currentTime, 1);
        }
        this.activeDeckId = incomingId;
        this.preloadedNext = null;
        this.lastPreloadCheckForTrackId = null;
        this.autoCrossfadeArmed = false;
        this.isPlaying = true;
        if (isAuto) {
          this.callbacks.onAutoAdvanceCommitted(source.trackId, source.queueUid);
        }
        this.emitSnapshot(true);
        return;
      }

      // Apply silence-aware lead-in trimming on auto-crossfade (never on gapless album tracks)
      const inDur = Number.isFinite(incomingDeck.audio.duration)
        ? incomingDeck.audio.duration
        : source.durationHint;
      const skipLeadIn =
        isAuto && !isGapless && this.silenceAwareCrossfade && (source.leadInSeconds ?? 0) > 0
          ? Math.min(source.leadInSeconds ?? 0, Math.max(0, inDur * 0.2))
          : 0;
      try {
        incomingDeck.audio.currentTime = skipLeadIn;
      } catch {
        // ignore if stream not yet seekable
      }

      const outDur = Number.isFinite(outgoingDeck.audio.duration) ? outgoingDeck.audio.duration : 0;
      let effectiveDuration: number;

      if (isGapless) {
        effectiveDuration = 0.025;
      } else {
        const maxSafe = Math.max(
          0.25,
          Math.min(
            requestedDuration,
            outDur > 0 ? outDur * 0.45 : requestedDuration,
            inDur > 0 ? inDur * 0.45 : requestedDuration
          )
        );
        const remainingNow = outDur > 0 ? Math.max(0, outDur - outgoingDeck.audio.currentTime) : maxSafe;
        effectiveDuration = isAuto
          ? Math.max(0.25, Math.min(maxSafe, Math.max(0.25, remainingNow - 0.08)))
          : Math.max(0.25, maxSafe);
      }

      if (outgoingDeck.gain && incomingDeck.gain) {
        const ok = await tryPlayIncoming();
        if (epoch !== this.playEpoch) return;
        if (!ok) {
          this.callbacks.onError(
            isRemote
              ? 'Could not start incoming stream. Please try again.'
              : 'Could not start incoming crossfade deck.'
          );
          return;
        }

        const now = ctx.currentTime;
        const startOutGain = Math.max(0.05, this.clearAndAnchorGain(outgoingDeck.gain.gain, now));
        this.clearAndAnchorGain(incomingDeck.gain.gain, now, 0);

        const { fadeOut, fadeIn } = buildFadeCurves(isGapless ? 'equal-power' : this.crossfadeCurve);
        if (startOutGain < 0.99) {
          for (let i = 0; i < fadeOut.length; i++) {
            fadeOut[i] *= startOutGain;
          }
        }

        const startAt = ctx.currentTime + 0.01;
        outgoingDeck.gain.gain.cancelScheduledValues(0);
        outgoingDeck.gain.gain.setValueAtTime(startOutGain, ctx.currentTime);
        outgoingDeck.gain.gain.setValueCurveAtTime(fadeOut, startAt, effectiveDuration);

        incomingDeck.gain.gain.cancelScheduledValues(0);
        incomingDeck.gain.gain.setValueAtTime(0, ctx.currentTime);
        incomingDeck.gain.gain.setValueCurveAtTime(fadeIn, startAt, effectiveDuration);

        const outgoingTrackId = outgoingDeck.trackId;
        this.activeDeckId = incomingId;
        this.preloadedNext = null;
        this.lastPreloadCheckForTrackId = null;
        this.autoCrossfadeArmed = false;
        this.isPlaying = true;

        if (isAuto) {
          this.callbacks.onAutoAdvanceCommitted(source.trackId, source.queueUid);
        }

        this.clearDeckPauseTimer(outgoingDeck);
        const timerId = window.setTimeout(() => {
          outgoingDeck.audio.pause();
          outgoingDeck.audio.currentTime = 0;
          if (this.ctx && outgoingDeck.gain) {
            this.clearAndAnchorGain(outgoingDeck.gain.gain, this.ctx.currentTime, 0);
          }
          if (this.ctx && incomingDeck.gain) {
            this.clearAndAnchorGain(incomingDeck.gain.gain, this.ctx.currentTime, 1);
          }
          this.activeCrossfade = null;
          this.emitSnapshot(true);
        }, Math.ceil(effectiveDuration * 1000) + 60);

        this.activeCrossfade = {
          startCtxTime: startAt,
          duration: effectiveDuration,
          outgoingDeck: outgoingId,
          incomingDeck: incomingId,
          outgoingTrackId,
          incomingTrackId: source.trackId,
          timerId,
        };

        this.emitSnapshot(true);
      }
    } finally {
      if (this.activeTransitionEpoch === epoch) {
        this.activeTransitionEpoch = null;
      }
    }
  }

  private async handleActiveDeckEnded(): Promise<void> {
    if (this.transitionInFlight) {
      return;
    }
    if (this.repeatOne) {
      const deck = this.decks[this.activeDeckId];
      deck.audio.currentTime = 0;
      try {
        await deck.audio.play();
      } catch {
        this.isPlaying = false;
      }
      this.emitSnapshot(true);
      return;
    }

    const next = await this.callbacks.onRequestNextTrack(true);
    if (!next) {
      this.isPlaying = false;
      this.callbacks.onTrackEndedNoNext();
      this.emitSnapshot(true);
      return;
    }

    this.callbacks.onAutoAdvanceCommitted(next.trackId, next.queueUid);
    await this.playTrack(next, false);
  }

  private async maybePreloadAndAutoCrossfade(): Promise<void> {
    if (
      !this.isPlaying ||
      this.repeatOne ||
      this.activeCrossfade ||
      this.preloadInFlight ||
      this.transitionInFlight
    ) {
      return;
    }

    if (!this.crossfadeEnabled && !this.autoGaplessAlbum) {
      return;
    }

    const activeDeck = this.decks[this.activeDeckId];
    const dur = activeDeck.audio.duration;
    if (!Number.isFinite(dur) || dur <= 1.2 || !activeDeck.trackId) return;

    const effectiveEnd = this.silenceAwareCrossfade
      ? Math.max(1.2, dur - Math.min(activeDeck.trailOutSeconds || 0, dur * 0.3))
      : dur;
    const remainingToEffectiveEnd = effectiveEnd - activeDeck.audio.currentTime;
    const effectiveMaxWindow = Math.min(this.crossfadeDuration, dur * 0.45);
    const preloadLead = Math.max(effectiveMaxWindow, 2.0) + 3.5;

    if (remainingToEffectiveEnd <= preloadLead && this.lastPreloadCheckForTrackId !== activeDeck.trackId) {
      const epoch = this.preloadEpoch;
      const trackId = activeDeck.trackId;
      this.preloadInFlight = true;
      try {
        const next = await this.callbacks.onRequestNextTrack(true);
        if (epoch !== this.preloadEpoch || this.activeDeckId !== activeDeck.id) {
          return;
        }
        this.lastPreloadCheckForTrackId = trackId;
        if (next) {
          this.preloadedNext = next;
          const standby = this.decks[this.getStandbyDeckId()];
          if (standby.trackId !== next.trackId || !standby.audio.src) {
            this.loadFileIntoDeck(standby, next);
          }
          this.autoCrossfadeArmed = true;
        }
      } finally {
        this.preloadInFlight = false;
      }
    }

    if (this.autoCrossfadeArmed && this.preloadedNext) {
      const isGapless = Boolean(this.autoGaplessAlbum && this.preloadedNext.isGaplessAlbum);

      if (isGapless) {
        const rawRemaining = dur - activeDeck.audio.currentTime;
        if (rawRemaining <= 0.09) {
          const target = this.preloadedNext;
          this.autoCrossfadeArmed = false;
          this.preloadedNext = null;
          void this.startCrossfadeTo(target, 0.025, true, true);
        }
        return;
      }

      if (!this.crossfadeEnabled) return;

      const currentRemaining = effectiveEnd - activeDeck.audio.currentTime;
      const nextDur = this.preloadedNext.durationHint || 0;
      const triggerRemaining = Math.max(
        0.5,
        Math.min(this.crossfadeDuration, dur * 0.45, nextDur > 0 ? nextDur * 0.45 : this.crossfadeDuration)
      );
      if (currentRemaining <= triggerRemaining) {
        const target = this.preloadedNext;
        this.autoCrossfadeArmed = false;
        this.preloadedNext = null;
        void this.startCrossfadeTo(target, triggerRemaining, true, false);
      }
    }
  }

  private startLoop(): void {
    const tick = (nowMs: number) => {
      this.rafId = requestAnimationFrame(tick);

      if (this.analyserL && this.analyserR && this.isPlaying) {
        this.analyserL.getFloatTimeDomainData(this.bufL);
        this.analyserR.getFloatTimeDomainData(this.bufR);
        const targetL = computeRms(this.bufL);
        const targetR = computeRms(this.bufR);
        this.smoothVuL = targetL > this.smoothVuL ? this.smoothVuL + (targetL - this.smoothVuL) * 0.5 : this.smoothVuL * 0.86;
        this.smoothVuR = targetR > this.smoothVuR ? this.smoothVuR + (targetR - this.smoothVuR) * 0.5 : this.smoothVuR * 0.86;
      } else {
        this.smoothVuL *= 0.82;
        this.smoothVuR *= 0.82;
        if (this.smoothVuL < 0.004) this.smoothVuL = 0;
        if (this.smoothVuR < 0.004) this.smoothVuR = 0;
      }

      void this.maybePreloadAndAutoCrossfade();

      const minInterval = this.activeCrossfade ? 33 : this.isPlaying ? 42 : 250;
      if (nowMs - this.lastEmitTime >= minInterval) {
        this.lastEmitTime = nowMs;
        this.emitSnapshot(false);
      }
    };
    this.rafId = requestAnimationFrame(tick);

    this.monitorIntervalId = window.setInterval(() => {
      void this.maybePreloadAndAutoCrossfade();
    }, 200);
  }

  private emitSnapshot(force: boolean): void {
    if (force) {
      this.lastEmitTime = performance.now();
    }
    const activeDeck = this.decks[this.activeDeckId];
    const dur = Number.isFinite(activeDeck.audio.duration) ? activeDeck.audio.duration : 0;

    let progress = 0;
    if (this.activeCrossfade && this.ctx) {
      progress = Math.max(
        0,
        Math.min(1, (this.ctx.currentTime - this.activeCrossfade.startCtxTime) / this.activeCrossfade.duration)
      );
    }

    const isGaplessArmed = Boolean(
      this.autoGaplessAlbum && this.autoCrossfadeArmed && this.preloadedNext?.isGaplessAlbum
    );

    this.callbacks.onSnapshot({
      isPlaying: this.isPlaying,
      isLoading: this.isLoading,
      currentTrackId: activeDeck.trackId,
      currentTime: activeDeck.audio.currentTime || 0,
      duration: dur,
      activeDeck: this.activeDeckId,
      crossfade: this.activeCrossfade
        ? {
            active: true,
            progress,
            outgoingTrackId: this.activeCrossfade.outgoingTrackId,
            incomingTrackId: this.activeCrossfade.incomingTrackId,
            outgoingDeck: this.activeCrossfade.outgoingDeck,
            incomingDeck: this.activeCrossfade.incomingDeck,
            duration: this.activeCrossfade.duration,
          }
        : {
            active: false,
            progress: 0,
            outgoingTrackId: null,
            incomingTrackId: null,
            outgoingDeck: this.activeDeckId,
            incomingDeck: this.getStandbyDeckId(),
            duration: this.crossfadeDuration,
          },
      vu: {
        left: this.smoothVuL,
        right: this.smoothVuR,
      },
      audioContextSampleRate: this.ctx ? this.ctx.sampleRate : null,
      audioContextState: this.ctx ? this.ctx.state : 'uninitialized',
      isGaplessArmed,
      activeGainDb: this.replayGainEnabled ? activeDeck.gainDb : 0,
      eqEnabled: this.eqEnabled,
      eqEffectivePreampDb: this.eqEnabled ? this.eqEffectivePreampDb : 0,
      outputDeviceId: this.outputDeviceId,
    });
  }

  public dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.monitorIntervalId !== null) {
      clearInterval(this.monitorIntervalId);
      this.monitorIntervalId = null;
    }
    this.bumpPlayEpoch();
    this.cancelCrossfade(false);
    this.clearDeckPauseTimer(this.decks.A);
    this.clearDeckPauseTimer(this.decks.B);
    void this.setLiveCastOutput(false);
    this.revokeDeckUrl(this.decks.A);
    this.revokeDeckUrl(this.decks.B);
    this.decks.A.audio.src = '';
    this.decks.B.audio.src = '';
    this.analyserMix = null;
    this.analyserSinkGain = null;
    this.offlineResponseCtx = null;
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
