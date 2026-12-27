import { Accessory, Bridge, Categories, Characteristic, CharacteristicValue, HAPStorage, Service, uuid } from 'hap-nodejs';
import { AlarmCore } from './alarm.js';
import { qrSvg } from './qr.js';
import { ArmMode, Config, Snapshot } from './types.js';

/** Part of the notification on the phone, so it says what is going on. */
const COUNTDOWN_NAME = 'Security Countdown';

const MODE_TO_HAP: Record<ArmMode, number> = {
  home: Characteristic.SecuritySystemTargetState.STAY_ARM,
  away: Characteristic.SecuritySystemTargetState.AWAY_ARM,
};

function hapToMode(value: number): ArmMode | null {
  switch (value) {
    case Characteristic.SecuritySystemTargetState.STAY_ARM: return 'home';
    // Not offered, but if it ever arrives it must never disarm.
    case Characteristic.SecuritySystemTargetState.NIGHT_ARM: return 'home';
    case Characteristic.SecuritySystemTargetState.AWAY_ARM: return 'away';
    default: return null;
  }
}

/** What the Home app shows. Leaving = armed target, disarmed current ("Arming..."). Countdown stays armed. */
export function currentState(s: Snapshot): number {
  const C = Characteristic.SecuritySystemCurrentState;
  if (s.state === 'triggered') return C.ALARM_TRIGGERED;
  if ((s.state === 'armed' || s.state === 'countdown') && s.mode) return MODE_TO_HAP[s.mode];
  return C.DISARMED;
}

export function targetState(s: Snapshot): number {
  return s.state === 'disarmed' || !s.mode ? Characteristic.SecuritySystemTargetState.DISARM : MODE_TO_HAP[s.mode];
}

/** Open only while the entry countdown runs, never for a door that opens while disarmed. */
export function countdownContact(s: Snapshot): number {
  const { CONTACT_DETECTED, CONTACT_NOT_DETECTED } = Characteristic.ContactSensorState;
  return s.state === 'countdown' ? CONTACT_NOT_DETECTED : CONTACT_DETECTED;
}

/**
 * Publishes one HomeKit bridge with a Security System accessory: arm and disarm from the
 * Home app, Siri and automations. A second accessory lets the Home app announce the countdown. Doors and windows come from Home Assistant (sensors.ts).
 */
export function startHomeKit(core: AlarmCore, config: Config, hapDir: string): Bridge {
  HAPStorage.setCustomStoragePath(hapDir);
  const bridge = new Bridge(config.name, uuid.generate('home-guard.bridge'));

  const alarm = new Accessory(config.name, uuid.generate('home-guard.alarm'));
  const security = alarm.addService(Service.SecuritySystem, config.name);
  const { STAY_ARM, AWAY_ARM, DISARM } = Characteristic.SecuritySystemTargetState;
  const { DISARMED, ALARM_TRIGGERED } = Characteristic.SecuritySystemCurrentState;
  security
    .getCharacteristic(Characteristic.SecuritySystemCurrentState)
    .setProps({ validValues: [STAY_ARM, AWAY_ARM, DISARMED, ALARM_TRIGGERED] })
    .onGet(() => currentState(core.snapshot()));
  security
    .getCharacteristic(Characteristic.SecuritySystemTargetState)
    .setProps({ validValues: [STAY_ARM, AWAY_ARM, DISARM] }) // no Night in the Home app
    .onGet(() => targetState(core.snapshot()))
    .onSet((value: CharacteristicValue) => {
      const mode = hapToMode(Number(value));
      try {
        if (mode) core.arm(mode, { by: 'Home app' });
        else core.disarm('Home app'); // iOS asks for Face ID or the passcode first
      } catch (err) {
        console.warn('[homekit] refused:', (err as Error).message);
        setTimeout(() => security.updateCharacteristic(Characteristic.SecuritySystemTargetState, targetState(core.snapshot())), 100);
      }
    });

  // HomeKit's security system has no countdown, so the Home app can't tell anyone about it. This
  // sensor opens only while the countdown runs, and the Home app can send a notification for that.
  // The id stays the same whatever the name, so homes that already added it keep it.
  const entry = new Accessory(COUNTDOWN_NAME, uuid.generate('home-guard.entry-countdown'));
  const contact = entry.addService(Service.ContactSensor, COUNTDOWN_NAME).getCharacteristic(Characteristic.ContactSensorState);
  contact.onGet(() => countdownContact(core.snapshot()));

  core.on('change', (s: Snapshot) => {
    contact.updateValue(countdownContact(s));
    security.updateCharacteristic(Characteristic.SecuritySystemCurrentState, currentState(s));
    security.updateCharacteristic(Characteristic.SecuritySystemTargetState, targetState(s));
  });

  bridge.addBridgedAccessories([alarm, entry]);
  void bridge.publish({
    username: config.homekit.username,
    pincode: config.homekit.pincode,
    port: config.homekit.port,
    category: Categories.BRIDGE,
  });
  console.log(`[homekit] "${config.name}" published. Add it in the Home app with code ${config.homekit.pincode}`);
  return bridge;
}

/** What the Apple Home page in Settings shows. The code and QR code only matter until it is added. */
export function homeKitSetup(bridge: Bridge, config: Config): { paired: boolean; code?: string; qr?: string } {
  if (bridge._accessoryInfo?.paired()) return { paired: true };
  return { paired: false, code: config.homekit.pincode, qr: qrSvg(bridge.setupURI()) };
}
