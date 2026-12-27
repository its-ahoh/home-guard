import assert from 'node:assert/strict';
import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import { test, TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { AlarmCore } from '../src/alarm.js';
import { HomeAssistantClient } from '../src/homeassistant.js';
import { phoneMessage, Phones, phonesFrom, startPhones } from '../src/phones.js';
import { newConfig } from '../src/store.js';

const DOOR = 'binary_sensor.back_door';

/** Counts tries and not time, so that a computer that falls asleep meanwhile does not fail the test. */
async function until(done: () => boolean) {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), 'took too long');
}

async function setup(t: TestContext, phoneIds: string[]) {
  const ha = { phoneIds, calls: [] as any[], refuse: 0, silent: false };
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  server.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      const answer = (result: unknown) => ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result }));
      if (m.type === 'auth') ws.send(JSON.stringify({ type: 'auth_ok' }));
      if (m.type === 'subscribe_events') answer(null);
      if (m.type === 'get_states') answer([]);
      if (m.type === 'get_services') answer({ light: { turn_on: {} }, notify: Object.fromEntries(['notify', ...ha.phoneIds].map((id) => [id, {}])) });
      if (m.type === 'call_service') {
        ha.calls.push(m);
        if (ha.silent) return;
        if (ha.refuse-- > 0) ws.send(JSON.stringify({ id: m.id, type: 'result', success: false, error: { message: 'No push channel' } }));
        else answer({});
      }
    });
  });
  let config = { ...newConfig(), sensors: [{ id: DOOR, name: 'Back door' }] };
  const client = new HomeAssistantClient({ retryMs: 20, maxRetryMs: 20, answerMs: 5_000 });
  const phones = new Phones(client, () => config, (c) => (config = c as typeof config), 10);
  const core = new AlarmCore(() => [], { leaveSeconds: 0, countdownSeconds: 30 });
  startPhones(core, phones, () => config);
  t.after(() => {
    core.disarm('test-cleanup');
    client.close();
    server.clients.forEach((c) => c.terminate());
    server.close();
  });
  const connect = async () => {
    client.configure({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'good' });
    await until(() => client.status === 'connected');
  };
  return { ha, phones, core, client, connect };
}

test('finds phones with the app, and nothing else that can notify', () => {
  const services = { notify: { notify: {}, send_message: {}, mobile_app_sam_ipad: {}, mobile_app_alex_iphone: {} } };
  assert.deepEqual(phonesFrom(services), [
    { id: 'mobile_app_alex_iphone', name: 'Alex iPhone' },
    { id: 'mobile_app_sam_ipad', name: 'Sam iPad' },
  ]);
  assert.deepEqual(phonesFrom({}), []);
});

test('an alert names the door; only the alarm sounds on a muted phone', () => {
  const config = { ...newConfig(), sensors: [{ id: DOOR, name: 'Back door' }] };
  const countdown = phoneMessage({ at: 0, event: 'countdown', sensor: DOOR }, config, 45)!;
  assert.deepEqual([countdown.title, countdown.message], ['Back door opened', 'Countdown started. Disarm within 45 seconds.']);
  const alarm = phoneMessage({ at: 0, event: 'triggered', sensor: DOOR }, config, 45)!;
  assert.equal(alarm.title, 'ALARM: Back door opened');
  assert.match(JSON.stringify(alarm.data), /"critical":1/);
  assert.doesNotMatch(JSON.stringify(countdown.data), /critical/);
  assert.equal(phoneMessage({ at: 0, event: 'sensor_open', sensor: DOOR }, config, 45), undefined);
  assert.match(phoneMessage({ at: 0, event: 'triggered', sensor: 'unknown' }, config, 45)!.title, /A door or window/);
});

test('a door that opens while armed alerts every phone that is on, once', async (t) => {
  const { ha, phones, core, connect } = await setup(t, ['mobile_app_a', 'mobile_app_b']);
  await connect();
  assert.deepEqual((await phones.list()).map((p) => p.on), [true, true]);
  phones.setOn('mobile_app_b', false);
  core.sensorChanged(DOOR, true); // disarmed: no alert
  core.sensorChanged(DOOR, false);
  ha.phoneIds.push('mobile_app_new'); // added after the search
  core.arm('home');
  core.sensorChanged(DOOR, true);
  await until(() => ha.calls.length === 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(ha.calls.map((c) => `${c.domain}.${c.service}: ${c.service_data.title}`), ['notify.mobile_app_a: Back door opened', 'notify.mobile_app_new: Back door opened']);
});

test('tries again when a phone is refused, without losing the connection', async (t) => {
  const { ha, core, client, connect } = await setup(t, ['mobile_app_a']);
  await connect();
  ha.refuse = 2;
  core.arm('home', { countdownSeconds: 0 });
  core.sensorChanged(DOOR, true);
  await until(() => ha.calls.length === 3);
  assert.equal(client.status, 'connected');
  assert.equal(ha.calls[2].service_data.title, 'ALARM: Back door opened');
});

test('an alarm while Home Assistant is away is sent when it is back; after disarming it is not', async (t) => {
  const { ha, core, connect } = await setup(t, ['mobile_app_a']);
  core.arm('home');
  core.sensorChanged(DOOR, true);
  core.disarm('x');
  core.sensorChanged(DOOR, false);
  core.arm('home', { countdownSeconds: 0 });
  core.sensorChanged(DOOR, true);
  await connect();
  await until(() => ha.calls.length === 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(ha.calls.map((c) => c.service_data.title), ['ALARM: Back door opened']);
});

test('a test says why it failed', async (t) => {
  const { ha, phones, connect } = await setup(t, ['mobile_app_a']);
  await assert.rejects(phones.test('mobile_app_a'), /Unknown phone/);
  await connect();
  await phones.list();
  await phones.test('mobile_app_a');
  ha.refuse = 1;
  await assert.rejects(phones.test('mobile_app_a'), /No push channel/);
});
