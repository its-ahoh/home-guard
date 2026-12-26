import { addUser, newDevice } from './devices.js';
import { lanAddress } from './net.js';
import { newConfig, Store } from './store.js';
import qrcode from 'qrcode-terminal';
import { withSpeaker } from './speakers.js';

/**
 * Setup commands:
 *   init [name]                  create data/config.json
 *   add-speaker <id> <name>      a HomePod or AirPlay speaker for the alarm (id from: atvremote scan)
 *   add-user <name> <pin>        a person who can disarm
 *   add-device <name> [--shared | --admin]
 *                                a phone (personal, one-tap disarm), a shared screen (PIN) or an admin;
 *                                prints the link that pairs it
 *   show                         print the config (PIN hashes and tokens hidden)
 */
const store = new Store(process.env.HOME_GUARD_DATA ?? './data');
const [cmd, ...args] = process.argv.slice(2);

function need(n: number, usage: string) {
  if (args.length < n) {
    console.error(`Usage: ${usage}`);
    process.exit(1);
  }
}

switch (cmd) {
  case 'init': {
    const config = newConfig(args[0]);
    store.saveConfig(config);
    console.log(`Created config. HomeKit setup code: ${config.homekit.pincode}`);
    break;
  }
  case 'add-speaker': {
    need(2, 'add-speaker <id> <name>');
    const c = store.loadConfig();
    const [id, ...name] = args;
    store.saveConfig(withSpeaker(c, id, name.join(' '), true));
    console.log(`Added speaker ${name.join(' ')}.`);
    break;
  }
  case 'add-user': {
    need(2, 'add-user <name> <pin>');
    const c = store.loadConfig();
    const [name, pin] = args;
    addUser(c, name, pin);
    store.saveConfig(c);
    console.log(`Saved PIN for ${name}.`);
    break;
  }
  case 'add-device': {
    need(1, 'add-device <name> [--shared | --admin]');
    const c = store.loadConfig();
    const shared = args.includes('--shared');
    const admin = args.includes('--admin') || !c.devices.some((d) => d.admin);
    const name = args.filter((a) => a !== '--shared' && a !== '--admin').join(' ');
    const { token } = newDevice(c, name, { kind: shared ? 'shared' : 'personal', admin });
    store.saveConfig(c);
    const link = `http://${await lanAddress()}:${c.api.port}/#pair=${token}`;
    console.log(`${name} (${shared ? 'shared, PIN to disarm' : admin ? 'admin, one-tap disarm' : 'personal, one-tap disarm'}).`);
    console.log(`Open this link on the device, or scan the QR code:\n${link}\n`);
    qrcode.generate(link, { small: true });
    break;
  }
  case 'show': {
    const c = store.loadConfig();
    console.log(JSON.stringify({ ...c, homeAssistant: c.homeAssistant?.url, users: c.users.map((u) => u.name), devices: c.devices.map((d) => `${d.name} (${d.kind ?? 'personal'})`) }, null, 2));
    break;
  }
  default:
    console.log('Commands: init, add-speaker, add-user, add-device, show');
}
