# <img src="build/icon.png" width="48" alt="Onda icon" align="absmiddle" /> Onda

Native Windows desktop lossless audio player built for zero-compression playback, dual-deck crossfading, synced lyrics, a 10-band Graphic & Parametric Equalizer, smart Autoplay, clickable Artist Pages, optional BYO Tidarr integration, and Hi-Res UPnP/DLNA casting.

## Features

- **Bit-transparent 32-bit float audio engine**: Dual-deck Web Audio engine supporting `FLAC`, `WAV`, `ALAC`, `AIFF`, `MP3`, `OGG`, `OPUS`, `AAC`, and `M4A` with silence-aware crossfading (`0.5s`–`12.0s`, equal-power / S-curve / linear), opt-in gapless album playback, and ReplayGain.
- **Unified player UI & immersive Now Playing overlay**: Full-viewport dark & light interface with a docked 84px Tidal-style bottom bar (clickable Now Playing trigger, persisted favorites, transport + inline scrub bar, Lyrics, Crossfade & EQ popovers, Queue drawer, UPnP Cast, and lossless quality badge) plus a full-stage **Now Playing** overlay with **Up next**, **Similar tracks**, **Credits**, and **Lyrics** tabs.
- **Cascading synced lyrics**: Automatically resolves lyrics in order — local `.lrc` sidecar → embedded audio tags → LRCLIB → plain text fallback — with persistent local caching (`onda-lyrics-cache.json`), smooth center auto-scroll, manual-scroll pause (`Follow playback` pill), and click-to-seek.
- **10-band Graphic & Parametric Equalizer**: Per-band filter type (`Peaking`, `Low Shelf`, `High Shelf`, `Low Pass`, `High Pass`), frequency, gain, and Q; manual Preamp + `Auto anti-clip` computed via `BiquadFilterNode.getFrequencyResponse()`; live frequency response curve; IndexedDB-persisted built-in and custom genre profiles with `Auto-genre` switching; strict bit-transparent bypass when disabled.
- **Album playback mode**: Plays albums in strict disc/track order with Autoplay paused automatically (and restored on single track play, Radio, queue clear, or manual toggle).
- **Clickable artist credits & Artist Pages**: Multi-artist splitting (`feat.`, `ft.`, `&`, `,`, `x`) opens dedicated Artist Pages featuring portraits, biographies, top songs, discographies with expandable album tracklists, similar artists, and merged local library tracks.
- **Smart Autoplay & Personal Taste Profile**: Persistent local habit tracking (`onda-taste.json`) with **Familiar**, **Balanced**, and **Discover** modes, time-of-day patterns, learned artist transitions, and automatic offline local-catalog similarity fallback.
- **UPnP/DLNA Hi-Res casting**: SSDP receiver discovery with **Direct File** streaming (native FLAC/WAV + gapless `SetNextAVTransportURI`) and **Live Mix** streaming (real-time 16-bit LPCM/WAV via `AudioWorklet`).
- **Library & playlists**: Drag-and-drop folders, files, and playlists; M3U8 and JSON export/import; and local IndexedDB persistence.
- **Optional Tidarr bridge (BYO)**: Connects to a user-configured, self-hosted Tidarr instance for optional search, streaming, and local library indexing. Defaults (`~/Music` and `~/Downloads/tidarr_data`) resolve dynamically via `os.homedir()`.

## Screenshots

| Player Home | Immersive Now Playing & Synced Lyrics |
| :---: | :---: |
| ![Player Home](docs/screenshots/player.jpg) | ![Immersive Now Playing & Synced Lyrics](docs/screenshots/now-playing.jpg) |

| 10-Band Equalizer (Graphic Mode) | 10-Band Equalizer (Parametric Mode) |
| :---: | :---: |
| ![10-Band Equalizer — Graphic Mode](docs/screenshots/equalizer-graphic.png) | ![10-Band Equalizer — Parametric Mode](docs/screenshots/equalizer-parametric.png) |

## Requirements & Quick Start

- **Node.js**: 22+ (tested with Node.js 24)
- **npm**: bundled with Node.js
- **Windows 10/11**: required for Electron NSIS packaging

```powershell
npm install         # Install dependencies
npm run dev         # Start Vite dev server (port 5179, proxies /api + WS to 127.0.0.1:4179)
npm run build       # Type-check (tsc --noEmit) and build production bundle to dist/
npm start           # Run standalone local server at http://127.0.0.1:4179
npm run icon        # Regenerate build/icon.png and build/icon.ico
npm run electron    # Build frontend and launch Electron desktop window
npm run dist:win    # Generate icons, build, and package Windows app & NSIS installer into release/
```

> **Note**: Close any running `Onda.exe` process before running `npm run dist:win`, otherwise Windows locks `release\win-unpacked\Onda.exe`.

### Runtime Data & Config Location

- **Electron desktop app**: `%APPDATA%\Onda\` (`onda-tidarr.config.json`, `onda-tidarr.index.json`, `onda-upnp.config.json`, `onda-taste.json`, `onda-lyrics-cache.json`).
- **Standalone server (`npm start`)**: stored directly in the project root directory.

Default paths for the optional Tidarr bridge resolve dynamically using the current user's home directory (`~/Music` and `~/Downloads/tidarr_data`) and can be customized in Settings.

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Space` | Play / Pause |
| `Shift + Left / Right` | Previous / Next track |
| `Left / Right` | Seek `-5s` / `+5s` |
| `Up / Down` | Volume `+5%` / `-5%` |
| `M` | Mute / Unmute |
| `X` | Toggle crossfade |
| `Ctrl+K` (or `/`) | Focus search |
| `Esc` | Close open modals, drawers, overlays, or popovers |

## Architecture

- **`electron/`**: Electron 45 main process (`main.mjs`) with single-instance locking, dark native titlebar, and embedded server lifecycle management.
- **`server/`**: Local HTTP/WebSocket server using Node.js built-ins and `music-metadata` only — no extra backend runtime dependencies:
  - `createOndaServer.mjs` — shared HTTP/WS entrypoint mounting all `/api/*` routes and static `dist/` assets.
  - `lyricsManager.mjs` — cascading lyrics resolver (`.lrc` sidecar → embedded tags → LRCLIB → `lyrics.ovh`) and `onda-lyrics-cache.json` LRU cache.
  - `recommendationEngine.mjs` — metadata-only Automix & personal taste/habit engine (`onda-taste.json`) with offline local fallback.
  - `tidarrBridge.mjs` — optional BYO Tidarr proxy, artist/album endpoints, `fs.watch` local index, Range audio/cover streaming, and SSE updates.
  - `upnpManager.mjs` — SSDP discovery, SOAP AVTransport/RenderingControl client, LAN DLNA media server, and Live Mix LPCM/WAV WebSocket hub.
- **`src/`**: React 19, Vite 6, and strict TypeScript 5.8 frontend with code-splitting (`React.lazy` views/modals, dynamic `music-metadata`, vendor chunks):
  - `audio/AudioEngine.ts` — dual-deck Web Audio engine with 10-band Parametric EQ, Preamp + Auto anti-clip, `analyserMix`, and `AudioWorklet` LPCM tap.
  - `storage/db.ts` — IndexedDB v2 (`onda-audio-db`) storing tracks, file handles, blobs, playlists, settings, and EQ profiles.
  - `components/` — `PlayerShell.tsx`, `NowPlayingOverlay.tsx`, `LyricsPanel.tsx`, `EqDrawer.tsx`, `ArtistPage.tsx`, `ArtistLinks.tsx`, `QueuePanel.tsx`, `TasteModal.tsx`, `SignalModal.tsx`, `UpnpModal.tsx`.

## Disclaimer & Legal Notice

- Onda is an independent, open-source project and is **not affiliated with, endorsed by, or sponsored by TIDAL, YouTube / Google, LRCLIB, Deezer, Sony, or Samsung**. All trademarks belong to their respective owners.
- Onda works fully offline with your own local audio library.
- **Bring-Your-Own (BYO) Tidarr**: The optional Tidarr integration only communicates with a user-configured local or self-hosted Tidarr instance. Users are solely responsible for complying with all third-party Terms of Service and applicable copyright laws.
- **Recommendation metadata**: When online Autoplay discovery is enabled, YouTube Music endpoints are queried strictly for recommendation metadata (track and artist relationships), never for audio streaming or downloading.
- **Lyrics lookup**: When local `.lrc` sidecars or embedded lyrics are not present, Onda optionally queries LRCLIB and `api.lyrics.ovh` for lyrics text.

## License

Released under the [MIT License](LICENSE).
