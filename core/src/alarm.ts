import { EventEmitter } from 'node:events';
import { checkPin } from './pin.js';
import { ArmMode, ArmOptions, HistoryEntry, Snapshot, User } from './types.js';

export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

const MAX_SECONDS = 600;

/**
 * The alarm itself: five states, no I/O. HomeKit, the API and push alerts listen to
 * its events and call its methods. Same rules as the "How the core works" diagram:
 *
 *   disarmed -arm-> leaving -time to leave ends-> armed -door/window opens-> countdown
 *   (only Away has a time to leave; Home goes straight to armed)
 *   countdown -countdown ends-> triggered;   any state -disarm-> disarmed
 *
 * Events: 'change' (Snapshot) on every state change, 'history' (HistoryEntry).
 */
export class AlarmCore extends EventEmitter {
  private snap: Snapshot;
  private timer: unknown = null;

  constructor(
    private getUsers: () => User[],
    private defaults: { leaveSeconds: number; countdownSeconds: number },
    private clock: Clock = systemClock,
    initial?: Snapshot,
  ) {
    super();
    this.snap = initial ?? {
      state: 'disarmed',
      mode: null,
      timerEndsAt: null,
      countdownSeconds: defaults.countdownSeconds,
      trippedBy: null,
      openSensors: [],
      bypassedSensors: [],
      since: clock.now(),
    };
    this.resumeTimer();
  }

  /** New default times from the settings screen; used from the next arm on. */
  setDefaults(defaults: { leaveSeconds: number; countdownSeconds: number }): void {
    this.defaults = { leaveSeconds: clampSeconds(defaults.leaveSeconds), countdownSeconds: clampSeconds(defaults.countdownSeconds) };
  }

  snapshot(): Snapshot {
    return { ...this.snap, openSensors: [...this.snap.openSensors], bypassedSensors: [...this.snap.bypassedSensors] };
  }

  /** Arms from disarmed, or switches mode while armed. Refused during countdown or alarm. */
  arm(mode: ArmMode, opts: ArmOptions = {}): Snapshot {
    const { state } = this.snap;
    if (state === 'countdown' || state === 'triggered') {
      throw new Error('Disarm first: the alarm is going off or counting down');
    }
    const countdownSeconds = clampSeconds(opts.countdownSeconds ?? this.defaults.countdownSeconds);
    // People stay in with Home, so only Away waits for them to leave.
    const leaveSeconds = clampSeconds(opts.leaveSeconds ?? (mode === 'away' ? this.defaults.leaveSeconds : 0));
    const goingOut = state === 'armed' && mode === 'away' && this.snap.mode !== 'away' && leaveSeconds > 0;
    if ((state === 'armed' && !goingOut) || (state === 'leaving' && leaveSeconds > 0)) {
      // Mode change: keep the current timer, take the new countdown length.
      this.set({ mode, countdownSeconds });
      this.log({ event: state === 'armed' ? 'armed' : 'leaving', mode, by: opts.by });
      return this.snapshot();
    }
    const bypassedSensors = [...this.snap.openSensors];
    if (leaveSeconds > 0) {
      this.set({ state: 'leaving', mode, countdownSeconds, bypassedSensors, trippedBy: null });
      this.startTimer(leaveSeconds, () => this.becomeArmed());
      this.log({ event: 'leaving', mode, by: opts.by });
    } else {
      this.clearTimer(); // set when switching from Away while leaving
      this.set({ state: 'armed', mode, countdownSeconds, bypassedSensors, trippedBy: null, timerEndsAt: null });
      this.log({ event: 'armed', mode, by: opts.by });
    }
    return this.snapshot();
  }

  /** Disarms without a PIN. Only for callers that already checked the person (Home app or a personal phone). */
  disarm(by: string): Snapshot {
    this.clearTimer();
    this.set({ state: 'disarmed', mode: null, timerEndsAt: null, trippedBy: null, bypassedSensors: [] });
    this.log({ event: 'disarmed', by });
    return this.snapshot();
  }

  /** Disarms if the PIN belongs to a user and hasn't expired. Returns that user's name, or null for a wrong PIN. */
  disarmWithPin(pin: string): string | null {
    const user = this.findUser(pin);
    if (!user) {
      this.log({ event: 'wrong_pin' });
      this.emit('wrongPin');
      return null;
    }
    this.disarm(user.name);
    return user.name;
  }

  findUser(pin: string): User | undefined {
    return this.getUsers().find((u) => (u.until ?? Infinity) > this.clock.now() && checkPin(pin, u.pinHash));
  }

  /** Drops a sensor that is no longer watched, without logging that it closed. */
  forgetSensor(sensor: string): void {
    const { openSensors, bypassedSensors } = this.snap;
    if (!openSensors.includes(sensor) && !bypassedSensors.includes(sensor)) return;
    this.set({
      openSensors: openSensors.filter((s) => s !== sensor),
      bypassedSensors: bypassedSensors.filter((s) => s !== sensor),
    });
  }

  /** Called when a door or window opens or closes. */
  sensorChanged(sensor: string, open: boolean): void {
    const isOpen = this.snap.openSensors.includes(sensor);
    if (open === isOpen) return;

    if (!open) {
      this.set({
        openSensors: this.snap.openSensors.filter((s) => s !== sensor),
        bypassedSensors: this.snap.bypassedSensors.filter((s) => s !== sensor),
      });
      this.log({ event: 'sensor_closed', sensor });
      return;
    }

    this.set({ openSensors: [...this.snap.openSensors, sensor] });
    this.log({ event: 'sensor_open', sensor });

    if (this.snap.state !== 'armed' || this.snap.bypassedSensors.includes(sensor)) return;
    if (this.snap.countdownSeconds === 0) {
      this.becomeTriggered(sensor);
      return;
    }
    this.set({ state: 'countdown', trippedBy: sensor });
    this.startTimer(this.snap.countdownSeconds, () => this.becomeTriggered(sensor));
    this.log({ event: 'countdown', sensor, mode: this.snap.mode ?? undefined });
  }

  private becomeArmed(): void {
    this.set({ state: 'armed', timerEndsAt: null });
    this.log({ event: 'armed', mode: this.snap.mode ?? undefined });
  }

  private becomeTriggered(sensor: string): void {
    this.clearTimer();
    this.set({ state: 'triggered', timerEndsAt: null, trippedBy: sensor });
    this.log({ event: 'triggered', sensor, mode: this.snap.mode ?? undefined });
  }

  /** After a restart, pick up a running timer (or finish it if it ran out while down). */
  private resumeTimer(): void {
    const { state, timerEndsAt, trippedBy } = this.snap;
    if ((state !== 'leaving' && state !== 'countdown') || timerEndsAt === null) return;
    const remaining = Math.max(0, timerEndsAt - this.clock.now());
    const done = state === 'leaving' ? () => this.becomeArmed() : () => this.becomeTriggered(trippedBy ?? 'unknown');
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      done();
    }, remaining);
  }

  private startTimer(seconds: number, done: () => void): void {
    this.clearTimer();
    this.set({ timerEndsAt: this.clock.now() + seconds * 1000 });
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      done();
    }, seconds * 1000);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private set(patch: Partial<Snapshot>): void {
    const stateChanged = patch.state !== undefined && patch.state !== this.snap.state;
    this.snap = { ...this.snap, ...patch, since: stateChanged ? this.clock.now() : this.snap.since };
    this.emit('change', this.snapshot());
  }

  /** Adds a line to the history. */
  log(entry: Omit<HistoryEntry, 'at'>): void {
    this.emit('history', { at: this.clock.now(), ...entry });
  }
}

export function clampSeconds(s: number): number {
  if (!Number.isFinite(s)) return 0;
  return Math.min(MAX_SECONDS, Math.max(0, Math.round(s)));
}
