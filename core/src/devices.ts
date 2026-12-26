import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { hashPin } from './pin.js';
import { Config, Device, DeviceKind } from './types.js';

const MAX_NAME = 40;

function cleanName(name: string): string {
  const clean = name.trim().slice(0, MAX_NAME);
  if (!clean) throw new Error('Enter a name');
  return clean;
}

export type DeviceRole = { kind: DeviceKind; admin: boolean };

/** Adds a device to the config and returns it. Its token pairs it and is never shown again. */
export function newDevice(config: Config, name: string, role: DeviceRole): Device {
  const device: Device = { name: cleanName(name), token: randomBytes(24).toString('base64url'), kind: role.kind };
  if (role.admin && role.kind !== 'shared') device.admin = true;
  config.devices = [...config.devices, device];
  return device;
}

/** Before there were admins, every personal device could change everything. The first one paired becomes the admin. */
export function withAdmin(config: Config): Config | undefined {
  const first = config.devices.find((d) => d.kind !== 'shared');
  if (!first || config.devices.some((d) => d.admin)) return undefined;
  return { ...config, devices: config.devices.map((d) => (d === first ? { ...d, admin: true } : d)) };
}

/** Names the home, for the top of the web app. */
export function setHomeName(config: Config, name: string): void {
  config.homeName = cleanName(name);
}

/** Names a device in the API without giving away its token. */
export function deviceId(device: Device): string {
  return createHash('sha256').update(device.token).digest('hex').slice(0, 16);
}

/** Adds a person with a PIN, or gives an existing one a new PIN. */
export function addUser(config: Config, name: string, pin: string): void {
  const clean = cleanName(name);
  config.users = [...config.users.filter((u) => u.name !== clean), { name: clean, pinHash: hashPin(pin) }];
}

const VALID_MS = 10 * 60_000;

/**
 * Lets new devices in. Anyone at home can open the web page, so a device needs one of these:
 *
 * - The first device: the code in the core's log. It becomes the admin, and then the code stops working.
 * - Any other device: a link an admin made in Settings.
 *
 * Links stop working after 10 minutes, so an old photo of a QR code is worthless. Until then the same
 * code gives the same device again: an iPhone needs that when the page moves to the Home Screen.
 */
export class Pairing {
  readonly firstCode = String(randomInt(1e8)).padStart(8, '0').replace(/(\d{4})/, '$1-');
  private invites = new Map<string, { name: string; role: DeviceRole; until: number; token?: string }>();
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
  invite(name: string, role: DeviceRole): string {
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
    if (!this.open) throw new Error('Add this device from the admin device');
    if (this.now() < this.lockedUntil) throw new Error('Too many wrong codes. Try again in a minute.');
    if (!timingSafeEqual(Buffer.from(digits), Buffer.from(this.firstCode.replace('-', '')))) {
      if (++this.wrong >= 5) {
        this.wrong = 0;
        this.lockedUntil = this.now() + 60_000;
      }
      throw new Error('Wrong code');
    }
    const role: DeviceRole = { kind: 'personal', admin: true };
    const token = this.add(name, role);
    this.invites.set(digits, { name, role, until: this.now() + VALID_MS, token });
    return token;
  }

  private add(name: string, role: DeviceRole): string {
    const config = structuredClone(this.getConfig());
    const { token } = newDevice(config, name, role);
    this.setConfig(config);
    return token;
  }
}
