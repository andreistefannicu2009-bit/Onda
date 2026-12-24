import { DEFAULT_EQ_GAINS, EQ_FREQUENCIES, type EqBand, type EqFilterType, type EqProfile, type Track } from '../types/audio';

const VALID_FILTER_TYPES = new Set<EqFilterType>([
  'peaking',
  'lowshelf',
  'highshelf',
  'lowpass',
  'highpass',
]);

export function createDefaultEqBands(gains?: number[]): EqBand[] {
  return EQ_FREQUENCIES.map((freq, idx) => ({
    freq,
    gain: clampGain(gains?.[idx] ?? DEFAULT_EQ_GAINS[idx] ?? 0),
    q: idx === 0 || idx === EQ_FREQUENCIES.length - 1 ? 1.0 : 1.4,
    type:
      idx === 0
        ? 'lowshelf'
        : idx === EQ_FREQUENCIES.length - 1
          ? 'highshelf'
          : 'peaking',
  }));
}

export function clampFreq(freq: number): number {
  if (!Number.isFinite(freq)) return 1000;
  return Math.max(20, Math.min(20000, Math.round(freq)));
}

export function clampGain(gain: number): number {
  if (!Number.isFinite(gain)) return 0;
  return Math.max(-12, Math.min(12, Math.round(gain * 2) / 2));
}

export function clampQ(q: number): number {
  if (!Number.isFinite(q)) return 1.4;
  return Math.max(0.1, Math.min(18, Math.round(q * 10) / 10));
}

export function sanitizeEqBands(raw: unknown, fallbackGains?: number[]): EqBand[] {
  const defaults = createDefaultEqBands(fallbackGains);
  if (!Array.isArray(raw) || raw.length === 0) return defaults;

  return defaults.map((def, idx) => {
    const candidate = raw[idx] as Partial<EqBand> | undefined;
    if (!candidate || typeof candidate !== 'object') return def;
    const type: EqFilterType =
      typeof candidate.type === 'string' && VALID_FILTER_TYPES.has(candidate.type as EqFilterType)
        ? (candidate.type as EqFilterType)
        : def.type;
    return {
      freq: typeof candidate.freq === 'number' ? clampFreq(candidate.freq) : def.freq,
      gain: typeof candidate.gain === 'number' ? clampGain(candidate.gain) : def.gain,
      q: typeof candidate.q === 'number' ? clampQ(candidate.q) : def.q,
      type,
    };
  });
}

export function cloneBands(bands: EqBand[]): EqBand[] {
  return bands.map((b) => ({ ...b }));
}

export const DEFAULT_EQ_PROFILES: EqProfile[] = [
  {
    id: 'builtin:flat',
    name: 'Flat',
    genreTags: [],
    preampDb: 0,
    autoPreamp: true,
    mode: 'graphic',
    builtIn: true,
    updatedAt: 0,
    bands: createDefaultEqBands([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  },
  {
    id: 'builtin:rock',
    name: 'Rock',
    genreTags: ['rock', 'metal', 'punk', 'alternative', 'indie rock', 'hard rock'],
    preampDb: 0,
    autoPreamp: true,
    mode: 'graphic',
    builtIn: true,
    updatedAt: 0,
    bands: createDefaultEqBands([3.5, 2.5, 1, -0.5, -1, 0.5, 2, 3, 2.5, 1.5]),
  },
  {
    id: 'builtin:hiphop',
    name: 'Hip-Hop',
    genreTags: ['hip-hop', 'hip hop', 'rap', 'trap', 'r&b', 'boom bap'],
    preampDb: 0,
    autoPreamp: true,
    mode: 'graphic',
    builtIn: true,
    updatedAt: 0,
    bands: createDefaultEqBands([5, 4, 2, 0.5, -0.5, -0.5, 1, 1.5, 2, 2.5]),
  },
  {
    id: 'builtin:electronic',
    name: 'Electronic',
    genreTags: ['electronic', 'edm', 'house', 'techno', 'synthwave', 'ambient', 'trance'],
    preampDb: 0,
    autoPreamp: true,
    mode: 'graphic',
    builtIn: true,
    updatedAt: 0,
    bands: createDefaultEqBands([4.5, 3.5, 1.5, 0, -1, 0.5, 2, 3, 3.5, 3]),
  },
  {
    id: 'builtin:jazz',
    name: 'Jazz & Acoustic',
    genreTags: ['jazz', 'acoustic', 'blues', 'folk', 'classical', 'soul'],
    preampDb: 0,
    autoPreamp: true,
    mode: 'graphic',
    builtIn: true,
    updatedAt: 0,
    bands: createDefaultEqBands([2, 1.5, 0.5, 0, 0.5, 1, 1.5, 1, 0.5, 0]),
  },
  {
    id: 'builtin:vocal',
    name: 'Vocal',
    genreTags: ['vocal', 'pop', 'ballad', 'podcast'],
    preampDb: 0,
    autoPreamp: true,
    mode: 'graphic',
    builtIn: true,
    updatedAt: 0,
    bands: createDefaultEqBands([-1.5, -1, 0, 1.5, 3, 3.5, 2, 0.5, 0, -0.5]),
  },
];

function normTag(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function matchEqProfileForGenres(
  profiles: EqProfile[],
  trackGenres: string[] | undefined
): EqProfile | null {
  if (!trackGenres || trackGenres.length === 0) return null;
  const normalizedGenres = trackGenres.map(normTag).filter(Boolean);
  if (normalizedGenres.length === 0) return null;

  let bestProfile: EqProfile | null = null;
  let bestScore = 0;

  for (const profile of profiles) {
    if (!profile.genreTags || profile.genreTags.length === 0) continue;
    let score = 0;
    for (const rawTag of profile.genreTags) {
      const tag = normTag(rawTag);
      if (!tag) continue;
      for (const g of normalizedGenres) {
        if (g === tag) {
          score = Math.max(score, 100);
        } else if (tag.length >= 3 && (g.includes(tag) || tag.includes(g))) {
          score = Math.max(score, 60 + Math.min(tag.length, 15));
        }
      }
    }
    if (!profile.builtIn && score > 0) {
      // Custom user profiles take slight precedence on equal tag matches
      score += 5;
    }
    if (score > bestScore) {
      bestScore = score;
      bestProfile = profile;
    }
  }

  return bestProfile;
}

export function getTrackFavoriteKey(
  track: Pick<Track, 'id' | 'tidalId' | 'serverFilePath'>
): string {
  if (track.tidalId) return `tidal:${track.tidalId}`;
  if (track.serverFilePath) return `path:${track.serverFilePath}`;
  return `id:${track.id}`;
}
