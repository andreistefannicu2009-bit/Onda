import type { EqProfile, PersistedSettings, Playlist, Track } from '../types/audio';

const DB_NAME = 'onda-audio-db';
const DB_VERSION = 2;

const STORE_TRACKS = 'tracks';
const STORE_HANDLES = 'handles';
const STORE_BLOBS = 'blobs';
const STORE_PLAYLISTS = 'playlists';
const STORE_SETTINGS = 'settings';
const STORE_EQ_PROFILES = 'eq_profiles';

const SETTINGS_KEY = 'app-settings';
export const MAX_PERSISTED_BLOB_BYTES = 150 * 1024 * 1024;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TRACKS)) {
        db.createObjectStore(STORE_TRACKS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
      if (!db.objectStoreNames.contains(STORE_PLAYLISTS)) {
        db.createObjectStore(STORE_PLAYLISTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS);
      }
      if (!db.objectStoreNames.contains(STORE_EQ_PROFILES)) {
        db.createObjectStore(STORE_EQ_PROFILES, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  return dbPromise;
}

function idbGet<T>(storeName: string, key: IDBValidKey): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error);
      })
  );
}

function idbGetAll<T>(storeName: string): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve((req.result as T[]) || []);
        req.onerror = () => reject(req.error);
      })
  );
}

function idbPut<T>(storeName: string, value: T, key?: IDBValidKey): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = key !== undefined ? store.put(value, key) : store.put(value);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      })
  );
}

function idbDelete(storeName: string, key: IDBValidKey): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const req = tx.objectStore(storeName).delete(key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      })
  );
}

export async function loadAllTracks(): Promise<Track[]> {
  const tracks = await idbGetAll<Track>(STORE_TRACKS);
  return tracks.sort((a, b) => a.addedAt - b.addedAt);
}

export async function saveTrackRecord(
  track: Track,
  file: File | null,
  handle: FileSystemFileHandle | null
): Promise<void> {
  await idbPut(STORE_TRACKS, track);
  if (handle) {
    await idbPut(STORE_HANDLES, handle, track.id);
  } else if (file && track.storageMode !== 'local-server' && file.size <= MAX_PERSISTED_BLOB_BYTES) {
    await idbPut(STORE_BLOBS, file, track.id);
  }
}

export async function updateTrackMetadata(track: Track): Promise<void> {
  await idbPut(STORE_TRACKS, track);
}

export async function deleteTrackRecord(trackId: string): Promise<void> {
  await Promise.all([
    idbDelete(STORE_TRACKS, trackId),
    idbDelete(STORE_HANDLES, trackId),
    idbDelete(STORE_BLOBS, trackId),
  ]);
}

export type ResolveFileResult =
  | { status: 'ok'; file: File }
  | { status: 'permission-needed'; handle: FileSystemFileHandle }
  | { status: 'missing' };

export async function resolveStoredFile(
  trackId: string,
  requestPermission = false
): Promise<ResolveFileResult> {
  const handle = await idbGet<FileSystemFileHandle>(STORE_HANDLES, trackId);
  if (handle) {
    try {
      if (typeof handle.queryPermission === 'function') {
        const state = await handle.queryPermission({ mode: 'read' });
        if (state === 'granted') {
          return { status: 'ok', file: await handle.getFile() };
        }
        if (requestPermission && typeof handle.requestPermission === 'function') {
          const reqState = await handle.requestPermission({ mode: 'read' });
          if (reqState === 'granted') {
            return { status: 'ok', file: await handle.getFile() };
          }
        }
        return { status: 'permission-needed', handle };
      }
      return { status: 'ok', file: await handle.getFile() };
    } catch {
      return { status: 'permission-needed', handle };
    }
  }

  const blob = await idbGet<File | Blob>(STORE_BLOBS, trackId);
  if (blob) {
    if (blob instanceof File) {
      return { status: 'ok', file: blob };
    }
    return { status: 'ok', file: new File([blob], 'track.audio', { type: blob.type }) };
  }

  return { status: 'missing' };
}

export async function listPendingHandleTrackIds(trackIds: string[]): Promise<string[]> {
  const pending: string[] = [];
  for (const id of trackIds) {
    const handle = await idbGet<FileSystemFileHandle>(STORE_HANDLES, id);
    if (!handle || typeof handle.queryPermission !== 'function') continue;
    try {
      const state = await handle.queryPermission({ mode: 'read' });
      if (state === 'prompt') pending.push(id);
    } catch {
      pending.push(id);
    }
  }
  return pending;
}

export async function restoreHandlePermissions(
  trackIds: string[]
): Promise<{ granted: Map<string, File>; remaining: number }> {
  const granted = new Map<string, File>();
  let remaining = 0;

  for (const id of trackIds) {
    const handle = await idbGet<FileSystemFileHandle>(STORE_HANDLES, id);
    if (!handle) continue;
    try {
      if (typeof handle.queryPermission === 'function') {
        let state = await handle.queryPermission({ mode: 'read' });
        if (state !== 'granted' && typeof handle.requestPermission === 'function') {
          state = await handle.requestPermission({ mode: 'read' });
        }
        if (state === 'granted') {
          granted.set(id, await handle.getFile());
        } else {
          remaining++;
        }
      } else {
        granted.set(id, await handle.getFile());
      }
    } catch {
      remaining++;
    }
  }

  return { granted, remaining };
}

export async function loadAllPlaylists(): Promise<Playlist[]> {
  const list = await idbGetAll<Playlist>(STORE_PLAYLISTS);
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

export async function savePlaylist(playlist: Playlist): Promise<void> {
  await idbPut(STORE_PLAYLISTS, playlist);
}

export async function deletePlaylist(playlistId: string): Promise<void> {
  await idbDelete(STORE_PLAYLISTS, playlistId);
}

export async function loadSettings(): Promise<Partial<PersistedSettings>> {
  const res = await idbGet<PersistedSettings>(STORE_SETTINGS, SETTINGS_KEY);
  return res || {};
}

export async function saveSettings(settings: PersistedSettings): Promise<void> {
  await idbPut(STORE_SETTINGS, settings, SETTINGS_KEY);
}

export async function loadAllEqProfiles(): Promise<EqProfile[]> {
  const list = await idbGetAll<EqProfile>(STORE_EQ_PROFILES);
  return list.sort((a, b) => a.updatedAt - b.updatedAt);
}

export async function saveEqProfile(profile: EqProfile): Promise<void> {
  await idbPut(STORE_EQ_PROFILES, profile);
}

export async function deleteEqProfile(profileId: string): Promise<void> {
  await idbDelete(STORE_EQ_PROFILES, profileId);
}
