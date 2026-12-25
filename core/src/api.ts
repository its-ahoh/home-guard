import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { AlarmCore, clampSeconds } from './alarm.js';
import { checkAccess, normalizeUrl } from './homeassistant.js';
import { HomeAssistantSensors } from './sensors.js';
import { findSpeakers, playProblem, testSpeaker, withNewHomePods, withSpeaker } from './speakers.js';
import { Store } from './store.js';
import { addUser, deviceId, FirstPairing, newDevice } from './devices.js';
import { lanAddress } from './net.js';
import { qrSvg } from './qr.js';
import { ArmMode, Config, Device, HistoryEntry, Snapshot } from './types.js';

const MODES: ArmMode[] = ['home', 'away'];
const LOCKOUT_AFTER = 5; // wrong PINs within 5 minutes
const LOCKOUT_MS = 60_000;

/**
 * Local API for the app. Every request carries "Authorization: Bearer <device token>"
 * (the WebSocket takes ?token=). Tokens come from pairing: Settings > People and devices, or
 * "npm run cli -- add-device <name>".
 *
 *   GET  /api/setup                 -> { firstDevice }, no token needed
 *   POST /api/pair { code, name }   -> { token }, no token needed; only until the first personal device is paired
 *   GET  /api/state                 -> { snapshot, sensors, homeAssistant, serverTime }
 *   POST /api/arm   { mode }        -> times come from settings
 *   POST /api/disarm { pin? }       -> personal devices need no PIN; shared ones: 403 wrong PIN, 429 locked out
 *   GET  /api/settings              -> { defaults, speakers, devices, users }
 *   PUT  /api/settings { leaveSeconds?, countdownSeconds? }
 *   PUT  /api/home-assistant { url, token }   -> checked before it is saved; personal devices only
 *   PUT  /api/sensors { id, watch }           -> while disarmed; personal devices only
 *   GET  /api/speakers              -> [{ id, name, on, found }], searches the network; personal devices only
 *   PUT  /api/speakers { id, name, on }       -> personal devices only
 *   POST /api/speakers/test { id }  -> chime on a chosen speaker, 502 if it fails; personal devices only
 *   POST /api/devices { name, shared }  -> { link, qr }; DELETE { id }; personal devices only
 *   POST /api/users { name, pin }; DELETE { name }                    ; personal devices only
 *   GET  /api/homekit               -> { paired, code?, qr? }; personal devices only
 *   GET  /api/history?limit=100     -> newest first
 *   POST /api/push-token { pushToken }
 *   WS   /api/events?token=...      -> { type: 'state', snapshot } | { type: 'history', entry }
 *                                      | { type: 'sensors', sensors, homeAssistant }
 *
 * Everything outside /api/ is the web app in web/, served without a token; it pairs
 * through the link "add-device" prints (http://<core>:8580/#pair=<token>).
 */
export function startApi(
  core: AlarmCore,
  sensors: HomeAssistantSensors,
  store: Store,
  getConfig: () => Config,
  setConfig: (c: Config) => void,
  homeKit: () => { paired: boolean; code?: string; qr?: string },
) {
  const firstPairing = new FirstPairing(getConfig);
  let wrongPins: number[] = [];
  let lockedUntil = 0;

  const deviceFor = (token: string | null | undefined): Device | undefined =>
    token ? getConfig().devices.find((d) => d.token === token) : undefined;

  const sensorsBody = () => ({ sensors: sensors.list(), homeAssistant: { status: sensors.status, url: getConfig().homeAssistant?.url ?? '' } });
  const stateBody = (snapshot: Snapshot, device: Device) => ({
    snapshot,
    ...sensorsBody(),
    defaults: getConfig().defaults,
    device: { id: deviceId(device), name: device.name, kind: device.kind ?? 'personal' },
    serverTime: Date.now(),
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/api/')) return serveWeb(url.pathname, res);
      if (req.method === 'GET' && url.pathname === '/api/setup') return reply(res, 200, { firstDevice: firstPairing.open });
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        const body = await readJson(req);
        const problem = firstPairing.check(String(body.code ?? ''));
        if (problem) return reply(res, 403, { error: problem });
        const config = structuredClone(getConfig());
        const { token } = newDevice(config, String(body.name ?? ''), 'personal');
        setConfig(config);
        return reply(res, 200, { token });
      }
      const device = deviceFor(req.headers.authorization?.replace(/^Bearer\s+/i, ''));
      if (!device) return reply(res, 401, { error: 'Unknown device. Pair this phone first.' });

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return reply(res, 200, stateBody(core.snapshot(), device));
      }

      if (req.method === 'POST' && url.pathname === '/api/arm') {
        const body = await readJson(req);
        if (!MODES.includes(body.mode)) return reply(res, 400, { error: 'mode must be home or away' });
        try {
          const snapshot = core.arm(body.mode, {
            // Time to leave pauses the alarm. While armed, a shared screen can't pause it, as that needs a PIN.
            leaveSeconds: device.kind === 'shared' && core.snapshot().state === 'armed' ? 0 : optionalNumber(body.leaveSeconds),
            countdownSeconds: optionalNumber(body.countdownSeconds),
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
        const who = core.disarmWithPin(String(body.pin ?? ''));
        if (!who) {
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
        const pick = (v: unknown, old: number) => (v === undefined || v === null ? old : clampSeconds(Number(v)));
        setConfig({
          ...config,
          defaults: {
            leaveSeconds: pick(body.leaveSeconds, config.defaults.leaveSeconds),
            countdownSeconds: pick(body.countdownSeconds, config.defaults.countdownSeconds),
          },
        });
        return reply(res, 200, settingsBody(getConfig()));
      }

      if (req.method === 'PUT' && (url.pathname === '/api/home-assistant' || url.pathname === '/api/sensors')) {
        if (device.kind === 'shared') return reply(res, 403, { error: 'Change this on your own phone' });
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
        if (device.kind === 'shared') return reply(res, 403, { error: 'Change this on your own phone' });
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
            await testSpeaker(speaker);
          } catch (err) {
            return reply(res, 502, { error: (err as Error).message });
          }
          return reply(res, 204, null);
        }
      }

      if (['/api/devices', '/api/users', '/api/homekit'].includes(url.pathname)) {
        if (device.kind === 'shared') return reply(res, 403, { error: 'Change this on your own phone' });
        if (req.method === 'GET' && url.pathname === '/api/homekit') return reply(res, 200, homeKit());
        const body = await readJson(req);
        const config = structuredClone(getConfig());
        if (req.method === 'POST' && url.pathname === '/api/devices') {
          const { token } = newDevice(config, String(body.name ?? ''), body.shared ? 'shared' : 'personal');
          const link = `http://${await linkHost(req, config.api.port)}/#pair=${token}`;
          setConfig(config);
          return reply(res, 200, { link, qr: qrSvg(link) });
        }
        if (req.method === 'DELETE' && url.pathname === '/api/devices') {
          const gone = config.devices.find((d) => deviceId(d) === body.id);
          if (!gone) return reply(res, 404, { error: 'Unknown device' });
          if (gone.token === device.token) return reply(res, 409, { error: 'Remove this device from another one' });
          setConfig({ ...config, devices: config.devices.filter((d) => d !== gone) });
          wss.clients.forEach((c) => sockets.get(c) === gone.token && c.close());
          return reply(res, 200, settingsBody(getConfig()));
        }
        if (req.method === 'POST' && url.pathname === '/api/users') {
          addUser(config, String(body.name ?? ''), String(body.pin ?? ''));
          setConfig(config);
          return reply(res, 200, settingsBody(getConfig()));
        }
        if (req.method === 'DELETE' && url.pathname === '/api/users') {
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
    speakers: (config.speakers ?? []).map((s) => s.name),
    devices: config.devices.map((d) => ({ id: deviceId(d), name: d.name, kind: d.kind ?? 'personal' })),
    users: config.users.map((u) => u.name),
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
};

async function serveWeb(pathname: string, res: ServerResponse): Promise<void> {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  if (rel.startsWith('..')) return reply(res, 404, { error: 'Not found' });
  const file = join(WEB_DIR, rel === '' ? 'index.html' : rel);
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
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
