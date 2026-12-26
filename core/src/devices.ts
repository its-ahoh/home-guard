import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { checkPin, hashPin } from './pin.js';
import { Config, Device, User } from './types.js';

const MAX_NAME = 40;

function cleanName(name: string): string {
  const clean = name.trim().slice(0, MAX_NAME);
  if (!clean) throw new Error('Enter a name');
  return clean;
}

/** owner: controls everything. member: arms, and disarms with one tap. shared: arms, and needs a PIN to disarm. */
export const ROLES = ['owner', 'member', 'shared'] as const;
export type Role = (typeof ROLES)[number];

export const roleOf = (d: Device): Role => (d.kind === 'shared' ? 'shared' : d.owner ? 'owner' : 'member');

/** Checks a role that came from outside. */
export function toRole(value: unknown): Role {
  const role = ROLES.find((r) => r === value);
  if (!role) throw new Error('role must be owner, member or shared');
  return role;
}

const withRole = ({ owner, ...d }: Device, role: Role): Device => ({
  ...d,
  kind: role === 'shared' ? 'shared' : 'personal',
  ...(role === 'owner' ? { owner: true } : {}),
});

/** Adds a device to the config and returns it. Its token pairs it and is never shown again. */
export function newDevice(config: Config, name: string, role: Role): Device {
  const device = withRole({ name: cleanName(name), token: randomBytes(24).toString('base64url') }, role);
  config.devices = [...config.devices, device];
  return device;
}

/**
 * Makes sure somebody is in charge: without an owner, the personal device that was paired first becomes one.
 * Never a shared screen, as anyone in the house can touch it. Returns undefined if nothing has to change.
 */
export function withOwner(config: Config): Config | undefined {
  const first = config.devices.find((d) => d.kind !== 'shared');
  if (!first || config.devices.some((d) => d.owner)) return undefined;
  return { ...config, devices: config.devices.map((d) => (d === first ? { ...d, owner: true } : d)) };
}

function isOnlyOwner(config: Config, device: Device): boolean {
  return roleOf(device) === 'owner' && config.devices.filter((d) => roleOf(d) === 'owner').length === 1;
}

/** Removes a device. If it was the only owner, the next personal device takes over. */
export function withoutDevice(config: Config, device: Device): Config {
  const rest = { ...config, devices: config.devices.filter((d) => d.token !== device.token) };
  if (device.kind !== 'shared' && !rest.devices.some((d) => d.kind !== 'shared')) {
    throw new Error('Nobody else could be the owner. Add another phone first.');
  }
  return withOwner(rest) ?? rest;
}

/** Changes what a device that is already paired may do. */
export function setRole(config: Config, device: Device, role: Role): Config {
  if (role !== 'owner' && isOnlyOwner(config, device)) throw new Error('This is the only owner. Make another device an owner first.');
  return { ...config, devices: config.devices.map((d) => (d.token === device.token ? withRole(d, role) : d)) };
}

/** Makes the member with this id an owner, so that an owner can leave or step down in the same go. */
export function withNextOwner(config: Config, id: string): Config {
  const next = config.devices.find((d) => deviceId(d) === id);
  if (!next || roleOf(next) !== 'member') throw new Error('Choose a member as the next owner');
  return setRole(config, next, 'owner');
}

/** Names the home, for the top of the web app. */
export function setHomeName(config: Config, name: string): void {
  config.homeName = cleanName(name);
}

/** Names a device in the API without giving away its token. */
export function deviceId(device: Device): string {
  return createHash('sha256').update(device.token).digest('hex').slice(0, 16);
}

/** What to change about a PIN. `until: null` makes it work forever. */
export type PinChange = { name?: string; pin?: string; until?: number | null };

/** Adds a PIN, or changes the one called `current`. */
export function savePin(config: Config, change: PinChange, current?: string): void {
  const old = config.users.find((u) => u.name === current);
  if (current !== undefined && !old) throw new Error('Unknown PIN');
  const others = config.users.filter((u) => u !== old);
  const name = cleanName(change.name ?? old?.name ?? '');
  if (others.some((u) => u.name === name)) throw new Error('This name is taken');
  const pinHash = change.pin || !old ? hashPin(change.pin ?? '') : old.pinHash;
  // The PIN decides whose name goes in the history and when it expires, so no two may be the same.
  if (change.pin && others.some((u) => checkPin(change.pin!, u.pinHash))) throw new Error('This PIN is taken');
  const until = change.until === undefined ? old?.until : change.until;
  if (until != null && !Number.isFinite(until)) throw new Error('until must be a time');
  const user: User = { name, pinHash, ...(until != null ? { until } : {}) };
  config.users = old ? config.users.map((u) => (u === old ? user : u)) : [...config.users, user];
}

/** Gives a device another name, so people can tell devices apart. */
export function renameDevice(config: Config, device: Device, name: string): Config {
  const clean = cleanName(name);
  return { ...config, devices: config.devices.map((d) => (d.token === device.token ? { ...d, name: clean } : d)) };
}

const VALID_MS = 10 * 60_000;

/**
 * Lets new devices in. Anyone at home can open the web page, so a device needs one of these:
 *
 * - The first device: the code in the core's log. It becomes the owner, and then the code stops working.
 * - Any other device: a link an owner made in Settings.
 *
 * Links stop working after 10 minutes, so an old photo of a QR code is worthless. Until then the same
 * code gives the same device again: an iPhone needs that when the page moves to the Home Screen.
 */
export class Pairing {
  readonly firstCode = String(randomInt(1e8)).padStart(8, '0').replace(/(\d{4})/, '$1-');
  private invites = new Map<string, { name: string; role: Role; until: number; token?: string }>();
  private wrong = 0;
  private lockedUntil = 0;

  constructor(
    private getConfig: () => Config,
    private setConfig: (c: Config) => void,
    private now: () => number = Date.now,
  ) {
    if (this.open) console.log(`[setup] Code to pair your first phone: ${this.firstCode}`);
  }

  /** Nothing is paired yet, so the log code works. */
  get open(): boolean {
    return !this.getConfig().devices.some((d) => d.kind !== 'shared');
  }

  /** Returns the code for a new device. The device is added when it uses the code. */
  invite(name: string, role: Role): string {
    const code = randomBytes(24).toString('base64url');
    this.invites.set(code, { name: cleanName(name), role, until: this.now() + VALID_MS });
    return code;
  }

  /** Swaps a code for the device's token. Throws with a message for the setup page. */
  redeem(code: string, name: string): string {
    for (const [key, i] of this.invites) if (i.until <= this.now()) this.invites.delete(key);
    const digits = code.replace(/[\s-]/g, '');
    const invite = this.invites.get(/^\d{8}$/.test(digits) ? digits : code);
    if (invite) {
      // A device that was removed again must not come back with its old link.
      if (invite.token && !this.getConfig().devices.some((d) => d.token === invite.token)) throw new Error('This link has expired');
      return (invite.token ??= this.add(invite.name, invite.role));
    }
    if (!/^\d{8}$/.test(digits)) throw new Error('This link has expired. Make a new one in Settings.');
    if (!this.open) throw new Error('Add this device from an owner device');
    if (this.now() < this.lockedUntil) throw new Error('Too many wrong codes. Try again in a minute.');
    if (!timingSafeEqual(Buffer.from(digits), Buffer.from(this.firstCode.replace('-', '')))) {
      if (++this.wrong >= 5) {
        this.wrong = 0;
        this.lockedUntil = this.now() + 60_000;
      }
      throw new Error('Wrong code');
    }
    const role = 'owner';
    const token = this.add(name, role);
    this.invites.set(digits, { name, role, until: this.now() + VALID_MS, token });
    return token;
  }

  private add(name: string, role: Role): string {
    const config = structuredClone(this.getConfig());
    const { token } = newDevice(config, name, role);
    this.setConfig(config);
    return token;
  }
}
