import { AlarmCore } from './alarm.js';
import { HomeAssistantClient, NoAnswer } from './homeassistant.js';
import { Config, HistoryEntry } from './types.js';

/** A phone or tablet with the Home Assistant app. `id` is its action in Home Assistant: notify.<id>. */
export type Phone = { id: string; name: string };
export type PhoneView = Phone & { on: boolean };

export type PhoneMessage = { title: string; message: string; data: Record<string, unknown> };

const PREFIX = 'mobile_app_';
const RETRY_MS = 3_000;
const LIST_MS = 2_000;

/** The countdown gets through a Focus. The alarm also makes a sound when the phone is muted. */
const COUNTDOWN = { ttl: 0, priority: 'high', push: { sound: 'default', 'interruption-level': 'time-sensitive' } };
const ALARM = {
  ttl: 0,
  priority: 'high',
  channel: 'alarm_stream',
  push: { sound: { name: 'default', critical: 1, volume: 1.0 }, 'interruption-level': 'critical' },
};

/** Reads the answer to "get_services". Home Assistant has one notify action for each phone with its app. */
export function phonesFrom(services: any): Phone[] {
  return Object.keys(services?.notify ?? {})
    .filter((id) => id.startsWith(PREFIX))
    .map((id) => ({ id, name: phoneName(id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** "mobile_app_alex_iphone" -> "Alex iPhone" */
function phoneName(id: string): string {
  const words = id.slice(PREFIX.length).split('_').filter(Boolean);
  return words.map((w) => (/^ip(hone|ad)$/.test(w) ? `iP${w.slice(2)}` : w[0].toUpperCase() + w.slice(1))).join(' ') || id;
}

/** What to send, or nothing: only for the countdown and the alarm. */
export function phoneMessage(h: HistoryEntry, config: Config, seconds: number): PhoneMessage | undefined {
  const door = config.sensors.find((s) => s.id === h.sensor)?.name ?? 'A door or window';
  if (h.event === 'countdown') return { title: `${door} opened`, message: `Countdown started. Disarm within ${seconds} seconds.`, data: COUNTDOWN };
  if (h.event === 'triggered') return { title: `ALARM: ${door} opened`, message: 'The alarm is going off.', data: ALARM };
  return undefined;
}

/**
 * Sends alerts to phones through Home Assistant and its app. Every phone Home Assistant knows gets them, unless it is
 * switched off in Settings.
 */
export class Phones {
  private known: Phone[] = [];
  /** false: Home Assistant has not told which phones there are yet. */
  private searched = false;

  constructor(
    private client: HomeAssistantClient,
    private getConfig: () => Config,
    private setConfig: (c: Config) => void,
    private retryMs = RETRY_MS,
  ) {
    client.on('status', (status) => {
      if (status === 'connected') this.refresh().catch(() => {});
      if (status === 'not_configured' || status === 'connecting') {
        this.known = []; // another Home Assistant
        this.searched = false;
      }
    });
  }

  /** Searches again, so a phone that was just added is there. */
  async list(): Promise<PhoneView[]> {
    await this.refresh();
    return this.views();
  }

  setOn(id: string, on: boolean): PhoneView[] {
    if (!this.known.some((p) => p.id === id)) throw new Error('Unknown phone');
    const config = this.getConfig();
    const off = (config.phonesOff ?? []).filter((p) => p !== id);
    this.setConfig({ ...config, phonesOff: on ? off : [...off, id] });
    return this.views();
  }

  async test(id: string): Promise<void> {
    if (!this.known.some((p) => p.id === id)) throw new Error('Unknown phone');
    await this.send(id, { title: 'Home Guard test', message: 'Alerts reach this phone.', data: COUNTDOWN });
  }

  /** Sends to every phone that is on. Tries again while `wanted` holds, such as when the connection is lost. */
  async sendAll(message: PhoneMessage, wanted: () => boolean): Promise<void> {
    const done = new Set<string>();
    while (wanted()) {
      // A phone may have been added since the last search. A slow answer must not hold up the alert.
      await this.refresh(LIST_MS).catch(() => {});
      if (!wanted()) return;
      const left = () => this.views().filter((p) => p.on && !done.has(p.id));
      await Promise.all(
        left().map(async ({ id }) => {
          try {
            await this.send(id, message);
            done.add(id);
          } catch (err) {
            console.warn(`[phones] ${id}: ${(err as Error).message}`);
            if (err instanceof NoAnswer) done.add(id); // it may have arrived, so don't send it twice
          }
        }),
      );
      if (this.searched && !left().length) return;
      await new Promise((resolve) => setTimeout(resolve, this.retryMs));
    }
  }

  private views(): PhoneView[] {
    const off = new Set(this.getConfig().phonesOff);
    return this.known.map((p) => ({ ...p, on: !off.has(p.id) }));
  }

  private async refresh(limit?: number): Promise<void> {
    this.known = phonesFrom(await this.client.request({ type: 'get_services' }, limit));
    this.searched = true;
  }

  private send(id: string, { title, message, data }: PhoneMessage): Promise<unknown> {
    return this.client.request({ type: 'call_service', domain: 'notify', service: id, service_data: { title, message, data } });
  }
}

export function startPhones(core: AlarmCore, phones: Phones, getConfig: () => Config): void {
  core.on('history', (h: HistoryEntry) => {
    const { countdownSeconds, state } = core.snapshot();
    const message = phoneMessage(h, getConfig(), countdownSeconds);
    if (message) void phones.sendAll(message, () => core.snapshot().state === state);
  });
}
