import { ChildProcess, execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlarmCore } from './alarm.js';
import { Config, Snapshot, Speaker } from './types.js';

const SOUNDS = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'sounds');

/** Percent. Quiet, but heard in the same room. */
const COUNTDOWN_VOLUME = 25;

const RETRY_MS = 2_000;

type Sound = 'alarm' | 'countdown' | 'test';

/**
 * Plays the alarm on HomePods and AirPlay speakers without Apple Music: it streams the
 * core's own sound files over AirPlay with pyatv's atvremote (https://pyatv.dev).
 *
 *   countdown -> a soft chime every 4 seconds, as a reminder to disarm    triggered -> siren at full volume, looped
 *   anything else -> stop
 *
 * Needs on each HomePod's home: Home app > Home Settings > Allow Speaker & TV Access >
 * Everyone on this network. Speakers are chosen in Settings > Siren and speakers.
 */
export function startSpeakers(core: AlarmCore, getConfig: () => Config): void {
  let playing: Sound | null = null;
  let procs: ChildProcess[] = [];

  const stop = () => {
    playing = null;
    procs.forEach((p) => p.kill());
    procs = [];
  };

  const playOn = (speaker: Speaker, sound: Sound, volume: number) => {
    const args = playArgs(speaker, sound, volume);
    const proc = spawn('atvremote', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(proc);
    proc.stderr?.on('data', (d) => console.warn(`[speakers] ${speaker.id}: ${String(d).trim()}`));
    proc.on('error', (err) => console.warn(`[speakers] cannot run atvremote: ${err.message}. Install pyatv.`));
    proc.on('exit', (code) => {
      const stopped = !procs.includes(proc);
      procs = procs.filter((p) => p !== proc);
      if (stopped) return;
      // Loop the sound for as long as the state lasts. Wait a little before trying again after a failure.
      const again = () => playing === sound && playOn(speaker, sound, volume);
      if (code === 0) again();
      else setTimeout(again, RETRY_MS);
    });
  };

  const play = (sound: Sound) => {
    if (playing === sound) return;
    stop();
    playing = sound;
    const { speakers = [] } = getConfig();
    for (const s of speakers) playOn(s, sound, sound === 'alarm' ? s.alarmVolume ?? 100 : s.countdownVolume ?? COUNTDOWN_VOLUME);
  };

  core.on('change', (s: Snapshot) => {
    if (s.state === 'triggered') play('alarm');
    else if (s.state === 'countdown') play('countdown');
    else stop();
  });
}

/** Arguments for atvremote. It exits with an error code when the speaker is missing or refuses. */
function playArgs(speaker: Speaker, sound: Sound, volume: number): string[] {
  return [
    ...(speaker.address ? ['-s', speaker.address] : []),
    '--id', speaker.id,
    `set_volume=${volume}`,
    `stream_file=${join(SOUNDS, `${sound}.wav`)}`,
  ];
}

type FoundDevice = {
  name: string;
  identifier: string;
  device_info?: { operating_system?: string };
  services?: { protocol: string }[];
};

/** HomePods and AirPlay speakers on the network, by name. Takes about 5 seconds. */
export async function findSpeakers(): Promise<Speaker[]> {
  const { stdout } = await run('atvscript', ['scan'], 20_000);
  return speakersFromScan(stdout);
}

/** Reads atvscript's answer. Leaves out Macs, and TVs that can't play a sound file (no "raop"). */
export function speakersFromScan(json: string): Speaker[] {
  const { devices = [] } = JSON.parse(json) as { devices?: FoundDevice[] };
  return devices
    .filter((d) => d.identifier && d.services?.some((s) => s.protocol === 'raop') && d.device_info?.operating_system !== 'MacOS')
    .map((d) => ({ id: d.identifier, name: d.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Plays the countdown chime once, as loud as in a countdown. Rejects with a message for the settings screen. */
export async function testSpeaker(speaker: Speaker): Promise<void> {
  try {
    await run('atvremote', playArgs(speaker, 'test', speaker.countdownVolume ?? COUNTDOWN_VOLUME), 30_000);
  } catch (err) {
    console.warn(`[speakers] test on ${speaker.name}: ${(err as Error).message}`);
    throw new Error(playProblem((err as Error).message));
  }
}

export function playProblem(output: string): string {
  if (/ENOENT/.test(output)) return 'pyatv is not installed on the core';
  if (/could not find any/i.test(output)) return 'Not found on the network';
  if (/authenticat|credentials|password|forbidden|\b(401|403|470)\b/i.test(output)) {
    return 'Refused. In the Home app: Home Settings > Allow Speaker & TV Access > Everyone on this network';
  }
  return 'It did not play';
}

function run(command: string, args: string[], timeout: number): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve({ stdout })));
  });
}
