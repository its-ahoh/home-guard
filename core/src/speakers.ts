import { ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlarmCore } from './alarm.js';
import { Config, Snapshot } from './types.js';

const SOUNDS = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'sounds');

type Sound = 'alarm' | 'countdown';

/**
 * Plays the alarm on HomePods and AirPlay speakers without Apple Music: it streams the
 * core's own sound files over AirPlay with pyatv's atvremote (https://pyatv.dev).
 *
 *   countdown -> a beep every second    triggered -> siren at full volume, looped
 *   anything else -> stop
 *
 * Needs on each HomePod's home: Home app > Home Settings > Allow Speaker & TV Access >
 * Everyone on this network. Find speaker ids with: atvremote scan
 */
export function startSpeakers(core: AlarmCore, getConfig: () => Config): void {
  let playing: Sound | null = null;
  let procs: ChildProcess[] = [];

  const stop = () => {
    playing = null;
    procs.forEach((p) => p.kill());
    procs = [];
  };

  const playOn = (speaker: { id: string; address?: string }, sound: Sound, volume: number) => {
    const args = [
      ...(speaker.address ? ['-s', speaker.address] : []),
      '--id', speaker.id,
      `set_volume=${volume}`,
      `stream_file=${join(SOUNDS, `${sound}.wav`)}`,
    ];
    const proc = spawn('atvremote', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(proc);
    proc.stderr?.on('data', (d) => console.warn(`[speakers] ${speaker.id}: ${String(d).trim()}`));
    proc.on('error', (err) => console.warn(`[speakers] cannot run atvremote: ${err.message}. Install pyatv.`));
    proc.on('exit', () => {
      procs = procs.filter((p) => p !== proc);
      // Loop the sound for as long as the state lasts.
      if (playing === sound) playOn(speaker, sound, volume);
    });
  };

  const play = (sound: Sound) => {
    if (playing === sound) return;
    stop();
    playing = sound;
    const { speakers = [] } = getConfig();
    for (const s of speakers) playOn(s, sound, sound === 'alarm' ? s.alarmVolume ?? 100 : s.countdownVolume ?? 50);
  };

  core.on('change', (s: Snapshot) => {
    if (s.state === 'triggered') play('alarm');
    else if (s.state === 'countdown') play('countdown');
    else stop();
  });
}
