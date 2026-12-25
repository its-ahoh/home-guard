import { randomBytes, randomInt } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Config, HistoryEntry, Snapshot } from './types.js';

/** Files under the data folder: config.json, state.json, history.jsonl, hap/ (HomeKit pairing). */
export class Store {
  private cached: { config: Config; mtimeMs: number } | undefined;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  get hapDir(): string {
    return join(this.dir, 'hap');
  }

  /** First start: creates the settings. Never touches existing ones. */
  ensureConfig(): void {
    if (!existsSync(join(this.dir, 'config.json'))) this.saveConfig(newConfig());
  }

  /** Reads the file again only when it changed, so what the CLI adds works without a restart. */
  loadConfig(): Config {
    const file = join(this.dir, 'config.json');
    if (!existsSync(file)) {
      throw new Error(`No config at ${file}. Run "npm run cli -- init" first.`);
    }
    const { mtimeMs } = statSync(file);
    if (this.cached?.mtimeMs !== mtimeMs) {
      this.cached = { config: JSON.parse(readFileSync(file, 'utf8')) as Config, mtimeMs };
    }
    return this.cached.config;
  }

  saveConfig(config: Config): void {
    this.cached = undefined;
    this.writeAtomic('config.json', JSON.stringify(config, null, 2));
  }

  loadState(): Snapshot | undefined {
    const file = join(this.dir, 'state.json');
    if (!existsSync(file)) return undefined;
    const state = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
    // Older versions had a Night mode. It did the same as Home.
    if ((state.mode as string) === 'night') state.mode = 'home';
    return state;
  }

  saveState(snapshot: Snapshot): void {
    this.writeAtomic('state.json', JSON.stringify(snapshot));
  }

  appendHistory(entry: HistoryEntry): void {
    appendFileSync(join(this.dir, 'history.jsonl'), JSON.stringify(entry) + '\n');
  }

  /** Newest first. */
  readHistory(limit: number): HistoryEntry[] {
    const file = join(this.dir, 'history.jsonl');
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).reverse().map((l) => JSON.parse(l) as HistoryEntry);
  }

  private writeAtomic(name: string, data: string): void {
    const tmp = join(this.dir, `.${name}.tmp`);
    writeFileSync(tmp, data, { mode: 0o600 }); // config.json holds tokens
    renameSync(tmp, join(this.dir, name));
  }
}

export function newConfig(name = 'Home Guard'): Config {
  const mac = Array.from(randomBytes(6), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  const n = (len: number) => String(randomInt(10 ** len)).padStart(len, '0');
  return {
    name,
    sensors: [],
    speakers: [],
    users: [],
    devices: [],
    defaults: { leaveSeconds: 60, countdownSeconds: 30 },
    homekit: { username: mac, pincode: `${n(3)}-${n(2)}-${n(3)}`, port: 51826 },
    api: { port: 8580 },
  };
}
