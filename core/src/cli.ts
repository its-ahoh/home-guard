import { randomBytes } from 'node:crypto';
import { newConfig, Store } from './store.js';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import qrcode from 'qrcode-terminal';
import { hashPin } from './pin.js';

/**
 * Setup commands:
 *   init [name]                  create data/config.json
 *   add-speaker <id> <name>      a HomePod or AirPlay speaker for the alarm (id from: atvremote scan)
 *   add-user <name> <pin>        a person who can disarm
 *   add-device <name> [--shared] a phone (personal, one-tap disarm) or a shared screen (PIN);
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
    c.speakers = [...(c.speakers ?? []).filter((s) => s.id !== id), { id, name: name.join(' ') }];
    store.saveConfig(c);
    console.log(`Added speaker ${name.join(' ')}.`);
    break;
  }
  case 'add-user': {
    need(2, 'add-user <name> <pin>');
    const c = store.loadConfig();
    const [name, pin] = args;
    c.users = [...c.users.filter((u) => u.name !== name), { name, pinHash: hashPin(pin) }];
    store.saveConfig(c);
    console.log(`Saved PIN for ${name}.`);
    break;
  }
  case 'add-device': {
    need(1, 'add-device <name> [--shared]');
    const c = store.loadConfig();
    const shared = args.includes('--shared');
    const name = args.filter((a) => a !== '--shared').join(' ');
    const token = randomBytes(24).toString('base64url');
    c.devices = [...c.devices, { name, token, kind: shared ? 'shared' : 'personal' }];
    store.saveConfig(c);
    const link = `http://${await lanAddress()}:${c.api.port}/#pair=${token}`;
    console.log(`${name} (${shared ? 'shared, PIN to disarm' : 'personal, one-tap disarm'}).`);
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

/**
 * This machine's address on the home network, for the pairing link: the one it reaches other
 * networks from. The first address in the list can belong to Docker on a NAS.
 */
async function lanAddress(): Promise<string> {
  const socket = createSocket('udp4');
  try {
    // Connecting a UDP socket only picks a route. Nothing is sent. 192.0.2.1 is reserved for examples.
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(9, '192.0.2.1', resolve);
    });
    return socket.address().address;
  } catch {
    // No route out: use the first address there is.
  } finally {
    socket.close();
  }
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return 'localhost';
}
