const BAR_COUNT = 136;
const SILENCE_RMS_THRESHOLD = 0.008; // ~ -42 dBFS
const TARGET_LOUDNESS_RMS = 0.1995; // ~ -14 dBFS

export interface AudioAnalysis {
  peaks: number[];
  leadInSeconds: number;
  trailOutSeconds: number;
  estimatedGainDb: number | null;
}

function normalizePeaks(peaks: number[]): number[] {
  let max = 0;
  for (let i = 0; i < peaks.length; i++) {
    if (peaks[i] > max) max = peaks[i];
  }
  if (max < 1e-4) {
    return peaks.map(() => 0.14);
  }
  return peaks.map((p) => {
    const n = Math.min(1, p / max);
    return Number(Math.max(0.08, Math.pow(n, 0.85)).toFixed(3));
  });
}

function deriveMetricsFromRawRms(rawRms: number[], durationSeconds: number): {
  leadInSeconds: number;
  trailOutSeconds: number;
  estimatedGainDb: number | null;
} {
  let firstActive = -1;
  let lastActive = -1;
  let activeSum = 0;
  let activeCount = 0;

  for (let i = 0; i < rawRms.length; i++) {
    const r = rawRms[i];
    if (r > SILENCE_RMS_THRESHOLD) {
      if (firstActive === -1) firstActive = i;
      lastActive = i;
      activeSum += r;
      activeCount++;
    }
  }

  let leadInSeconds = 0;
  let trailOutSeconds = 0;
  if (durationSeconds > 1.5 && firstActive >= 0 && lastActive >= firstActive) {
    leadInSeconds = Math.min(12, durationSeconds * 0.25, (firstActive / rawRms.length) * durationSeconds);
    trailOutSeconds = Math.min(
      15,
      durationSeconds * 0.3,
      ((rawRms.length - 1 - lastActive) / rawRms.length) * durationSeconds
    );
    // Ignore tiny sub-120ms trims
    if (leadInSeconds < 0.12) leadInSeconds = 0;
    if (trailOutSeconds < 0.12) trailOutSeconds = 0;
  }

  let estimatedGainDb: number | null = null;
  if (activeCount > 0) {
    const meanRms = activeSum / activeCount;
    if (meanRms > 1e-4) {
      const db = 20 * Math.log10(TARGET_LOUDNESS_RMS / meanRms);
      estimatedGainDb = Number(Math.max(-10, Math.min(6, db)).toFixed(1));
    }
  }

  return {
    leadInSeconds: Number(leadInSeconds.toFixed(2)),
    trailOutSeconds: Number(trailOutSeconds.toFixed(2)),
    estimatedGainDb,
  };
}

export function deterministicFallback(seedText: string): AudioAnalysis {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars: number[] = [];
  for (let i = 0; i < BAR_COUNT; i++) {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    const rand = ((hash >>> 0) % 1000) / 1000;
    const env = Math.sin((i / (BAR_COUNT - 1)) * Math.PI);
    const body = 0.22 + 0.62 * env * (0.45 + 0.55 * rand);
    bars.push(Number(Math.min(0.95, Math.max(0.1, body)).toFixed(3)));
  }
  return {
    peaks: bars,
    leadInSeconds: 0,
    trailOutSeconds: 0,
    estimatedGainDb: null,
  };
}

/**
 * Fast, low-RAM waveform + silence + loudness analyzer for uncompressed WAV files (even >500 MB 24/192 WAVs).
 * Reads only sampled slices around each bar via file.slice() without loading the entire file.
 */
async function analyzeWav(file: File, durationHint = 0): Promise<AudioAnalysis | null> {
  try {
    const headerBuf = await file.slice(0, Math.min(file.size, 65536)).arrayBuffer();
    const view = new DataView(headerBuf);
    if (headerBuf.byteLength < 44) return null;

    const riff = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3)
    );
    const wave = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11)
    );
    if (riff !== 'RIFF' || wave !== 'WAVE') return null;

    let offset = 12;
    let audioFormat = 1;
    let channels = 2;
    let sampleRate = 44100;
    let bitsPerSample = 16;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= view.byteLength) {
      const chunkId = String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3)
      );
      const chunkSize = view.getUint32(offset + 4, true);

      if (chunkId === 'fmt ' && offset + 24 <= view.byteLength) {
        audioFormat = view.getUint16(offset + 8, true);
        channels = view.getUint16(offset + 10, true);
        sampleRate = view.getUint32(offset + 12, true);
        bitsPerSample = view.getUint16(offset + 22, true);
      } else if (chunkId === 'data') {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkSize, Math.max(0, file.size - dataOffset));
        break;
      }

      offset += 8 + chunkSize + (chunkSize % 2);
    }

    if (dataOffset < 0 || dataSize <= 0) return null;
    if (![1, 3, 65534].includes(audioFormat)) return null;

    const bytesPerSample = Math.max(1, bitsPerSample / 8);
    const frameSize = Math.max(1, channels * bytesPerSample);
    const totalFrames = Math.floor(dataSize / frameSize);
    if (totalFrames < BAR_COUNT) return null;

    const computedDuration = sampleRate > 0 ? totalFrames / sampleRate : durationHint;
    const dur = durationHint > 0 ? durationHint : computedDuration;

    const framesPerBar = totalFrames / BAR_COUNT;
    const sampleFramesPerSlice = Math.min(512, Math.max(32, Math.floor(framesPerBar)));
    const sliceBytes = sampleFramesPerSlice * frameSize;

    const rawRms = new Array<number>(BAR_COUNT).fill(0);

    for (let b = 0; b < BAR_COUNT; b++) {
      const startFrame = Math.floor(b * framesPerBar);
      const byteStart = dataOffset + startFrame * frameSize;
      const byteEnd = Math.min(file.size, byteStart + sliceBytes);
      const chunk = await file.slice(byteStart, byteEnd).arrayBuffer();
      const dv = new DataView(chunk);

      let sumSq = 0;
      let count = 0;

      for (let pos = 0; pos + frameSize <= dv.byteLength; pos += frameSize) {
        let sample = 0;
        if (audioFormat === 3 && bitsPerSample === 32) {
          sample = dv.getFloat32(pos, true);
        } else if (bitsPerSample === 16) {
          sample = dv.getInt16(pos, true) / 32768;
        } else if (bitsPerSample === 24) {
          const b0 = dv.getUint8(pos);
          const b1 = dv.getUint8(pos + 1);
          const b2 = dv.getInt8(pos + 2);
          const val = (b2 << 16) | (b1 << 8) | b0;
          sample = val / 8388608;
        } else if (bitsPerSample === 32) {
          sample = dv.getInt32(pos, true) / 2147483648;
        } else if (bitsPerSample === 8) {
          sample = (dv.getUint8(pos) - 128) / 128;
        }
        sumSq += sample * sample;
        count++;
      }

      rawRms[b] = count > 0 ? Math.sqrt(sumSq / count) : 0;
    }

    const metrics = deriveMetricsFromRawRms(rawRms, dur);
    return {
      peaks: normalizePeaks(rawRms),
      ...metrics,
    };
  } catch {
    return null;
  }
}

export async function analyzeAudioFile(file: File, durationHint = 0): Promise<AudioAnalysis> {
  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.wav') || file.type === 'audio/wav' || file.type === 'audio/x-wav') {
    const wavResult = await analyzeWav(file, durationHint);
    if (wavResult) return wavResult;
  }

  // For compressed/FLAC files up to 80 MB, decode once for accurate waveform + silence + RMS loudness analysis.
  const MAX_DECODE_BYTES = 80 * 1024 * 1024;
  if (file.size <= MAX_DECODE_BYTES) {
    let tempCtx: AudioContext | null = null;
    try {
      const arrayBuf = await file.arrayBuffer();
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      tempCtx = new AudioCtx();
      const audioBuffer = await tempCtx.decodeAudioData(arrayBuf.slice(0));

      const ch0 = audioBuffer.getChannelData(0);
      const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : ch0;
      const blockSize = Math.max(1, Math.floor(ch0.length / BAR_COUNT));
      const stride = Math.max(1, Math.floor(blockSize / 256));

      const rawRms = new Array<number>(BAR_COUNT).fill(0);
      for (let b = 0; b < BAR_COUNT; b++) {
        const start = b * blockSize;
        const end = Math.min(ch0.length, start + blockSize);
        let sumSq = 0;
        let count = 0;
        for (let i = start; i < end; i += stride) {
          const s = 0.5 * (ch0[i] + ch1[i]);
          sumSq += s * s;
          count++;
        }
        rawRms[b] = count > 0 ? Math.sqrt(sumSq / count) : 0;
      }

      const dur = audioBuffer.duration > 0 ? audioBuffer.duration : durationHint;
      const metrics = deriveMetricsFromRawRms(rawRms, dur);
      return {
        peaks: normalizePeaks(rawRms),
        ...metrics,
      };
    } catch {
      return deterministicFallback(`${file.name}:${file.size}`);
    } finally {
      if (tempCtx) {
        void tempCtx.close();
      }
    }
  }

  return deterministicFallback(`${file.name}:${file.size}`);
}

export async function extractWaveformPeaks(file: File): Promise<number[]> {
  const result = await analyzeAudioFile(file);
  return result.peaks;
}
