/** Mirrors core/src/types.ts (the Home Guard core). Keep the two in step. */
export type ArmMode = 'home' | 'away' | 'night';

export type AlarmState = 'disarmed' | 'leaving' | 'armed' | 'countdown' | 'triggered';

export type Snapshot = {
  state: AlarmState;
  mode: ArmMode | null;
  /** When the leaving timer or the countdown ends, ms since epoch (core's clock). */
  timerEndsAt: number | null;
  countdownSeconds: number;
  trippedBy: string | null;
  openSensors: string[];
  bypassedSensors: string[];
  since: number;
};

export type Sensor = { id: string; name: string };

export type HistoryEntry = {
  at: number;
  event: 'armed' | 'disarmed' | 'leaving' | 'countdown' | 'triggered' | 'wrong_pin' | 'sensor_open' | 'sensor_closed';
  by?: string;
  sensor?: string;
  mode?: ArmMode;
};

export type StateResponse = {
  snapshot: Snapshot;
  sensors: Sensor[];
  defaults: { leaveSeconds: number; countdownSeconds: number };
  serverTime: number;
};
