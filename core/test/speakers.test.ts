import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playProblem, speakersFromScan, volumesOf, withVolumes } from '../src/speakers.js';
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
