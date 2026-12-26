import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addUser, deviceId, newDevice, Pairing, roleOf, setRole, toRole, withOwner } from '../src/devices.js';
import { withNewHomePods, withSpeaker } from '../src/speakers.js';
import { newConfig } from '../src/store.js';

function setup() {
  let config = newConfig();
  let now = 0;
  const pairing = new Pairing(() => config, (c) => (config = c), () => now);
  return { pairing, get config() { return config; }, set config(c) { config = c; }, wait: (ms: number) => (now += ms) };
}

test('the log code makes the first phone the owner, then stops working', () => {
  const s = setup();
  const token = s.pairing.redeem(s.pairing.firstCode, 'My phone');
  assert.deepEqual(s.config.devices.map((d) => [d.name, roleOf(d), d.token === token]), [['My phone', 'owner', true]]);
  assert.equal(s.pairing.open, false);
  assert.equal(s.pairing.redeem(s.pairing.firstCode, 'Same phone'), token, 'again within 10 minutes');
  s.wait(600_000);
  assert.throws(() => s.pairing.redeem(s.pairing.firstCode, 'Stranger'), /owner/);
  assert.equal(s.config.devices.length, 1);
});

test('five wrong codes block even the right one for a minute', () => {
  const s = setup();
  for (let i = 0; i < 5; i++) assert.throws(() => s.pairing.redeem('00000000' === s.pairing.firstCode ? '11111111' : '00000000', 'x'), /Wrong code/);
  assert.throws(() => s.pairing.redeem(s.pairing.firstCode, 'x'), /Too many/);
  s.wait(60_000);
  assert.ok(s.pairing.redeem(s.pairing.firstCode.replace('-', ' '), 'x'));
});

test('a link adds one device, keeps its role, and expires', () => {
  const s = setup();
  s.pairing.redeem(s.pairing.firstCode, 'My phone');
  const link = s.pairing.invite('Tablet', 'shared');
  assert.equal(s.config.devices.length, 1, 'not added until it is used');
  const token = s.pairing.redeem(link, 'ignored');
  assert.equal(s.pairing.redeem(link, 'ignored'), token);
  assert.deepEqual(s.config.devices.map((d) => [d.name, roleOf(d)])[1], ['Tablet', 'shared']);
  s.config = { ...s.config, devices: s.config.devices.slice(0, 1) };
  assert.throws(() => s.pairing.redeem(link, 'x'), /expired/, 'a removed device stays out');
  const late = s.pairing.invite('Phone', 'member');
  s.wait(600_000);
  assert.throws(() => s.pairing.redeem(late, 'x'), /expired/);
  assert.throws(() => s.pairing.redeem('made-up', 'x'), /expired/);
});

test('settings from before owners: the first personal device becomes the owner', () => {
  const config = newConfig();
  assert.equal(withOwner(config), undefined);
  newDevice(config, 'Hall', 'shared');
  newDevice(config, 'Mac', 'member');
  newDevice(config, 'Phone', 'member');
  const updated = withOwner(config)!;
  assert.deepEqual(updated.devices.map((d) => roleOf(d)), ['shared', 'owner', 'member']);
  assert.equal(withOwner(updated), undefined);
});

test('a role can change later, but one owner always stays', () => {
  let config = newConfig();
  const phone = newDevice(config, 'My phone', 'owner');
  const tablet = newDevice(config, 'Tablet', 'shared');
  const roles = () => config.devices.map(roleOf);
  assert.throws(() => setRole(config, phone, 'member'), /only owner/);
  assert.throws(() => setRole(config, phone, 'shared'), /only owner/);
  config = setRole(config, tablet, 'owner');
  assert.deepEqual(roles(), ['owner', 'owner']);
  config = setRole(config, config.devices[0], 'member');
  assert.deepEqual(roles(), ['member', 'owner']);
  assert.throws(() => setRole(config, config.devices[1], 'shared'), /only owner/);
  assert.deepEqual(config.devices.map((d) => d.token), [phone.token, tablet.token], 'stays paired');
  assert.throws(() => toRole('admin'), /role/);
});

test('names and PINs are checked, and ids do not reveal tokens', () => {
  const config = newConfig();
  assert.throws(() => newDevice(config, '  ', 'member'), /name/);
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
