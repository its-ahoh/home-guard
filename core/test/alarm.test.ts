import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AlarmCore, Clock } from '../src/alarm.js';
import { hashPin } from '../src/pin.js';
import { HistoryEntry } from '../src/types.js';

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
  };
  const advance = (seconds: number) => {
    const target = now + seconds * 1000;
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = target;
  };
  return { clock, advance };
}

const users = [{ name: 'Alex', pinHash: hashPin('1234') }];
const defaults = { leaveSeconds: 60, countdownSeconds: 30 };

function setup() {
  const { clock, advance } = fakeClock();
  const core = new AlarmCore(() => users, defaults, clock);
  const history: HistoryEntry[] = [];
  core.on('history', (h) => history.push(h));
  return { core, advance, history };
}

test('an expired PIN no longer disarms', () => {
  const { clock, advance } = fakeClock();
  const until = clock.now() + 60_000;
  const core = new AlarmCore(() => [{ ...users[0], until }], defaults, clock);
  core.arm('home');
  advance(59);
  assert.equal(core.disarmWithPin('1234'), 'Alex');
  core.arm('home');
  advance(1);
  assert.equal(core.disarmWithPin('1234'), null);
  assert.equal(core.snapshot().state, 'armed');
});

test('arming waits for the time to leave, then arms', () => {
  const { core, advance } = setup();
  core.arm('away', { leaveSeconds: 10 });
  assert.equal(core.snapshot().state, 'leaving');
  advance(9);
  assert.equal(core.snapshot().state, 'leaving');
  advance(1);
  assert.equal(core.snapshot().state, 'armed');
});

test('opening a door while leaving does nothing', () => {
  const { core, advance } = setup();
  core.arm('away', { leaveSeconds: 10 });
  core.sensorChanged('front-door', true);
  core.sensorChanged('front-door', false);
  advance(10);
  assert.equal(core.snapshot().state, 'armed');
});

test('any door or window starts the chosen countdown, then the alarm', () => {
  const { core, advance } = setup();
  core.arm('home', { leaveSeconds: 0, countdownSeconds: 45 });
  core.sensorChanged('bedroom-window', true);
  const s = core.snapshot();
  assert.equal(s.state, 'countdown');
  assert.equal(s.trippedBy, 'bedroom-window');
  advance(44);
  assert.equal(core.snapshot().state, 'countdown');
  advance(1);
  assert.equal(core.snapshot().state, 'triggered');
});

test('a countdown of 0 triggers at once', () => {
  const { core } = setup();
  core.arm('home', { leaveSeconds: 0, countdownSeconds: 0 });
  core.sensorChanged('back-door', true);
  assert.equal(core.snapshot().state, 'triggered');
});

test('the right PIN disarms during the countdown; a wrong one does not', () => {
  const { core, advance, history } = setup();
  core.arm('away', { leaveSeconds: 0 });
  core.sensorChanged('front-door', true);
  assert.equal(core.disarmWithPin('0000'), null);
  assert.equal(core.snapshot().state, 'countdown');
  assert.equal(core.disarmWithPin('1234'), 'Alex');
  assert.equal(core.snapshot().state, 'disarmed');
  advance(60);
  assert.equal(core.snapshot().state, 'disarmed');
  assert.ok(history.some((h) => h.event === 'wrong_pin'));
  assert.ok(history.some((h) => h.event === 'disarmed' && h.by === 'Alex'));
});

test('a window open when arming is ignored until it closes, then watched again', () => {
  const { core } = setup();
  core.sensorChanged('kitchen-window', true);
  core.arm('home', { leaveSeconds: 0 });
  assert.deepEqual(core.snapshot().bypassedSensors, ['kitchen-window']);
  core.sensorChanged('kitchen-window', false);
  assert.equal(core.snapshot().state, 'armed');
  core.sensorChanged('kitchen-window', true);
  assert.equal(core.snapshot().state, 'countdown');
});

test('arming is refused while the alarm is going off', () => {
  const { core } = setup();
  core.arm('away', { leaveSeconds: 0, countdownSeconds: 0 });
  core.sensorChanged('front-door', true);
  assert.throws(() => core.arm('home'));
});

test('after a restart, a running countdown resumes with the time left', () => {
  const { clock, advance } = fakeClock();
  const first = new AlarmCore(() => users, defaults, clock);
  first.arm('away', { leaveSeconds: 0, countdownSeconds: 30 });
  first.sensorChanged('front-door', true);
  advance(20);
  const saved = first.snapshot();
  first.disarm('test-cleanup');

  const second = new AlarmCore(() => users, defaults, clock, saved);
  assert.equal(second.snapshot().state, 'countdown');
  advance(10);
  assert.equal(second.snapshot().state, 'triggered');
});

test('new default times apply from the next arm', () => {
  const { core, advance } = setup();
  core.setDefaults({ leaveSeconds: 0, countdownSeconds: 10 });
  core.arm('away');
  assert.equal(core.snapshot().state, 'armed');
  core.sensorChanged('back-door', true);
  assert.equal(core.snapshot().state, 'countdown');
  advance(10);
  assert.equal(core.snapshot().state, 'triggered');
});

test('only Away waits for people to leave; Home arms at once', () => {
  for (const [mode, state] of [['away', 'leaving'], ['home', 'armed']] as const) {
    const { core } = setup();
    core.arm(mode);
    assert.equal(core.snapshot().state, state, mode);
  }
});

test('switching from Away to Home while leaving arms at once', () => {
  const { core, advance } = setup();
  core.arm('away');
  advance(10);
  core.arm('home');
  assert.equal(core.snapshot().state, 'armed');
  assert.equal(core.snapshot().timerEndsAt, null);
  core.sensorChanged('front-door', true);
  assert.equal(core.snapshot().state, 'countdown');
  advance(29);
  assert.equal(core.snapshot().state, 'countdown');
  advance(1);
  assert.equal(core.snapshot().state, 'triggered');
});

test('switching from Home to Away gives time to leave; Away again does not', () => {
  const { core, advance } = setup();
  core.arm('home');
  core.arm('away');
  assert.equal(core.snapshot().state, 'leaving');
  core.sensorChanged('front-door', true);
  core.sensorChanged('front-door', false);
  advance(60);
  assert.equal(core.snapshot().state, 'armed');
  core.arm('away');
  assert.equal(core.snapshot().state, 'armed');
  core.arm('home');
  assert.equal(core.snapshot().state, 'armed');
});

test('switching to Away without time to leave stays armed', () => {
  const { core } = setup();
  core.arm('home');
  core.arm('away', { leaveSeconds: 0 });
  assert.equal(core.snapshot().state, 'armed');
  assert.equal(core.snapshot().mode, 'away');
});
