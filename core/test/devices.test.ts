import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addUser, deviceId, newDevice, Pairing, withAdmin } from '../src/devices.js';
import { withNewHomePods, withSpeaker } from '../src/speakers.js';
import { newConfig } from '../src/store.js';

const personal = { kind: 'personal', admin: false } as const;

function setup() {
  let config = newConfig();
  let now = 0;
  const pairing = new Pairing(() => config, (c) => (config = c), () => now);
  return { pairing, get config() { return config; }, set config(c) { config = c; }, wait: (ms: number) => (now += ms) };
}

test('the log code makes the first phone the admin, then stops working', () => {
  const s = setup();
  const token = s.pairing.redeem(s.pairing.firstCode, 'My phone');
  assert.deepEqual(s.config.devices.map((d) => [d.name, d.admin, d.token === token]), [['My phone', true, true]]);
  assert.equal(s.pairing.open, false);
  assert.equal(s.pairing.redeem(s.pairing.firstCode, 'Same phone'), token, 'again within 10 minutes');
  s.wait(600_000);
  assert.throws(() => s.pairing.redeem(s.pairing.firstCode, 'Stranger'), /admin/);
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
  const link = s.pairing.invite('Tablet', { kind: 'shared', admin: true });
  assert.equal(s.config.devices.length, 1, 'not added until it is used');
  const token = s.pairing.redeem(link, 'ignored');
  assert.equal(s.pairing.redeem(link, 'ignored'), token);
  assert.deepEqual(s.config.devices.map((d) => [d.name, d.kind, Boolean(d.admin)])[1], ['Tablet', 'shared', false]);
  s.config = { ...s.config, devices: s.config.devices.slice(0, 1) };
  assert.throws(() => s.pairing.redeem(link, 'x'), /expired/, 'a removed device stays out');
  const late = s.pairing.invite('Phone', personal);
  s.wait(600_000);
  assert.throws(() => s.pairing.redeem(late, 'x'), /expired/);
  assert.throws(() => s.pairing.redeem('made-up', 'x'), /expired/);
});

test('settings from before admins: the first personal device becomes the admin', () => {
  const config = newConfig();
  assert.equal(withAdmin(config), undefined);
  newDevice(config, 'Hall', { kind: 'shared', admin: false });
  newDevice(config, 'Mac', personal);
  newDevice(config, 'Phone', personal);
  const updated = withAdmin(config)!;
  assert.deepEqual(updated.devices.map((d) => Boolean(d.admin)), [false, true, false]);
  assert.equal(withAdmin(updated), undefined);
});

test('names and PINs are checked, and ids do not reveal tokens', () => {
  const config = newConfig();
  assert.throws(() => newDevice(config, '  ', personal), /name/);
  assert.throws(() => addUser(config, 'Alex', '12'), /4 to 8/);
  const device = newDevice(config, 'Tablet', { kind: 'shared', admin: false });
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
