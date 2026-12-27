import { AlarmCore } from './alarm.js';
import { startApi } from './api.js';
import { withOwner } from './devices.js';
import { HaStatus, HomeAssistantClient } from './homeassistant.js';
import { homeKitSetup, startHomeKit } from './homekit.js';
import { Phones, startPhones } from './phones.js';
import { startPush } from './push.js';
import { HomeAssistantSensors } from './sensors.js';
import { startSpeakers, watchForHomePods } from './speakers.js';
import { Store } from './store.js';
import { Config } from './types.js';

const store = new Store(process.env.HOME_GUARD_DATA ?? './data');
store.ensureConfig();
const getConfig = () => store.loadConfig();
const setConfig = (c: Config) => {
  const before = getConfig().homeAssistant;
  store.saveConfig(c);
  core.setDefaults(c.defaults);
  const after = c.homeAssistant;
  if (after?.url !== before?.url || after?.token !== before?.token) homeAssistant.configure(after);
};

// Before Home Assistant, sensors were HomeKit trip switches with ids like "back-door".
const start = getConfig();
if (start.sensors.some((s) => !s.id.includes('.'))) {
  store.saveConfig({ ...start, sensors: start.sensors.filter((s) => s.id.includes('.')) });
}

const withFirstOwner = withOwner(getConfig());
if (withFirstOwner) store.saveConfig(withFirstOwner);

const core = new AlarmCore(() => getConfig().users, { ...start.defaults }, undefined, store.loadState());
core.on('change', (s) => store.saveState(s));
core.on('history', (h) => {
  store.appendHistory(h);
  console.log(`[alarm] ${h.event}${h.sensor ? ` ${h.sensor}` : ''}${h.by ? ` by ${h.by}` : ''}`);
});

const homeAssistant = new HomeAssistantClient();
let wasConnected = false;
homeAssistant.on('status', (status: HaStatus) => {
  console.log(`[home assistant] ${status}${status === 'disconnected' || status === 'auth_failed' ? `: ${homeAssistant.lastError}` : ''}`);
  if ((status === 'connected') === wasConnected) return;
  wasConnected = status === 'connected';
  core.log({ event: wasConnected ? 'ha_online' : 'ha_offline' });
});
const sensors = new HomeAssistantSensors(homeAssistant, core, getConfig, setConfig);

const phones = new Phones(homeAssistant, getConfig, setConfig);

const homeKit = startHomeKit(core, start, store.hapDir);
startApi(core, sensors, phones, store, getConfig, setConfig, () => homeKitSetup(homeKit, start));
startPush(core, getConfig);
startPhones(core, phones, getConfig);
startSpeakers(core, getConfig);
watchForHomePods(getConfig, setConfig);
homeAssistant.configure(start.homeAssistant);

console.log(`[core] started in state "${core.snapshot().state}"`);
