import assert from 'node:assert/strict';
import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import { test, TestContext } from 'node:test';
import { WebSocketServer, WebSocket } from 'ws';
import { AlarmCore } from '../src/alarm.js';
import { checkAccess, HomeAssistantClient, normalizeUrl } from '../src/homeassistant.js';
import { HomeAssistantSensors } from '../src/sensors.js';
import { newConfig } from '../src/store.js';

const DOOR = 'binary_sensor.back_door';
const entity = (id: string, state: string, device_class?: string) => ({
  entity_id: id,
  state,
  attributes: { friendly_name: id.split('.')[1], device_class },
});

/** A small stand-in for Home Assistant's WebSocket API. */
async function fakeHa(t: TestContext) {
  const states = new Map([DOOR, 'binary_sensor.window'].map((id) => [id, entity(id, 'off', 'opening')]));
  states.set('binary_sensor.hall_motion', entity('binary_sensor.hall_motion', 'on', 'motion'));
  states.set('light.hall', entity('light.hall', 'on'));
  const ha = { states, answerPings: true };
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  server.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'auth') ws.send(JSON.stringify({ type: m.access_token === 'good' ? 'auth_ok' : 'auth_invalid' }));
      if (m.type === 'subscribe_events') ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result: null }));
      if (m.type === 'get_states') ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result: [...states.values()] }));
      if (m.type === 'ping' && ha.answerPings) ws.send(JSON.stringify({ id: m.id, type: 'pong' }));
    });
  });
  const send = (ws: WebSocket, data: unknown) => ws.send(JSON.stringify({ id: 1, type: 'event', event: { event_type: 'state_changed', data } }));
  t.after(() => {
    server.clients.forEach((c) => c.terminate());
    server.close();
  });
  return Object.assign(ha, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    set(id: string, state: string, device_class = 'opening') {
      states.set(id, entity(id, state, device_class));
      server.clients.forEach((c) => send(c, { entity_id: id, new_state: states.get(id) }));
    },
    remove(id: string) {
      states.delete(id);
      server.clients.forEach((c) => send(c, { entity_id: id, new_state: null }));
    },
    drop: () => server.clients.forEach((c) => c.terminate()),
  });
}

/** Waits long for answers, as a busy computer can be slow. The test about silence sets a short wait. */
async function setup(t: TestContext, answerMs = 5_000) {
  const ha = await fakeHa(t);
  let config = newConfig();
  const core = new AlarmCore(() => [], { leaveSeconds: 0, countdownSeconds: 30 });
  const client = new HomeAssistantClient({ retryMs: 20, maxRetryMs: 20, pingMs: 30, answerMs });
  const sensors = new HomeAssistantSensors(client, core, () => config, (c) => (config = c));
  t.after(() => {
    client.close();
    core.disarm('test-cleanup');
  });
  client.configure({ url: ha.url, token: 'good' });
  await until(() => client.status === 'connected');
  return { ha, core, client, sensors };
}

/** Counts tries and not time, so that a computer that falls asleep meanwhile does not fail the test. */
async function until(done: () => boolean) {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), 'took too long');
}

test('finds doors and windows only, and an opening starts the countdown', async (t) => {
  const { ha, core, sensors } = await setup(t);
  assert.deepEqual(sensors.list().map((s) => s.id), [DOOR, 'binary_sensor.window']);
  core.arm('home');
  ha.set('binary_sensor.hall_motion', 'off', 'motion');
  ha.set(DOOR, 'on');
  await until(() => core.snapshot().state === 'countdown');
  assert.equal(core.snapshot().trippedBy, DOOR);
});

test('a door opened while Home Assistant was unreachable is noticed on reconnect', async (t) => {
  const { ha, core, client } = await setup(t);
  core.arm('away');
  ha.states.set(DOOR, entity(DOOR, 'on', 'opening'));
  ha.drop();
  await until(() => client.status === 'disconnected');
  assert.equal(core.snapshot().state, 'armed');
  await until(() => core.snapshot().state === 'countdown');
});

test('a sensor that stops responding does not trip the alarm; coming back open does', async (t) => {
  const { ha, core, sensors } = await setup(t);
  core.arm('away');
  ha.set(DOOR, 'unavailable');
  await until(() => !sensors.list()[0].available);
  assert.equal(core.snapshot().state, 'armed');
  ha.set(DOOR, 'on');
  await until(() => core.snapshot().state === 'countdown');
});

test('a switched-off sensor is ignored, and cannot be changed while armed', async (t) => {
  const { ha, core, sensors } = await setup(t);
  ha.set(DOOR, 'on');
  await until(() => core.snapshot().openSensors.length === 1);
  sensors.setWatch(DOOR, false);
  assert.deepEqual(core.snapshot().openSensors, []);
  core.arm('home');
  assert.throws(() => sensors.setWatch(DOOR, true));
  ha.set(DOOR, 'off');
  ha.set(DOOR, 'on');
  ha.set('binary_sensor.window', 'on');
  await until(() => core.snapshot().state === 'countdown');
  assert.equal(core.snapshot().trippedBy, 'binary_sensor.window');
});

test('a removed sensor stays listed as not responding until switched off', async (t) => {
  const { ha, sensors } = await setup(t);
  ha.remove(DOOR);
  await until(() => !sensors.list()[0].available);
  sensors.setWatch(DOOR, false);
  assert.deepEqual(sensors.list().map((s) => s.id), ['binary_sensor.window']);
});

test('switching off a sensor that is only silent keeps it off when it returns', async (t) => {
  const { ha, sensors } = await setup(t);
  ha.set(DOOR, 'unavailable');
  await until(() => !sensors.list()[0].available);
  sensors.setWatch(DOOR, false);
  ha.set(DOOR, 'on');
  await until(() => sensors.list()[0].available);
  assert.equal(sensors.list()[0].watch, false);
});

test('a connection that goes silent is noticed', async (t) => {
  const { ha, client } = await setup(t, 500);
  ha.answerPings = false;
  await until(() => client.status === 'disconnected');
});

test('setup check: right token, wrong token, nothing there', async (t) => {
  const ha = await fakeHa(t);
  await checkAccess({ url: ha.url, token: 'good' });
  await assert.rejects(checkAccess({ url: ha.url, token: 'bad' }), /refused the token/);
  await assert.rejects(checkAccess({ url: 'http://127.0.0.1:1', token: 'good' }), /Can't reach/);
});

test('addresses are cleaned up', () => {
  assert.equal(normalizeUrl(' homeassistant.local:8123 '), 'http://homeassistant.local:8123');
  assert.equal(normalizeUrl('https://ha.example.com/lovelace/0'), 'https://ha.example.com');
  assert.throws(() => normalizeUrl('ftp://ha'));
});
