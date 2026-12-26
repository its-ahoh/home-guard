import { ChildProcess, execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlarmCore } from './alarm.js';
import { Config, Snapshot, Speaker, Volumes } from './types.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

/** The chime is quiet, but heard in the same room. */
const DEFAULT_VOLUMES: Volumes = { alarm: 100, countdown: 25 };

const RETRY_MS = 2_000;

type Sound = 'alarm' | 'countdown' | 'test';

/**
 * Plays the alarm on HomePods and AirPlay speakers without Apple Music: it streams the
 * core's own sound files over AirPlay with play.py, which uses pyatv (https://pyatv.dev).
 *
 *   countdown -> a soft chime every 2 seconds, as a reminder to disarm    triggered -> siren, looped
 *   anything else -> stop
 *
 * Needs on each HomePod's home: Home app > Home Settings > Speakers & TV >
 * Anyone On the Same Network. Speakers are chosen in Settings > Siren and speakers.
 */
export function startSpeakers(core: AlarmCore, getConfig: () => Config): void {
  let playing: Sound | null = null;
  let procs: ChildProcess[] = [];

  const stop = () => {
    playing = null;
    procs.forEach((p) => p.kill());
    procs = [];
  };

  const playOn = (speaker: Speaker, sound: 'alarm' | 'countdown') => {
    const args = playArgs(speaker, sound, volumesOf(getConfig())[sound]);
    const proc = spawn('python3', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(proc);
    proc.stderr?.on('data', (d) => console.warn(`[speakers] ${speaker.id}: ${String(d).trim()}`));
    proc.on('error', (err) => console.warn(`[speakers] cannot run play.py: ${err.message}. Install Python and pyatv.`));
    proc.on('exit', (code) => {
      const stopped = !procs.includes(proc);
      procs = procs.filter((p) => p !== proc);
      if (stopped) return;
      // Loop the sound for as long as the state lasts. Wait a little before trying again after a failure.
      const again = () => playing === sound && playOn(speaker, sound);
      if (code === 0) again();
      else setTimeout(again, RETRY_MS);
    });
  };

  const play = (sound: 'alarm' | 'countdown') => {
    if (playing === sound) return;
    stop();
    playing = sound;
    const { speakers = [] } = getConfig();
    for (const s of speakers) playOn(s, sound);
  };

  core.on('change', (s: Snapshot) => {
    if (s.state === 'triggered') play('alarm');
    else if (s.state === 'countdown') play('countdown');
    else stop();
  });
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

/** Runs play.py. It exits with an error code when the speaker is missing or refuses. */
function playArgs(speaker: Speaker, sound: Sound, volume: number): string[] {
  return [join(ROOT, 'play.py'), speaker.id, speaker.address ?? '', String(volume), join(ROOT, 'sounds', `${sound}.wav`)];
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

/** Plays the countdown chime once, as loud as in a countdown. Rejects with a message for the settings screen. */
export async function testSpeaker(speaker: Speaker, volume: number): Promise<void> {
  try {
    await run('python3', playArgs(speaker, 'test', volume), 30_000);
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
