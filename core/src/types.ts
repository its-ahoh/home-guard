export type ArmMode = 'home' | 'away';

export type AlarmState = 'disarmed' | 'leaving' | 'armed' | 'countdown' | 'triggered';

export type Snapshot = {
  state: AlarmState;
  /** Mode while leaving, armed, in countdown or triggered; null when disarmed. */
  mode: ArmMode | null;
  /** When the current timer (leaving or countdown) ends, ms since epoch. */
  timerEndsAt: number | null;
  /** Countdown length in use, seconds (from settings when armed). */
  countdownSeconds: number;
  /** Sensor that started the countdown. */
  trippedBy: string | null;
  /** Sensors that are open right now. */
  openSensors: string[];
  /** Sensors that were open when arming; ignored until they close. */
  bypassedSensors: string[];
  since: number;
};

export type HistoryEntry = {
  at: number;
  event:
    | 'armed'
    | 'disarmed'
    | 'leaving'
    | 'countdown'
    | 'triggered'
    | 'wrong_pin'
    | 'sensor_open'
    | 'sensor_closed'
    | 'ha_offline'
    | 'ha_online';
  by?: string;
  sensor?: string;
  mode?: ArmMode;
};

export type ArmOptions = {
  /** Seconds to leave before the system is armed. Default: the exit delay for Away, 0 for Home. */
  leaveSeconds?: number;
  /** Seconds between a door or window opening and the alarm. */
  countdownSeconds?: number;
  by?: string;
};

/** A door or window found in Home Assistant. */
export type Sensor = {
  /** Home Assistant entity id, like binary_sensor.back_door. */
  id: string;
  name: string;
  /** false: switched off in Settings. Watched when left out. */
  watch?: boolean;
};

/** A PIN for shared screens, named after who uses it. It stops working at `until` (ms), if set. */
export type User = { name: string; pinHash: string; until?: number };

/**
 * personal: someone's own phone, already behind Face ID or a passcode; disarms with one tap.
 * shared: a screen anyone in the house can touch (wall iPad, ESP32 display); disarming needs a PIN.
 */
export type DeviceKind = 'personal' | 'shared';

export type Device = {
  name: string;
  token: string;
  kind?: DeviceKind;
  /** May change settings and add devices and people. The first paired device is one. Never a shared screen. */
  owner?: boolean;
  pushToken?: string;
};

export type Speaker = {
  name: string;
  /** From "atvremote scan". */
  id: string;
  /** IP address, to skip discovery (optional). */
  address?: string;
};

export type Volumes = { alarm: number; countdown: number };

/** Ids from SOUNDS. */
export type Sounds = { alarm: string; countdown: string };

export type Config = {
  /** Shown in the Home app. */
  name: string;
  /** Shown at the top of the web app. */
  homeName?: string;
  /** Set on the web app's Settings > Home Assistant page. */
  homeAssistant?: { url: string; token: string };
  sensors: Sensor[];
  /** HomePods and AirPlay speakers that play the alarm. */
  speakers?: Speaker[];
  /** Percent, the same on every speaker. Unset: DEFAULT_VOLUMES. */
  volumes?: Volumes;
  /** Unset: the first of each in SOUNDS. */
  sounds?: Sounds;
  /** Ids of HomePods switched off in Settings. Any other HomePod that is found is used by itself. */
  speakersOff?: string[];
  /** Phones with the Home Assistant app that get no alerts. Any other phone does. */
  phonesOff?: string[];
  users: User[];
  devices: Device[];
  defaults: { leaveSeconds: number; countdownSeconds: number };
  homekit: { username: string; pincode: string; port: number };
  api: { port: number };
};
