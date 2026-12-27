import { ChildProcess, execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlarmCore } from './alarm.js';
import { Config, Snapshot, Sounds, Speaker, Volumes } from './types.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
export const SOUNDS_DIR = join(ROOT, 'sounds');

/** Files in sounds/, made by sounds/make.py: <alarm or countdown>-<id>.wav. The first one is the default. */
export const SOUNDS = {
  countdown: [
    { id: 'bells', name: 'Bells' },
    { id: 'marimba', name: 'Marimba' },
    { id: 'harp', name: 'Harp' },
    { id: 'ping', name: 'Ping' },
  ],
  alarm: [
    { id: 'mixed', name: 'Mixed' },
    { id: 'wail', name: 'Wail' },
    { id: 'twotone', name: 'Two-tone' },
    { id: 'beeps', name: 'Beeps' },
  ],
};

/** The chime is quiet, but heard in the same room. */
const DEFAULT_VOLUMES: Volumes = { alarm: 100, countdown: 25 };
/** Test plays the chime this much louder, so it isn't missed. */
const TEST_LOUDER = 15;

const RETRY_MS = 2_000;
const TEST_MS = 30_000;
/** play.py gives up on putting the volume back after 8 seconds. */
const STOP_MS = 12_000;
/** How long a new sound waits for the last one to put the volume back. */
const HURRY_MS = 3_000;

type Order = { volume: number; file: string };

/**
 * Plays sounds on HomePods and AirPlay speakers without Apple Music: play.py streams the core's own sound files over
 * AirPlay with pyatv (https://pyatv.dev), and puts the speakers back to their own volume afterwards.
 *
 * Only one play.py runs at a time. A second one would take the first one's volume for the speaker's own, or the first
 * one could turn the volume down during the second one's siren.
 */
export class Player {
  private proc?: ChildProcess;
  private looping = false;
  private ending = false;
  private wanted?: { speakers: Speaker[]; order: Order };
  private lastTest: Promise<unknown> = Promise.resolve();

  constructor(private readonly command = ['python3', join(ROOT, 'play.py')]) {}

  /** Repeats a sound until stop(), instead of the one that plays now. */
  play(speakers: Speaker[], order: Order): void {
    this.wanted = { speakers, order };
    if (!this.proc) this.loop();
    else if (this.looping && !this.ending) this.proc.stdin?.write(`${JSON.stringify(order)}\n`);
    else this.end(HURRY_MS);
  }

  stop(): void {
    if (!this.wanted) return; // leaves a test alone
    this.wanted = undefined;
    this.end(STOP_MS);
  }

  /** Plays a sound once. Rejects with play.py's error output. */
  test(speaker: Speaker, order: Order): Promise<void> {
    const run = this.lastTest.then(() => this.once(speaker, order));
    this.lastTest = run.catch(() => undefined);
    return run;
  }

  private async once(speaker: Speaker, order: Order): Promise<void> {
    while (this.proc && !this.wanted) await new Promise((resolve) => this.proc?.once('close', resolve));
    if (this.wanted) throw new Error('The alarm is on');
    const { proc, errors } = this.start([speaker], order, true);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      this.end(STOP_MS);
    }, TEST_MS);
    const code = await new Promise((resolve) => proc.once('close', resolve));
    clearTimeout(timer);
    if (late) throw new Error(`No answer in ${TEST_MS / 1000} seconds`);
    if (code !== 0) throw new Error(errors.join(''));
  }

  private loop(): void {
    if (!this.wanted || this.proc) return;
    const { speakers, order } = this.wanted;
    if (!speakers.length) return;
    const { proc } = this.start(speakers, order, false);
    proc.stderr?.on('data', (d) => console.warn(`[speakers] ${String(d).trim()}`));
  }

  private start(speakers: Speaker[], order: Order, once: boolean): { proc: ChildProcess; errors: string[] } {
    const list = speakers.map(({ id, address }) => ({ id, address: address ?? '' }));
    const [command, ...args] = this.command;
    const proc = spawn(command, [...args, JSON.stringify({ speakers: list, ...order, once })], { stdio: ['pipe', 'ignore', 'pipe'] });
    this.proc = proc;
    this.looping = !once;
    this.ending = false;
    const errors: string[] = [];
    proc.stderr?.on('data', (d) => errors.push(String(d)) > 50 && errors.shift());
    proc.stdin?.on('error', () => {}); // it stopped just before an order: "close" starts it again
    proc.on('error', (err) => {
      errors.push(err.message);
      console.warn(`[speakers] cannot run play.py: ${err.message}. Install Python and pyatv.`);
    });
    proc.on('close', () => {
      const asked = this.ending || once;
      this.proc = undefined;
      // The sound lasts as long as the state does, also when play.py breaks
      if (asked) this.loop();
      else setTimeout(() => this.loop(), RETRY_MS);
    });
    return { proc, errors };
  }

  /** Lets play.py stop the sound and put the volume back, or ends it when that takes too long. */
  private end(limit: number): void {
    const { proc } = this;
    if (!proc) return;
    this.ending = true;
    proc.stdin?.end();
    const timer = setTimeout(() => proc.kill('SIGKILL'), limit);
    proc.once('close', () => clearTimeout(timer));
  }
}

const player = new Player();

/**
 *   countdown -> a soft chime every 2 seconds, as a reminder to disarm    triggered -> siren
 *   anything else -> stop
 *
 * Needs on each HomePod's home: Home app > Home Settings > Speakers & TV >
 * Anyone On the Same Network. Speakers are chosen in Settings > Siren and speakers.
 */
export function startSpeakers(core: AlarmCore, getConfig: () => Config, on = player): void {
  let playing: keyof Sounds | undefined;
  core.on('change', (s: Snapshot) => {
    const sound = s.state === 'triggered' ? 'alarm' : s.state === 'countdown' ? 'countdown' : undefined;
    if (sound === playing) return;
    playing = sound;
    if (!sound) return on.stop();
    const config = getConfig();
    on.play(config.speakers ?? [], { volume: volumesOf(config)[sound], file: soundFile(config, sound) });
  });
}

export function soundsOf(config: Config): Sounds {
  const pick = (sound: keyof Sounds) => (SOUNDS[sound].find((s) => s.id === config.sounds?.[sound]) ?? SOUNDS[sound][0]).id;
  return { alarm: pick('alarm'), countdown: pick('countdown') };
}

/** Takes ids from the settings screen. */
export function withSounds(config: Config, wanted: Partial<Record<keyof Sounds, unknown>>): Config {
  const sounds = soundsOf(config);
  for (const sound of ['alarm', 'countdown'] as const) {
    if (wanted[sound] === undefined) continue;
    const found = SOUNDS[sound].find((s) => s.id === wanted[sound]);
    if (!found) throw new Error('Unknown sound');
    sounds[sound] = found.id;
  }
  return { ...config, sounds };
}

function soundFile(config: Config, sound: keyof Sounds): string {
  return join(SOUNDS_DIR, `${sound}-${soundsOf(config)[sound]}.wav`);
}

export function volumesOf(config: Config): Volumes {
  return { ...DEFAULT_VOLUMES, ...config.volumes };
}

/** Takes percentages from the settings screen. Never 0: a silent siren should be a speaker switched off. */
export function withVolumes(config: Config, wanted: Partial<Record<keyof Volumes, unknown>>): Config {
  const old = volumesOf(config);
  const pick = (v: unknown, now: number) => (Number.isFinite(v) ? Math.min(100, Math.max(5, Math.round(v as number))) : now);
  return { ...config, volumes: { alarm: pick(wanted.alarm, old.alarm), countdown: pick(wanted.countdown, old.countdown) } };
}

type FoundDevice = {
  name: string;
  identifier: string;
  device_info?: { operating_system?: string; model?: string };
  services?: { protocol: string }[];
};

export type FoundSpeaker = { id: string; name: string; homePod: boolean };

/** HomePods and AirPlay speakers on the network, by name. Takes about 5 seconds. */
export async function findSpeakers(): Promise<FoundSpeaker[]> {
  const { stdout } = await run('atvscript', ['scan'], 20_000);
  return speakersFromScan(stdout);
}

/** Reads atvscript's answer. Leaves out Macs, and TVs that can't play a sound file (no "raop"). */
export function speakersFromScan(json: string): FoundSpeaker[] {
  const { devices = [] } = JSON.parse(json) as { devices?: FoundDevice[] };
  return devices
    .filter((d) => d.identifier && d.services?.some((s) => s.protocol === 'raop') && d.device_info?.operating_system !== 'MacOS')
    .map((d) => ({ id: d.identifier, name: d.name, homePod: d.device_info?.model?.startsWith('HomePod') ?? false }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Adds HomePods that are new here. Returns undefined when there are none. */
export function withNewHomePods(config: Config, found: FoundSpeaker[]): Config | undefined {
  const { speakers = [], speakersOff = [] } = config;
  const known = new Set([...speakers.map((s) => s.id), ...speakersOff]);
  const added = found.filter((s) => s.homePod && !known.has(s.id)).map(({ id, name }) => ({ id, name }));
  return added.length ? { ...config, speakers: [...speakers, ...added] } : undefined;
}

/** Switches a speaker on or off, and remembers "off" so it isn't added again. */
export function withSpeaker(config: Config, id: string, name: string, on: boolean): Config {
  const { speakers = [], speakersOff = [] } = config;
  const known = speakers.find((s) => s.id === id);
  return {
    ...config,
    speakers: on ? (known ? speakers : [...speakers, { id, name }]) : speakers.filter((s) => s.id !== id),
    speakersOff: on ? speakersOff.filter((s) => s !== id) : [...new Set([...speakersOff, id])],
  };
}

/** Looks for new HomePods now and every hour, so the siren works without any setup. */
export function watchForHomePods(getConfig: () => Config, setConfig: (c: Config) => void): void {
  const look = async () => {
    try {
      const found = await findSpeakers();
      const updated = withNewHomePods(getConfig(), found);
      if (!updated) return;
      setConfig(updated);
      console.log(`[speakers] using ${updated.speakers?.map((s) => s.name).join(', ')}`);
    } catch (err) {
      console.warn(`[speakers] search: ${(err as Error).message}`);
    }
  };
  void look();
  setInterval(look, 60 * 60_000).unref();
}

/** Plays the countdown chime once, a bit louder than in a countdown. Rejects with a message for the settings screen. */
export async function testSpeaker(speaker: Speaker, config: Config): Promise<void> {
  const volume = Math.min(100, volumesOf(config).countdown + TEST_LOUDER);
  try {
    await player.test(speaker, { volume, file: soundFile(config, 'countdown') });
  } catch (err) {
    console.warn(`[speakers] test on ${speaker.name}: ${(err as Error).message}`);
    throw new Error(playProblem((err as Error).message));
  }
}

export function playProblem(output: string): string {
  // Indented lines are code from a stack trace, where words such as "credentials" mean nothing
  const lines = output.split('\n').filter((line) => line && !/^(\s|Command failed)/.test(line));
  const said = lines.join('\n');
  if (/ENOENT|No module named/.test(output)) return 'pyatv is not installed on the core';
  if (/could not find any/i.test(output)) return 'Not found on the network';
  if (/authenticat|credentials|password|forbidden|\b(401|403|470)\b/i.test(said)) {
    return 'Refused. In the Home app: Home Settings > Speakers & TV > Anyone On the Same Network';
  }
  const reason = lines.at(-1)?.replace(/^[\w.]+\.(?=\w+(:|$))/, '').slice(0, 120);
  return reason ? `It did not play (${reason})` : 'It did not play';
}

function run(command: string, args: string[], timeout: number): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout }, (err, stdout, stderr) => {
      if (!err) resolve({ stdout });
      else reject(new Error(err.killed ? `No answer in ${timeout / 1000} seconds` : `${err.message}\n${stderr}`));
    });
  });
}
