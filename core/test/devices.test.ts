import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceId, newDevice, Pairing, renameDevice, roleOf, savePin, setRole, toRole, withNextOwner, withOwner, withoutDevice } from '../src/devices.js';
import { checkPin } from '../src/pin.js';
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

test('when the only owner leaves, the phone paired next takes over', () => {
  const config = newConfig();
  const owner = newDevice(config, 'My phone', 'owner');
  const tablet = newDevice(config, 'Tablet', 'shared');
  const second = newDevice(config, 'Phone 2', 'member');
  newDevice(config, 'Phone 3', 'member');
  const roles = (c: typeof config) => c.devices.map((d) => `${d.name}: ${roleOf(d)}`);
  const left = withoutDevice(config, owner);
  assert.deepEqual(roles(left), ['Tablet: shared', 'Phone 2: owner', 'Phone 3: member']);

  // With another owner around, nobody is promoted.
  assert.deepEqual(roles(withoutDevice(setRole(config, config.devices[3], 'owner'), owner)), ['Tablet: shared', 'Phone 2: member', 'Phone 3: owner']);
  // Nor when somebody else leaves.
  assert.deepEqual(roles(withoutDevice(config, second)), ['My phone: owner', 'Tablet: shared', 'Phone 3: member']);
  // A shared screen never becomes the owner, so the last phone stays.
  const last = withoutDevice(withoutDevice(left, left.devices[2]), tablet);
  assert.deepEqual(roles(last), ['Phone 2: owner']);
  assert.throws(() => withoutDevice(last, last.devices[0]), /Add another phone/);
  const withTablet = withoutDevice(left, left.devices[2]);
  assert.throws(() => withoutDevice(withTablet, withTablet.devices[1]), /Add another phone/);
});

test('an owner can name the next owner, who must be a member', () => {
  const config = newConfig();
  const owner = newDevice(config, 'My phone', 'owner');
  const tablet = newDevice(config, 'Tablet', 'shared');
  newDevice(config, 'Phone 2', 'member');
  const third = newDevice(config, 'Phone 3', 'member');
  const named = withNextOwner(config, deviceId(third));
  assert.deepEqual(setRole(named, owner, 'member').devices.map(roleOf), ['member', 'shared', 'member', 'owner']);
  assert.deepEqual(withoutDevice(named, owner).devices.map(roleOf), ['shared', 'member', 'owner']);
  for (const id of [deviceId(tablet), deviceId(owner), 'unknown']) assert.throws(() => withNextOwner(config, id), /Choose a member/);
});

test('a renamed device stays paired and keeps its role', () => {
  const config = newConfig();
  const phone = newDevice(config, 'iPhone', 'owner');
  newDevice(config, 'iPhone', 'member');
  const renamed = renameDevice(config, phone, ' Blue phone ');
  assert.deepEqual(renamed.devices[0], { ...phone, name: 'Blue phone' });
  assert.equal(renamed.devices[1].name, 'iPhone');
  assert.throws(() => renameDevice(config, phone, ' '), /name/);
});

test('a PIN can be renamed, changed and set to expire', () => {
  const config = newConfig();
  savePin(config, { name: 'Alex', pin: '1234' });
  savePin(config, { name: 'Guest', pin: '5678', until: 1000 });
  const [alex, guest] = config.users;
  assert.deepEqual([alex.until, guest.until], [undefined, 1000]);
  savePin(config, { name: 'Sam' }, 'Guest');
  assert.deepEqual(config.users[1], { ...guest, name: 'Sam' }, 'same PIN and end');
  savePin(config, { pin: '9999', until: null }, 'Sam');
  assert.ok(checkPin('9999', config.users[1].pinHash));
  assert.equal(config.users[1].until, undefined);
  assert.equal(config.users[0], alex);
  assert.throws(() => savePin(config, { name: 'Alex' }, 'Sam'), /name is taken/);
  assert.throws(() => savePin(config, { name: 'Kim', pin: '1234' }), /PIN is taken/);
  assert.throws(() => savePin(config, { name: 'Kim' }), /4 to 8/);
  assert.throws(() => savePin(config, { name: 'Kim', pin: '4321', until: NaN }), /time/);
  assert.throws(() => savePin(config, { name: 'Kim' }, 'Nobody'), /Unknown/);
});

test('names and PINs are checked, and ids do not reveal tokens', () => {
  const config = newConfig();
  assert.throws(() => newDevice(config, '  ', 'member'), /name/);
  assert.throws(() => savePin(config, { name: 'Alex', pin: '12' }), /4 to 8/);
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
