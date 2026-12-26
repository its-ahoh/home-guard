import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playProblem, speakersFromScan } from '../src/speakers.js';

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
  assert.match(playProblem('spawn atvremote ENOENT'), /not installed/);
  assert.equal(playProblem('something else'), 'It did not play');
  assert.equal(playProblem('Traceback:\n  File "a.py", line 1, in verify_credentials\nTypeError: wrong arguments'), 'It did not play');
});
