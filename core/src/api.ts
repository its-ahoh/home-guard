import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { AlarmCore, clampSeconds } from './alarm.js';
import { checkAccess, normalizeUrl } from './homeassistant.js';
import { Phones } from './phones.js';
import { HomeAssistantSensors } from './sensors.js';
import {
  findSpeakers,
  playProblem,
  SOUNDS,
  SOUNDS_DIR,
  soundsOf,
  testSpeaker,
  volumesOf,
  withNewHomePods,
  withSounds,
  withSpeaker,
  withVolumes,
} from './speakers.js';
import { Store } from './store.js';
import { deviceId, Pairing, renameDevice, roleOf, savePin, setHomeName, setRole, toRole, withNextOwner, withoutDevice } from './devices.js';
import { lanAddress } from './net.js';
import { qrSvg } from './qr.js';
import { ArmMode, Config, Device, HistoryEntry, Snapshot } from './types.js';

const MODES: ArmMode[] = ['home', 'away'];
/** What a device may do without being an owner. */
const EVERYONE = [
  'GET /api/state',
  'GET /api/history',
  'POST /api/arm',
  'POST /api/disarm',
  'POST /api/push-token',
  'PUT /api/me',
  'DELETE /api/me',
];
const LOCKOUT_AFTER = 5; // wrong PINs within 5 minutes
const LOCKOUT_MS = 60_000;

/**
 * Local API for the app. Every request carries "Authorization: Bearer <device token>"
 * (the WebSocket takes ?token=). Tokens come from pairing: Settings > Devices, or
 * "npm run cli -- add-device <name>".
 *
 *   GET  /api/setup                 -> { firstDevice }, no token needed
 *   POST /api/pair { code, name }   -> { token }, no token needed; the code comes from a link an owner made or,
 *                                      for the first device, from the core's log
 *   GET  /api/state                 -> { snapshot, sensors, homeAssistant, serverTime }
 *   POST /api/arm   { mode }        -> times come from settings
 *   POST /api/disarm { pin? }       -> personal devices need no PIN; shared ones: 403 wrong PIN, 429 locked out
 *   GET  /api/settings              -> { defaults, homeName, speakers, volumes, sounds, soundChoices, devices, pins }
 *   PUT  /api/settings { leaveSeconds?, countdownSeconds?, homeName?, volumes?: { alarm?, countdown? }, sounds?: { alarm?, countdown? } }
 *   PUT  /api/home-assistant { url, token }   -> checked before it is saved
 *   PUT  /api/sensors { id, watch }           -> while disarmed
 *   GET  /api/speakers              -> [{ id, name, on, found }], searches the network
 *   PUT  /api/speakers { id, name, on }
 *   POST /api/speakers/test { id }  -> chime on a chosen speaker, 502 if it fails
 *   GET  /api/phones                -> [{ id, name, on }], phones with the Home Assistant app; PUT { id, on }
 *   POST /api/phones/test { id }    -> sends a test alert, 502 if it fails
 *   POST /api/devices { name, role } -> { link, qr }, good for 10 minutes; PUT { id, name?, role?, nextOwner? }; DELETE { id }
 *                                      role: owner, member or shared
 *   PUT  /api/me { name }           -> renames the device that asks; not for shared screens
 *   DELETE /api/me                  -> unpairs the device that asks; { nextOwner? } is the id of the member who becomes
 *                                      an owner. If the only owner names nobody, the phone paired next takes over
 *   POST /api/pins { name, pin, until? }      -> a PIN for shared screens; it stops working at `until` (ms)
 *   PUT  /api/pins { current, name?, pin?, until? }; until: null means forever; DELETE { name }
 *   GET  /api/homekit               -> { paired, code?, qr? }
 *   GET  /api/history?limit=100     -> newest first
 *   POST /api/push-token { pushToken }
 *   WS   /api/events?token=...      -> { type: 'state', snapshot } | { type: 'history', entry }
 *                                      | { type: 'sensors', sensors, homeAssistant }
 *
 * A device that isn't an owner can only do what EVERYONE lists: see the state and history, arm, disarm, rename itself, unpair.
 *
 * Everything outside /api/ is the web app in web/, served without a token; it pairs
 * through the link "add-device" prints (http://<core>:8580/#pair=<token>).
 */
export function startApi(
  core: AlarmCore,
  sensors: HomeAssistantSensors,
  phones: Phones,
  store: Store,
  getConfig: () => Config,
  setConfig: (c: Config) => void,
  homeKit: () => { paired: boolean; code?: string; qr?: string },
) {
  const pairing = new Pairing(getConfig, setConfig);
  let wrongPins: number[] = [];
  let lockedUntil = 0;

  const deviceFor = (token: string | null | undefined): Device | undefined =>
    token ? getConfig().devices.find((d) => d.token === token) : undefined;

  const sensorsBody = () => ({ sensors: sensors.list(), homeAssistant: { status: sensors.status, url: getConfig().homeAssistant?.url ?? '' } });
  const stateBody = (snapshot: Snapshot, device: Device) => ({
    snapshot,
    ...sensorsBody(),
    defaults: getConfig().defaults,
    homeName: getConfig().homeName ?? '',
    device: { id: deviceId(device), name: device.name, kind: device.kind ?? 'personal', role: roleOf(device) },
    serverTime: Date.now(),
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/api/')) return serveWeb(url.pathname, res, req.headers.range);
      if (req.method === 'GET' && url.pathname === '/api/setup') return reply(res, 200, { firstDevice: pairing.open });
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        const body = await readJson(req);
        try {
          return reply(res, 200, { token: pairing.redeem(String(body.code ?? ''), String(body.name ?? '')) });
        } catch (err) {
          return reply(res, 403, { error: (err as Error).message });
        }
      }
      const device = deviceFor(req.headers.authorization?.replace(/^Bearer\s+/i, ''));
      if (!device) return reply(res, 401, { error: 'Unknown device. Pair this phone first.' });
      if (roleOf(device) !== 'owner' && !EVERYONE.includes(`${req.method} ${url.pathname}`)) {
        return reply(res, 403, { error: 'Only an owner can do this' });
      }
      if (req.method === 'PUT' && url.pathname === '/api/me') {
        if (device.kind === 'shared') return reply(res, 403, { error: 'Only an owner can do this' });
        const name = String((await readJson(req)).name ?? '');
        setConfig(renameDevice(getConfig(), device, name));
        return reply(res, 200, stateBody(core.snapshot(), deviceFor(device.token)!));
      }
      if (req.method === 'DELETE' && url.pathname === '/api/me') {
        const { nextOwner } = await readJson(req);
        if (nextOwner !== undefined && roleOf(device) !== 'owner') return reply(res, 403, { error: 'Only an owner can do this' });
        const config = getConfig();
        saveDevices(withoutDevice(nextOwner === undefined ? config : withNextOwner(config, String(nextOwner)), device));
        return reply(res, 204, null);
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return reply(res, 200, stateBody(core.snapshot(), device));
      }

      if (req.method === 'POST' && url.pathname === '/api/arm') {
        const body = await readJson(req);
        if (!MODES.includes(body.mode)) return reply(res, 400, { error: 'mode must be home or away' });
        try {
          const snapshot = core.arm(body.mode, {
            // A shared screen can't pause or delay the alarm, as that needs a PIN: no times of its own, and
            // no time to leave while armed.
            leaveSeconds: device.kind !== 'shared' ? optionalNumber(body.leaveSeconds) : core.snapshot().state === 'armed' ? 0 : undefined,
            countdownSeconds: device.kind !== 'shared' ? optionalNumber(body.countdownSeconds) : undefined,
            by: device.name,
          });
          return reply(res, 200, stateBody(snapshot, device));
        } catch (err) {
          return reply(res, 409, { error: (err as Error).message });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/disarm') {
        if (device.kind !== 'shared') {
          core.disarm(device.name);
          return reply(res, 200, stateBody(core.snapshot(), device));
        }
        const now = Date.now();
        if (now < lockedUntil) return reply(res, 429, { error: 'Too many wrong PINs. Try again in a minute.' });
        const body = await readJson(req);
        if (!core.disarmWithPin(String(body.pin ?? ''))) {
          wrongPins = [...wrongPins.filter((t) => now - t < 5 * 60_000), now];
          if (wrongPins.length >= LOCKOUT_AFTER) {
            lockedUntil = now + LOCKOUT_MS;
            wrongPins = [];
          }
          return reply(res, 403, { error: 'Wrong PIN' });
        }
        wrongPins = [];
        return reply(res, 200, stateBody(core.snapshot(), device));
      }

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        return reply(res, 200, settingsBody(getConfig()));
      }

      if (req.method === 'PUT' && url.pathname === '/api/settings') {
        const body = await readJson(req);
        const config = getConfig();
        const named = structuredClone(withSounds(body.volumes ? withVolumes(config, body.volumes) : config, body.sounds ?? {}));
        if (body.homeName !== undefined) setHomeName(named, String(body.homeName));
        const pick = (v: unknown, old: number) => (v === undefined || v === null ? old : clampSeconds(Number(v)));
        setConfig({
          ...named,
          defaults: {
            leaveSeconds: pick(body.leaveSeconds, config.defaults.leaveSeconds),
            countdownSeconds: pick(body.countdownSeconds, config.defaults.countdownSeconds),
          },
        });
        return reply(res, 200, settingsBody(getConfig()));
      }

      if (req.method === 'PUT' && (url.pathname === '/api/home-assistant' || url.pathname === '/api/sensors')) {
        const body = await readJson(req);
        if (url.pathname === '/api/sensors') {
          try {
            sensors.setWatch(String(body.id), Boolean(body.watch));
          } catch (err) {
            return reply(res, 409, { error: (err as Error).message });
          }
        } else {
          const access = { url: normalizeUrl(String(body.url ?? '')), token: String(body.token ?? '').trim() };
          if (!access.token) return reply(res, 400, { error: 'Paste the access token' });
          await checkAccess(access);
          setConfig({ ...getConfig(), homeAssistant: access });
        }
        return reply(res, 200, stateBody(core.snapshot(), device));
      }

      if (url.pathname === '/api/speakers' || url.pathname === '/api/speakers/test') {
        const chosen = () => getConfig().speakers ?? [];
        if (req.method === 'GET' && url.pathname === '/api/speakers') {
          const found = await findSpeakers().catch((err: Error) => {
            console.warn(`[speakers] search: ${err.message}`);
            throw new Error(/ENOENT/.test(err.message) ? playProblem(err.message) : 'Could not search for speakers');
          });
          const updated = withNewHomePods(getConfig(), found);
          if (updated) setConfig(updated);
          const on = new Set(chosen().map((s) => s.id));
          const foundIds = new Set(found.map((s) => s.id));
          return reply(res, 200, [
            ...found.map((s) => ({ id: s.id, name: s.name, on: on.has(s.id), found: true })),
            ...chosen().filter((s) => !foundIds.has(s.id)).map((s) => ({ id: s.id, name: s.name, on: true, found: false })),
          ]);
        }
        const body = await readJson(req);
        const id = String(body.id ?? '');
        if (req.method === 'PUT' && url.pathname === '/api/speakers') {
          if (!id) return reply(res, 400, { error: 'Unknown speaker' });
          setConfig(withSpeaker(getConfig(), id, String(body.name ?? id), Boolean(body.on)));
          return reply(res, 200, settingsBody(getConfig()));
        }
        if (req.method === 'POST' && url.pathname === '/api/speakers/test') {
          const speaker = chosen().find((s) => s.id === id);
          if (!speaker) return reply(res, 404, { error: 'Switch the speaker on first' });
          if (['countdown', 'triggered'].includes(core.snapshot().state)) return reply(res, 409, { error: 'Disarm first' });
          try {
            await testSpeaker(speaker, getConfig());
          } catch (err) {
            return reply(res, 502, { error: (err as Error).message });
          }
          return reply(res, 204, null);
        }
      }

      if (url.pathname === '/api/phones' && req.method === 'GET') {
        if (sensors.status !== 'connected') return reply(res, 502, { error: "Can't reach Home Assistant" });
        return reply(res, 200, await phones.list());
      }
      if (url.pathname === '/api/phones' && req.method === 'PUT') {
        const body = await readJson(req);
        return reply(res, 200, phones.setOn(String(body.id ?? ''), Boolean(body.on)));
      }
      if (url.pathname === '/api/phones/test' && req.method === 'POST') {
        try {
          await phones.test(String((await readJson(req)).id ?? ''));
        } catch (err) {
          return reply(res, 502, { error: (err as Error).message });
        }
        return reply(res, 204, null);
      }

      if (['/api/devices', '/api/pins', '/api/homekit'].includes(url.pathname)) {
        if (req.method === 'GET' && url.pathname === '/api/homekit') return reply(res, 200, homeKit());
        const body = await readJson(req);
        const config = structuredClone(getConfig());
        if (req.method === 'POST' && url.pathname === '/api/devices') {
          const code = pairing.invite(String(body.name ?? ''), toRole(body.role));
          const link = `http://${await linkHost(req, config.api.port)}/#join=${code}`;
          return reply(res, 200, { link, qr: qrSvg(link) });
        }
        if (req.method === 'PUT' && url.pathname === '/api/devices') {
          const changed = config.devices.find((d) => deviceId(d) === body.id);
          if (!changed) return reply(res, 404, { error: 'Unknown device' });
          const renamed = body.name === undefined ? config : renameDevice(config, changed, String(body.name));
          const owned = body.nextOwner === undefined ? renamed : withNextOwner(renamed, String(body.nextOwner));
          saveDevices(body.role === undefined ? owned : setRole(owned, changed, toRole(body.role)));
          return reply(res, 200, settingsBody(getConfig()));
        }
        if (req.method === 'DELETE' && url.pathname === '/api/devices') {
          const gone = config.devices.find((d) => deviceId(d) === body.id);
          if (!gone) return reply(res, 404, { error: 'Unknown device' });
          if (gone.token === device.token) return reply(res, 409, { error: 'Remove this device from another one' });
          saveDevices(withoutDevice(config, gone));
          return reply(res, 200, settingsBody(getConfig()));
        }
        if (url.pathname === '/api/pins' && (req.method === 'POST' || req.method === 'PUT')) {
          const change = {
            name: body.name === undefined ? undefined : String(body.name),
            pin: body.pin === undefined ? undefined : String(body.pin),
            until: body.until == null ? body.until : Number(body.until),
          };
          savePin(config, change, req.method === 'PUT' ? String(body.current ?? '') : undefined);
          setConfig(config);
          return reply(res, 200, settingsBody(getConfig()));
        }
        if (req.method === 'DELETE' && url.pathname === '/api/pins') {
          setConfig({ ...config, users: config.users.filter((u) => u.name !== body.name) });
          return reply(res, 200, settingsBody(getConfig()));
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/history') {
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') ?? 100)));
        return reply(res, 200, store.readHistory(limit));
      }

      if (req.method === 'POST' && url.pathname === '/api/push-token') {
        const body = await readJson(req);
        const config = getConfig();
        setConfig({
          ...config,
          devices: config.devices.map((d) => (d.token === device.token ? { ...d, pushToken: String(body.pushToken) } : d)),
        });
        return reply(res, 204, null);
      }

      return reply(res, 404, { error: 'Not found' });
    } catch (err) {
      return reply(res, 400, { error: (err as Error).message });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  const sockets = new WeakMap<WebSocket, string>(); // connection -> device token
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/api/events' || !deviceFor(url.searchParams.get('token'))) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, url.searchParams.get('token') ?? '');
      ws.send(JSON.stringify({ type: 'state', snapshot: core.snapshot() }));
    });
  });

  const disconnect = (d: Device) => wss.clients.forEach((c) => sockets.get(c) === d.token && c.close());

  /** Saves the devices. One that is gone loses its connection; one with a new role reconnects and gets it. */
  const saveDevices = (config: Config) => {
    const before = getConfig().devices;
    setConfig(config);
    for (const old of before) {
      const device = config.devices.find((d) => d.token === old.token);
      if (!device || roleOf(device) !== roleOf(old)) disconnect(old);
    }
  };

  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    wss.clients.forEach((c) => c.readyState === WebSocket.OPEN && c.send(data));
  };
  core.on('change', (snapshot: Snapshot) => broadcast({ type: 'state', snapshot }));
  sensors.on('change', () => broadcast({ type: 'sensors', ...sensorsBody() }));
  core.on('history', (entry: HistoryEntry) => broadcast({ type: 'history', entry }));

  const { port } = getConfig().api;
  server.listen(port, () => console.log(`[api] listening on port ${port}`));
  return server;
}

function settingsBody(config: Config) {
  return {
    defaults: config.defaults,
    homeName: config.homeName ?? '',
    speakers: (config.speakers ?? []).map((s) => s.name),
    volumes: volumesOf(config),
    sounds: soundsOf(config),
    soundChoices: SOUNDS,
    devices: config.devices.map((d) => ({ id: deviceId(d), name: d.name, role: roleOf(d) })),
    pins: config.users.map((u) => ({ name: u.name, until: u.until ?? null })),
  };
}

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wav': 'audio/wav',
};

async function serveWeb(pathname: string, res: ServerResponse, range?: string): Promise<void> {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  if (rel.startsWith('..')) return reply(res, 404, { error: 'Not found' });
  const file = rel.startsWith('sounds/') ? join(SOUNDS_DIR, rel.slice(7)) : join(WEB_DIR, rel === '' ? 'index.html' : rel);
  try {
    const data = await readFile(file);
    const headers = { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' };
    // Safari only plays a sound that it can ask for in parts
    const [, from, to] = range?.match(/^bytes=(\d+)-(\d*)$/) ?? [];
    if (from !== undefined && Number(from) < data.length) {
      const part = data.subarray(Number(from), to ? Number(to) + 1 : undefined);
      const last = Number(from) + part.length - 1;
      res.writeHead(206, { ...headers, 'content-range': `bytes ${from}-${last}/${data.length}`, 'content-length': part.length });
      return void res.end(part);
    }
    res.writeHead(200, { ...headers, 'accept-ranges': 'bytes' });
    res.end(data);
  } catch {
    reply(res, 404, { error: 'Not found' });
  }
}

/** Address for a pairing link: the one this page was opened with, as that works on this network. */
async function linkHost(req: IncomingMessage, port: number): Promise<string> {
  const host = req.headers.host ?? '';
  return /^[\w.-]+(:\d+)?$/.test(host) && !/^(localhost|127\.)/.test(host) ? host : `${await lanAddress()}:${port}`;
}

function optionalNumber(v: unknown): number | undefined {
  return v === undefined || v === null ? undefined : Number(v);
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, body === null ? {} : { 'content-type': 'application/json' });
  res.end(body === null ? undefined : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('Body too large');
  }
  return raw ? JSON.parse(raw) : {};
}
