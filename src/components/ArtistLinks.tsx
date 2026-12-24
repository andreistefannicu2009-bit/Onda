import React from 'react';
import type { ArtistOpenRequest } from '../types/audio';

interface ArtistLinksProps {
  artist: string;
  trackTitle?: string | null;
  tidalId?: string | null;
  onOpenArtist?: (req: ArtistOpenRequest) => void;
  className?: string;
}

const DELIM_REGEX = /(\s*(?:,|&|\b(?:feat|ft)\.?(?=\s)|\b(?:x|with)\b)\s*)/i;

export const ArtistLinks: React.FC<ArtistLinksProps> = ({
  artist,
  trackTitle,
  tidalId,
  onOpenArtist,
  className,
}) => {
  const raw = artist || 'Unknown artist';
  if (!onOpenArtist || raw.toLowerCase() === 'unknown artist') {
    return <span className={className}>{raw}</span>;
  }

  const tokens = raw.split(DELIM_REGEX);
  return (
    <span className={className}>
      {tokens.map((tok, idx) => {
        if (!tok) return null;
        const isDelim = idx % 2 === 1;
        const trimmed = tok.trim();
        if (isDelim || !trimmed || trimmed.toLowerCase() === 'unknown artist') {
          return <React.Fragment key={idx}>{tok}</React.Fragment>;
        }
        return (
          <button
            key={idx}
            type="button"
            className="artist-link-btn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenArtist({
                name: trimmed,
                trackTitle: trackTitle || null,
                tidalId: tidalId || null,
              });
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            title={`Open ${trimmed}`}
          >
            {trimmed}
          </button>
        );
      })}
    </span>
  );
};
