/**
 * The person's own computers (PuppyOne desktop installs) as the Cloud knows
 * them: `GET /api/v1/hosts` — signed-in person only, no device proof. Each
 * comes with whether it is online, when it was last seen and the folders it
 * shares. What its Agents are doing right now needs the device's own proof
 * (`/hosts/statuses`), so the browser does not read it.
 */
import { apiRawRequest } from '@/lib/apiClient';

export interface OwnFolder {
  id: string;
  name: string;
  writable: boolean;
}

export interface OwnComputer {
  id: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux' | string;
  online: boolean;
  lastSeenAt: string | null;
  folders: OwnFolder[];
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function folder(raw: Record<string, unknown>): OwnFolder | null {
  if (raw.state && raw.state !== 'active') return null;
  const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  return { id: text(raw.id), name: text(raw.name), writable: capabilities.includes('folder.write') };
}

export function parseOwnComputers(raw: unknown): OwnComputer[] {
  const devices = (raw as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(devices)) return [];
  return devices
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object' && d.state !== 'revoked')
    .map(d => ({
      id: text(d.id),
      name: text(d.name),
      platform: text(d.platform),
      online: d.online === true,
      lastSeenAt: typeof d.last_seen_at === 'string' ? d.last_seen_at : null,
      folders: (Array.isArray(d.folders) ? d.folders : [])
        .map(f => folder((f ?? {}) as Record<string, unknown>))
        .filter((f): f is OwnFolder => f !== null),
    }))
    .filter(d => d.id);
}

export async function listOwnComputers(): Promise<OwnComputer[]> {
  return parseOwnComputers(await apiRawRequest<unknown>('/api/v1/hosts'));
}
