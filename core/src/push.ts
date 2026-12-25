import { AlarmCore } from './alarm.js';
import { Config, HistoryEntry } from './types.js';

type PushMessage = { title: string; body: string; urgent: boolean };

/**
 * Sends push alerts to every paired phone through Expo's push service
 * (https://docs.expo.dev/push-notifications/sending-notifications/), which covers iOS and Android.
 */
export function startPush(core: AlarmCore, getConfig: () => Config): void {
  const sensorName = (id?: string) => getConfig().sensors.find((s) => s.id === id)?.name ?? id ?? 'A sensor';
  let wrongPins: number[] = [];

  const message = (h: HistoryEntry): PushMessage | null => {
    switch (h.event) {
      case 'triggered':
        return { title: 'ALARM', body: `${sensorName(h.sensor)} opened. The alarm is going off.`, urgent: true };
      case 'countdown':
        return { title: 'Door or window opened', body: `${sensorName(h.sensor)} opened. Enter your PIN before the countdown ends.`, urgent: true };
      case 'wrong_pin': {
        const now = h.at;
        wrongPins = [...wrongPins.filter((t) => now - t < 5 * 60_000), now];
        return wrongPins.length === 3
          ? { title: 'Wrong PIN entered 3 times', body: 'Someone entered a wrong PIN 3 times in 5 minutes.', urgent: true }
          : null;
      }
      case 'armed':
        return { title: 'Armed', body: `Home Guard is armed${h.mode ? ` (${h.mode})` : ''}${h.by ? ` by ${h.by}` : ''}.`, urgent: false };
      case 'disarmed':
        return { title: 'Disarmed', body: `Home Guard was disarmed${h.by ? ` by ${h.by}` : ''}.`, urgent: false };
      default:
        return null;
    }
  };

  core.on('history', (h: HistoryEntry) => {
    const msg = message(h);
    if (msg) void send(getConfig(), msg);
  });
}

async function send(config: Config, msg: PushMessage): Promise<void> {
  const tokens = config.devices.map((d) => d.pushToken).filter((t): t is string => Boolean(t));
  if (tokens.length === 0) return;
  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(
        tokens.map((to) => ({
          to,
          title: msg.title,
          body: msg.body,
          sound: 'default',
          priority: msg.urgent ? 'high' : 'normal',
          channelId: msg.urgent ? 'alarm' : 'default',
        })),
      ),
    });
    if (!res.ok) console.warn('[push] Expo push failed:', res.status, await res.text());
  } catch (err) {
    console.warn('[push] could not reach Expo push service:', (err as Error).message);
  }
}
