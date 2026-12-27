import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AlarmCore } from '../src/alarm.js';
import { countdownContact } from '../src/homekit.js';

test('the Security Countdown sensor opens only during the countdown', () => {
  const core = new AlarmCore(() => [], { leaveSeconds: 0, countdownSeconds: 30 });
  const open = () => countdownContact(core.snapshot()) === 1;
  core.sensorChanged('door', true);
  assert.equal(open(), false, 'disarmed');
  core.sensorChanged('door', false);
  core.arm('away');
  assert.equal(open(), false, 'armed');
  core.sensorChanged('door', true);
  assert.equal(open(), true, 'countdown');
  core.disarm('test');
  assert.equal(open(), false, 'disarmed again');
  core.sensorChanged('door', false);
  core.arm('home', { countdownSeconds: 0 });
  core.sensorChanged('door', true);
  assert.equal(core.snapshot().state, 'triggered');
  assert.equal(open(), false, 'alarm');
});
