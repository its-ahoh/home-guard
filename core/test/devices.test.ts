import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addUser, deviceId, FirstPairing, newDevice } from '../src/devices.js';
import { withNewHomePods, withSpeaker } from '../src/speakers.js';
import { newConfig } from '../src/store.js';

test('the log code pairs only the first personal device', () => {
  const config = newConfig();
  const pairing = new FirstPairing(() => config);
  newDevice(config, 'Hall screen', 'shared');
  assert.equal(pairing.open, true);
  assert.equal(pairing.check(pairing.code), undefined);
  newDevice(config, 'My phone', 'personal');
  assert.equal(pairing.open, false);
  assert.match(pairing.check(pairing.code) ?? '', /already paired/);
});

test('five wrong codes block even the right one for a minute', () => {
  let now = 0;
  const pairing = new FirstPairing(() => newConfig(), () => now);
  for (let i = 0; i < 5; i++) assert.equal(pairing.check('nope'), 'Wrong code');
  assert.match(pairing.check(pairing.code) ?? '', /Too many/);
  now = 60_000;
  assert.equal(pairing.check(pairing.code.replace('-', ' ')), undefined);
});

test('names and PINs are checked, and ids do not reveal tokens', () => {
  const config = newConfig();
  assert.throws(() => newDevice(config, '  ', 'personal'), /name/);
  assert.throws(() => addUser(config, 'Alex', '12'), /4 to 8/);
  const device = newDevice(config, 'Tablet', 'shared');
  assert.ok(!device.token.includes(deviceId(device)));
});

test('HomePods are used by themselves until switched off; other speakers are not', () => {
  const pod = { id: 'a', name: 'Kitchen', homePod: true };
  const found = [pod, { id: 'b', name: 'TV', homePod: false }];
  const config = withNewHomePods(newConfig(), found);
  assert.deepEqual(config?.speakers, [{ id: 'a', name: 'Kitchen' }]);
  assert.equal(withNewHomePods(config!, found), undefined);
  const off = withSpeaker(config!, 'a', 'Kitchen', false);
  assert.deepEqual(off.speakers, []);
  assert.equal(withNewHomePods(off, found), undefined);
  assert.deepEqual(withSpeaker(off, 'a', 'Kitchen', true).speakersOff, []);
});
