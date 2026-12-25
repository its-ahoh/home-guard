import { EventEmitter } from 'node:events';
import { AlarmCore } from './alarm.js';
import { HaState, HaStatus, HomeAssistantClient } from './homeassistant.js';
import { Config, Sensor } from './types.js';

/** Home Assistant device classes that mean a door or window. ecobee contact sensors are "opening". */
const DEVICE_CLASSES = ['door', 'window', 'garage_door', 'opening'];

export type SensorView = Sensor & {
  watch: boolean;
  /** false: Home Assistant is unreachable, or it says the sensor is not responding. */
  available: boolean;
};

const isDoorOrWindow = (s: HaState) =>
  s.entity_id.startsWith('binary_sensor.') && DEVICE_CLASSES.includes(s.attributes.device_class ?? '');

/**
 * Feeds the alarm from Home Assistant: every door and window it has is found and watched
 * by itself, unless switched off in Settings. Found sensors are saved in the config, so
 * one that disappears still shows up as "Not responding".
 *
 * A sensor that stops responding keeps its last state: it neither starts the alarm nor
 * counts as closed. If it comes back open while armed, that starts the countdown.
 *
 * Event: 'change' when the list, a sensor's availability or the connection changes.
 */
export class HomeAssistantSensors extends EventEmitter {
  /** Last known state of each door or window: true = open. */
  private open = new Map<string, boolean>();
  private available = new Set<string>();
  /** Doors and windows Home Assistant has right now, responding or not. */
  private present = new Set<string>();

  constructor(
    private client: HomeAssistantClient,
    private core: AlarmCore,
    private getConfig: () => Config,
    private setConfig: (c: Config) => void,
  ) {
    super();
    client.on('states', (states: HaState[]) => this.replaceAll(states));
    client.on('state', (id: string, state: HaState | null) => {
      if (this.apply(id, state)) this.emit('change');
    });
    client.on('status', () => this.emit('change'));
    this.forgetUnwatched();
  }

  get status(): HaStatus {
    return this.client.status;
  }

  list(): SensorView[] {
    const connected = this.client.status === 'connected';
    return this.getConfig().sensors.map((s) => ({
      ...s,
      watch: s.watch !== false,
      available: connected && this.available.has(s.id),
    }));
  }

  /** Switches a sensor on or off. Off for one that Home Assistant no longer has removes it. */
  setWatch(id: string, watch: boolean): void {
    const config = this.getConfig();
    if (!config.sensors.some((s) => s.id === id)) throw new Error('Unknown sensor');
    if (this.core.snapshot().state !== 'disarmed') throw new Error('Disarm first');
    const gone = !watch && this.client.status === 'connected' && !this.present.has(id);
    this.setConfig({
      ...config,
      sensors: gone
        ? config.sensors.filter((s) => s.id !== id)
        : config.sensors.map((s) => (s.id === id ? { ...s, watch } : s)),
    });
    if (watch) this.report(id);
    else this.core.forgetSensor(id);
    this.emit('change');
  }

  private replaceAll(states: HaState[]): void {
    this.available.clear();
    this.present.clear();
    for (const s of states) this.apply(s.entity_id, s);
    for (const id of this.open.keys()) if (!this.present.has(id)) this.open.delete(id);
    this.emit('change');
  }

  /** Returns whether the list or a sensor's availability changed. */
  private apply(id: string, state: HaState | null): boolean {
    const known = this.getConfig().sensors.find((s) => s.id === id);
    if (!state || !isDoorOrWindow(state)) {
      if (!known) return false;
      this.open.delete(id);
      this.present.delete(id);
      return this.available.delete(id);
    }

    this.present.add(id);
    let changed = false;
    const name = state.attributes.friendly_name || id;
    if (known?.name !== name) {
      const config = this.getConfig();
      this.setConfig({
        ...config,
        sensors: known ? config.sensors.map((s) => (s.id === id ? { ...s, name } : s)) : [...config.sensors, { id, name }],
      });
      changed = true;
    }

    const responding = state.state === 'on' || state.state === 'off';
    if (responding !== this.available.has(id)) {
      if (responding) this.available.add(id);
      else this.available.delete(id);
      changed = true;
    }
    if (responding) {
      this.open.set(id, state.state === 'on');
      this.report(id);
    }
    return changed;
  }

  private report(id: string): void {
    const open = this.open.get(id);
    const sensor = this.getConfig().sensors.find((s) => s.id === id);
    if (open !== undefined && sensor && sensor.watch !== false) this.core.sensorChanged(id, open);
  }

  /** Clears saved open sensors that are no longer watched, such as after an upgrade. */
  private forgetUnwatched(): void {
    const watched = new Set(this.getConfig().sensors.filter((s) => s.watch !== false).map((s) => s.id));
    for (const id of this.core.snapshot().openSensors) if (!watched.has(id)) this.core.forgetSensor(id);
  }
}
