import type { UpnpDevice, UpnpState, UpnpTrackPayload } from '../types/audio';

export interface UpnpDevicesResponse {
  devices: UpnpDevice[];
  state: UpnpState;
  lastConnectedUdn: string | null;
  lanIps: string[];
  mediaPort: number;
}

export async function getUpnpDevices(): Promise<UpnpDevicesResponse> {
  const res = await fetch('/api/upnp/devices', { cache: 'no-store' });
  if (!res.ok) throw new Error(`UPnP status failed (HTTP ${res.status})`);
  return (await res.json()) as UpnpDevicesResponse;
}

export async function scanUpnpDevices(): Promise<{ devices: UpnpDevice[]; lanIps: string[] }> {
  const res = await fetch('/api/upnp/scan', { method: 'POST' });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `UPnP scan failed (HTTP ${res.status})`);
  return data;
}

export async function addUpnpDevice(
  address: string
): Promise<{ device: UpnpDevice; devices: UpnpDevice[] }> {
  const res = await fetch('/api/upnp/add-device', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Could not reach receiver (HTTP ${res.status})`);
  return data;
}

export async function connectUpnpDevice(udn: string): Promise<UpnpState> {
  const res = await fetch('/api/upnp/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ udn }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Could not connect receiver (HTTP ${res.status})`);
  return data as UpnpState;
}

export async function disconnectUpnpDevice(): Promise<UpnpState> {
  const res = await fetch('/api/upnp/disconnect', { method: 'POST' });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Disconnect failed (HTTP ${res.status})`);
  return data as UpnpState;
}

export async function stageTrackFileForUpnp(trackId: string, file: File): Promise<void> {
  const params = new URLSearchParams({
    trackId,
    fileName: file.name,
    size: String(file.size),
  });
  const res = await fetch(`/api/upnp/stage?${params.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error || `Failed to stage audio for UPnP (HTTP ${res.status})`);
  }
}

export async function castTrackToUpnp(
  track: UpnpTrackPayload,
  nextTrack: UpnpTrackPayload | null = null,
  seekSeconds = 0
): Promise<UpnpState> {
  const res = await fetch('/api/upnp/cast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track, nextTrack, seekSeconds }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `UPnP cast failed (HTTP ${res.status})`);
  return data as UpnpState;
}

export async function setUpnpNextTrack(nextTrack: UpnpTrackPayload | null): Promise<void> {
  await fetch('/api/upnp/next-uri', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nextTrack }),
  }).catch(() => {});
}

export async function startUpnpLiveStream(opts: {
  sampleRate: number;
  title?: string;
  artist?: string;
  album?: string;
}): Promise<UpnpState> {
  const res = await fetch('/api/upnp/start-live', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Failed to start live LPCM stream (HTTP ${res.status})`);
  return data as UpnpState;
}

export function openUpnpLiveSocket(sampleRate: number): WebSocket {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/api/upnp/live-ws?rate=${sampleRate}`);
  ws.binaryType = 'arraybuffer';
  return ws;
}

export async function controlUpnp(
  action: 'play' | 'pause' | 'stop' | 'seek' | 'volume' | 'mute',
  value?: number | boolean
): Promise<UpnpState> {
  const res = await fetch('/api/upnp/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, value }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `UPnP ${action} failed (HTTP ${res.status})`);
  return data as UpnpState;
}

export function subscribeUpnpEvents(handlers: {
  onDevices?: (devices: UpnpDevice[]) => void;
  onState?: (state: UpnpState) => void;
  onTrackEnded?: (payload: { trackId: string }) => void;
  onTrackAdvanced?: (payload: { trackId: string }) => void;
}): () => void {
  const es = new EventSource('/api/upnp/events');

  const safeParse = <T,>(ev: MessageEvent): T | null => {
    try {
      return JSON.parse(ev.data) as T;
    } catch {
      return null;
    }
  };

  if (handlers.onDevices) {
    es.addEventListener('devices', (ev) => {
      const parsed = safeParse<UpnpDevice[]>(ev as MessageEvent);
      if (parsed) handlers.onDevices?.(parsed);
    });
  }
  if (handlers.onState) {
    es.addEventListener('state', (ev) => {
      const parsed = safeParse<UpnpState>(ev as MessageEvent);
      if (parsed) handlers.onState?.(parsed);
    });
  }
  if (handlers.onTrackEnded) {
    es.addEventListener('track-ended', (ev) => {
      const parsed = safeParse<{ trackId: string }>(ev as MessageEvent);
      if (parsed) handlers.onTrackEnded?.(parsed);
    });
  }
  if (handlers.onTrackAdvanced) {
    es.addEventListener('track-advanced', (ev) => {
      const parsed = safeParse<{ trackId: string }>(ev as MessageEvent);
      if (parsed) handlers.onTrackAdvanced?.(parsed);
    });
  }

  return () => {
    es.close();
  };
}
