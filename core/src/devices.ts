import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { hashPin } from './pin.js';
import { Config, Device, DeviceKind } from './types.js';

const MAX_NAME = 40;

function cleanName(name: string): string {
  const clean = name.trim().slice(0, MAX_NAME);
  if (!clean) throw new Error('Enter a name');
  return clean;
}

/** Adds a device to the config and returns it. Its token pairs it and is never shown again. */
export function newDevice(config: Config, name: string, kind: DeviceKind): Device {
  const device = { name: cleanName(name), token: randomBytes(24).toString('base64url'), kind };
  config.devices = [...config.devices, device];
  return device;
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

/**
 * Lets the first phone in without a terminal. Anyone at home can open the web page, so it takes
 * a code that is only in the core's log. Closed for good once a personal device is paired.
 */
export class FirstPairing {
  readonly code = String(randomInt(1e8)).padStart(8, '0').replace(/(\d{4})/, '$1-');
  private wrong = 0;
  private lockedUntil = 0;

  constructor(private getConfig: () => Config, private now: () => number = Date.now) {
    if (this.open) console.log(`[setup] Code to pair your first phone: ${this.code}`);
  }

  get open(): boolean {
    return !this.getConfig().devices.some((d) => d.kind !== 'shared');
  }

  /** Returns what is wrong, or undefined when the code is right. */
  check(input: string): string | undefined {
    if (!this.open) return 'Add this device from one that is already paired';
    if (this.now() < this.lockedUntil) return 'Too many wrong codes. Try again in a minute.';
    const given = Buffer.from(input.replace(/\D/g, ''));
    const right = Buffer.from(this.code.replace('-', ''));
    if (given.length === right.length && timingSafeEqual(given, right)) return undefined;
    if (++this.wrong >= 5) {
      this.wrong = 0;
      this.lockedUntil = this.now() + 60_000;
    }
    return 'Wrong code';
  }
}
