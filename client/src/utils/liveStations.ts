// Pure parts of the Live Stations page (unit-tested).

export const ONLINE_WINDOW_MS = 45_000;

interface Parcel {
  trackingId: string;
  orderId?: string | null;
  marketplace?: string | null;
  items?: Array<{ sku: string; quantity: number }> | null;
  startedAt?: number;
}

export interface DeviceView {
  deviceId: string;
  online: boolean;
  operatorEmail: string | null;
  lastHeartbeatAt: string;
  status: {
    deviceName?: string;
    version?: string;
    stationCode?: string;
    stationName?: string;
    timeVerified?: boolean;
    recording?: Parcel | null;
    parcel?: Parcel | null;
    uploads?: { pending?: number; failed?: number; uploadingTrackingId?: string | null; progress?: number } | null;
    system?: { cpuPercent?: number; ramTotalMb?: number; ramUsedMb?: number; diskFreeMb?: number } | null;
    camera?: { connected?: boolean; height?: number; fps?: number; error?: string | null } | null;
    quality?: { profile?: string; hardwareEncoder?: boolean } | null;
  };
}

export function applyMessage(devices: DeviceView[] | null, message: any): DeviceView[] | null {
  if (message?.type === 'snapshot') return message.devices ?? [];
  if (!devices) return devices;
  if (message?.type === 'device' && message.device) {
    const rest = devices.filter((d) => d.deviceId !== message.device.deviceId);
    return [...rest, message.device];
  }
  if (message?.type === 'offline') {
    return devices.map((d) => (d.deviceId === message.deviceId ? { ...d, online: false } : d));
  }
  return devices;
}

export function isOnline(device: DeviceView, serverNow: number): boolean {
  return device.online && serverNow - Date.parse(device.lastHeartbeatAt) < ONLINE_WINDOW_MS;
}

/** By station name, so a card does not jump when its station reports. */
export function sortDevices(devices: DeviceView[]): DeviceView[] {
  const name = (d: DeviceView) => `${d.status.stationName || d.status.stationCode || ''} ${d.deviceId}`;
  return [...devices].sort((a, b) => Number(b.online) - Number(a.online) || name(a).localeCompare(name(b), undefined, { numeric: true }));
}

export function summarize(devices: DeviceView[], serverNow: number) {
  const online = devices.filter((d) => isOnline(d, serverNow));
  return {
    online: online.length,
    recording: online.filter((d) => d.status.recording).length,
    pending: devices.reduce((sum, d) => sum + (d.status.uploads?.pending ?? 0), 0),
  };
}

export function recordingSeconds(recording: { startedAt?: number }, serverNow: number): number {
  return recording.startedAt ? Math.max(0, Math.floor((serverNow - recording.startedAt) / 1000)) : 0;
}

export function formatClock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function formatDisk(mb: number | undefined): string {
  if (mb === undefined || mb < 0) return '–';
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`;
}
