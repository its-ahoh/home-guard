import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Player, playProblem, SOUNDS, SOUNDS_DIR, soundsOf, speakersFromScan, volumesOf, withSounds, withVolumes } from '../src/speakers.js';
import { Config } from '../src/types.js';

const device = (name: string, os: string, protocols: string[]) => ({
  name,
  identifier: `id-${name}`,
  device_info: { operating_system: os, model: name === 'Kitchen' ? 'HomePodMini' : 'Unknown' },
  services: protocols.map((protocol) => ({ protocol, port: 7000 })),
});

test('lists speakers that can play a file, and no Macs', () => {
  const json = JSON.stringify({
    result: 'success',
    devices: [device('Kitchen', 'TvOS', ['airplay', 'raop']), device('Laptop', 'MacOS', ['airplay', 'raop']), device('TV', 'Unknown', ['airplay']), device('Den', 'TvOS', ['raop'])],
  });
  assert.deepEqual(speakersFromScan(json), [{ id: 'id-Den', name: 'Den', homePod: false }, { id: 'id-Kitchen', name: 'Kitchen', homePod: true }]);
  assert.deepEqual(speakersFromScan('{"result":"success"}'), []);
});

test('says why a speaker did not play', () => {
  assert.match(playProblem('ERROR Could not find any Apple TV on current network'), /Not found/);
  assert.match(playProblem('Authentication error: not authenticated'), /Refused/);
  assert.match(playProblem('spawn python3 ENOENT'), /not installed/);
  assert.match(playProblem("Command failed: python3 play.py\nModuleNotFoundError: No module named 'pyatv'"), /not installed/);
  assert.equal(playProblem('Command failed: python3 play.py a b\n'), 'It did not play');
  assert.equal(playProblem('No answer in 30 seconds'), 'It did not play (No answer in 30 seconds)');
  assert.equal(playProblem('Traceback:\n  File "a.py", line 1, in verify_credentials\nlib.errors.HttpError: code 400\n'), 'It did not play (HttpError: code 400)');
});

test('keeps the volumes between 5 and 100, and changes only the one that was moved', () => {
  const config = { speakers: [] } as unknown as Config;
  assert.deepEqual(volumesOf(config), { alarm: 100, countdown: 25 });
  const quieter = withVolumes(config, { alarm: 60 });
  assert.deepEqual(quieter.volumes, { alarm: 60, countdown: 25 });
  assert.deepEqual(withVolumes(quieter, { countdown: 0, alarm: 'loud' }).volumes, { alarm: 60, countdown: 5 });
  assert.deepEqual(withVolumes(quieter, { countdown: 400, alarm: null }).volumes, { alarm: 60, countdown: 100 });
});

test('has a file for every sound, and takes only sounds it knows', () => {
  for (const sound of ['alarm', 'countdown'] as const) {
    for (const { id } of SOUNDS[sound]) assert.ok(existsSync(join(SOUNDS_DIR, `${sound}-${id}.wav`)), `${sound}-${id}`);
  }
  const config = { speakers: [] } as unknown as Config;
  assert.deepEqual(soundsOf(config), { alarm: 'mixed', countdown: 'bells' });
  assert.deepEqual(withSounds(config, { alarm: 'wail' }).sounds, { alarm: 'wail', countdown: 'bells' });
  assert.throws(() => withSounds(config, { alarm: 'harp' }), /Unknown sound/);
  assert.deepEqual(soundsOf({ ...config, sounds: { alarm: 'gone', countdown: 'harp' } }), { alarm: 'mixed', countdown: 'harp' });
});

/** Stands in for play.py: writes down what it is told, and takes a moment to put the volume back. */
function fakePlayer() {
  const dir = mkdtempSync(join(tmpdir(), 'home-guard-'));
  const log = join(dir, 'log');
  writeFileSync(log, '');
  writeFileSync(
    join(dir, 'play.mjs'),
    `import { appendFileSync } from 'node:fs';
const log = (text) => appendFileSync(${JSON.stringify(log)}, text + '\\n');
const order = JSON.parse(process.argv[2]);
const leave = (code) => setTimeout(() => { log('restored'); process.exit(code); }, 100);
log((order.once ? 'test ' : 'start ') + order.file + ' on ' + order.speakers.map((s) => s.id));
if (order.file === 'crash') process.exit(1);
if (order.file === 'refused') { console.error('HttpError: code 400'); leave(1); }
else if (order.once && order.file !== 'long') leave(0);
else {
  process.stdin.on('data', (d) => log('switch ' + JSON.parse(d).file));
  process.stdin.on('end', () => leave(0));
}`,
  );
  return { player: new Player([process.execPath, join(dir, 'play.mjs')]), lines: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

const den = { id: 'den', name: 'Den' };
const order = (file: string) => ({ volume: 25, file });

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), 'took too long');
}

test('goes from the chime to the siren in one run, and puts the volume back once', async () => {
  const { player, lines } = fakePlayer();
  player.play([den, { id: 'hall', name: 'Hall' }], order('chime'));
  await until(() => lines().length === 1);
  player.play([den], order('siren'));
  await until(() => lines().length === 2);
  player.stop();
  await until(() => lines().length === 3);
  assert.deepEqual(lines(), ['start chime on den,hall', 'switch siren', 'restored']);
});

test('an alarm ends a test, and waits until the volume is back', async () => {
  const { player, lines } = fakePlayer();
  const testing = player.test(den, order('long'));
  await until(() => lines().length === 1);
  player.stop(); // any other change of state leaves the test alone
  player.play([den], order('siren'));
  await testing;
  await until(() => lines().length === 3);
  await assert.rejects(player.test(den, order('chime')), /alarm is on/);
  player.stop();
  await until(() => lines().length === 4);
  assert.deepEqual(lines(), ['test long on den', 'restored', 'start siren on den', 'restored']);
});

test('tests run one after the other, and say why one failed', async () => {
  const { player, lines } = fakePlayer();
  const first = player.test(den, order('chime'));
  const second = player.test({ id: 'hall', name: 'Hall' }, order('refused'));
  await first;
  await assert.rejects(second, /code 400/);
  assert.deepEqual(lines(), ['test chime on den', 'restored', 'test refused on hall', 'restored']);
  await assert.rejects(new Player(['no-such-program']).test(den, order('chime')), /ENOENT/);
});

test('starts again when play.py breaks during an alarm', async () => {
  const { player, lines } = fakePlayer();
  player.play([den], order('crash'));
  await until(() => lines().length === 2);
  player.stop();
});
