// Home Guard web app. Plain JavaScript with no build step, so the core (and later an
// ESP32) can serve it as static files. Talks to the core's /api with this device's token.
'use strict';

const TOKEN_KEY = 'homeGuard.token';
const MODES = [
  { id: 'home', label: 'Home', icon: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z' },
  { id: 'away', label: 'Away', icon: 'M14 4h5v16h-5 M10 8l-4 4 4 4 M6 12h10' },
];
const SECOND_CHOICES = [0, 15, 30, 45, 60, 90, 120, 180];
const GEAR =
  'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z';
const SHIELD = 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z';
const DOOR = 'M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17 M3 21h18 M15 12h.01';

// ---------- state ----------
const app = {
  token: localStorage.getItem(TOKEN_KEY),
  snapshot: null,
  sensors: [],
  homeAssistant: null, // { status, url }
  haForm: { url: '', token: '', busy: false, error: '' },
  defaults: null,
  homeName: '',
  device: null,
  clockOffset: 0, // serverTime - Date.now()
  offline: false,
  lastUpdate: null,
  history: null,
  historyFilter: 'all',
  settings: null,
  speakers: null, // { list, error }; null = not searched yet
  phones: null, // { list, error }; null = not asked yet
  phoneTests: {}, // id -> 'busy' | 'sent' | what went wrong
  speakerTests: {}, // id -> 'busy' | 'played' | what went wrong
  pin: '',
  pinError: '',
  pinFor: null, // 'disarm' while a shared screen is asking for a PIN outside countdown/alarm
  setupError: '',
  joinCode: '', // from the link this page was opened with
  firstDevice: false, // nothing is paired yet, so the setup page takes the code from the core's log
  draft: {}, // what is typed in the add device and PIN forms
  newDevice: null, // { name, link, qr } just added
  handover: null, // what the only owner is about to do, while choosing the next owner
  homeKit: null, // { paired, code, qr }
};

// A link made in Settings ends in #join=<code>, one from the command line in #pair=<token>.
(function takePairingToken() {
  const join = location.hash.match(/join=([\w-]+)/);
  if (join) {
    app.joinCode = join[1];
    history.replaceState(null, '', location.pathname + '#/');
    return;
  }
  const m = location.hash.match(/pair=([\w-]+)/);
  if (m) {
    app.token = m[1];
    localStorage.setItem(TOKEN_KEY, app.token);
    history.replaceState(null, '', location.pathname + '#/');
  }
})();

// ---------- helpers ----------
const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = (d, size = 24, color = 'currentColor', width = 1.8) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d
    .split(' M')
    .map((p, i) => `<path d="${i ? 'M' + p : p}"/>`)
    .join('')}</svg>`;
const chevron = `<span class="chev">${icon('M9 6l6 6-6 6', 18, '#9CA3AF', 2)}</span>`;
const sensorName = (id) => app.sensors.find((s) => s.id === id)?.name ?? id;
// Old history can still say "night", a mode that is gone.
const modeLabel = (m) => MODES.find((x) => x.id === m)?.label ?? (m === 'night' ? 'Night' : '');
const now = () => Date.now() + app.clockOffset;
const secondsLeft = () => (app.snapshot?.timerEndsAt ? Math.max(0, Math.ceil((app.snapshot.timerEndsAt - now()) / 1000)) : 0);
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtSeconds = (s, zero = 'Instant') => (s === 0 ? zero : s < 60 || s % 60 ? `${s} s` : `${s / 60} min`);
const route = () => (location.hash.replace(/^#/, '') || '/').split('?')[0];
const isShared = () => app.device?.kind === 'shared';
const isOwner = () => app.device?.role === 'owner';
const ROLES = [
  ['owner', 'Owner', 'Controls everything'],
  ['member', 'Member', 'Arms, and disarms with one tap'],
  ['shared', 'Shared screen', 'Arms, and needs a PIN to disarm'],
];
// How long a new PIN works: id, label, days, months.
const PIN_TIMES = [
  ['1d', '1 day', 1, 0],
  ['1w', '1 week', 7, 0],
  ['1m', '1 month', 0, 1],
  ['3m', '3 months', 0, 3],
  ['6m', '6 months', 0, 6],
  ['1y', '1 year', 0, 12],
];
function endOf(id) {
  const [, , days, months] = PIN_TIMES.find((x) => x[0] === id);
  const end = new Date(now());
  end.setDate(end.getDate() + days);
  end.setMonth(end.getMonth() + months);
  return end.getTime();
}
const pinEnd = (until) => (until === null ? 'Always valid' : `${until > now() ? 'Until' : 'Expired'} ${new Date(until).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })}`);
const roleLabel = (role) => ROLES.find(([id]) => id === role)?.[1] ?? '';
const homeTitle = () => `<h1>${esc(app.homeName || 'Home Guard')}</h1>`;

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}`, ...(options.headers ?? {}) },
  });
  if (res.status === 401) {
    forgetDevice('This device is no longer paired. Pair it again.');
    throw new Error('unpaired');
  }
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(body?.error ?? `Error ${res.status}`), { status: res.status });
  return body;
}

function forgetDevice(message = '') {
  localStorage.removeItem(TOKEN_KEY);
  app.token = null;
  app.setupError = message;
  socket?.close();
  render();
  if (app.joinCode) return useJoinCode();
  checkSetup();
}

function applyState(body) {
  app.snapshot = body.snapshot;
  app.sensors = body.sensors;
  app.homeAssistant = body.homeAssistant;
  app.defaults = body.defaults;
  app.homeName = body.homeName;
  app.device = body.device;
  app.clockOffset = body.serverTime - Date.now();
  app.lastUpdate = Date.now();
}

// ---------- live connection ----------
let socket = null;
let retryMs = 1000;

async function connect() {
  if (!app.token) {
    render();
    return checkSetup();
  }
  try {
    applyState(await api('/api/state'));
  } catch (err) {
    if (err.message === 'unpaired') return;
    app.offline = true;
    render();
    return setTimeout(connect, retryMs = Math.min(retryMs * 2, 15000));
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${proto}://${location.host}/api/events?token=${encodeURIComponent(app.token)}`);
  socket.onopen = () => {
    app.offline = false;
    retryMs = 1000;
    render();
  };
  socket.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'state') {
      const before = app.snapshot?.state;
      app.snapshot = msg.snapshot;
      app.lastUpdate = Date.now();
      if (before !== msg.snapshot.state) onStateChanged(before, msg.snapshot.state);
      render();
    } else if (msg.type === 'sensors') {
      app.sensors = msg.sensors;
      app.homeAssistant = msg.homeAssistant;
      render();
    } else if (msg.type === 'history' && app.history) {
      app.history.unshift(msg.entry);
      if (route() === '/history') render();
    }
  };
  socket.onclose = () => {
    socket = null;
    if (!app.token) return;
    app.offline = true;
    render();
    setTimeout(connect, retryMs = Math.min(retryMs * 2, 15000));
  };
}

function onStateChanged(before, after) {
  app.pin = '';
  app.pinError = '';
  if (after === 'disarmed') app.pinFor = null;
  if ((after === 'countdown' || after === 'triggered') && route() !== '/') location.hash = '#/';
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && app.token && !socket) connect();
});

// ---------- actions ----------
async function arm(mode) {
  try {
    applyState(await api('/api/arm', { method: 'POST', body: JSON.stringify({ mode }) }));
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function disarm() {
  if (isShared()) {
    app.pinFor = 'disarm';
    app.pin = '';
    app.pinError = '';
    return render();
  }
  try {
    applyState(await api('/api/disarm', { method: 'POST', body: '{}' }));
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function pressKey(k) {
  if (k === 'del') app.pin = app.pin.slice(0, -1);
  else if (app.pin.length < 8) app.pin += k;
  app.pinError = '';
  render();
}

async function submitPin() {
  if (app.pin.length < 4) return;
  try {
    applyState(await api('/api/disarm', { method: 'POST', body: JSON.stringify({ pin: app.pin }) }));
    app.pinFor = null;
  } catch (err) {
    app.pinError = err.status === 403 ? 'Wrong PIN' : err.message;
  }
  app.pin = '';
  render();
}

async function saveTiming(key, value) {
  try {
    app.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ [key]: Number(value) }) });
    app.defaults = app.settings.defaults;
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function saveVolume(sound, value) {
  try {
    app.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ volumes: { [sound]: Number(value) } }) });
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

const preview = new Audio();

/** Plays a sound once on this phone, and uses it from now on. */
async function chooseSound(sound, id) {
  preview.src = `sounds/${sound}-${id}.wav`;
  preview.play().catch(() => {}); // stopped by the next tap
  if (app.settings.sounds[sound] === id) return;
  try {
    app.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ sounds: { [sound]: id } }) });
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function connectHomeAssistant() {
  const form = app.haForm;
  form.busy = true;
  form.error = '';
  render();
  try {
    applyState(await api('/api/home-assistant', { method: 'PUT', body: JSON.stringify({ url: form.url, token: form.token }) }));
    app.haForm = { url: '', token: '', busy: false, error: '' };
    location.hash = '#/sensors';
  } catch (err) {
    form.busy = false;
    form.error = err.message;
  }
  render();
}

async function setWatch(id, watch) {
  try {
    applyState(await api('/api/sensors', { method: 'PUT', body: JSON.stringify({ id, watch }) }));
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function loadSpeakers() {
  app.speakers = { list: null, error: '' };
  app.speakerTests = {};
  const mine = app.speakers;
  try {
    mine.list = await api('/api/speakers');
  } catch (err) {
    mine.error = err.message;
  }
  render();
}

async function setSpeaker(id, on) {
  const speaker = app.speakers.list.find((s) => s.id === id);
  try {
    app.settings = await api('/api/speakers', { method: 'PUT', body: JSON.stringify({ id, name: speaker.name, on }) });
    speaker.on = on;
    delete app.speakerTests[id];
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function testSpeaker(id) {
  app.speakerTests[id] = 'busy';
  render();
  try {
    await api('/api/speakers/test', { method: 'POST', body: JSON.stringify({ id }) });
    app.speakerTests[id] = 'played';
  } catch (err) {
    app.speakerTests[id] = err.message;
  }
  render();
}

async function loadPhones() {
  app.phones = { list: null, error: '' };
  app.phoneTests = {};
  const mine = app.phones;
  try {
    mine.list = await api('/api/phones');
  } catch (err) {
    mine.error = err.message;
  }
  render();
}

async function setPhone(id, on) {
  try {
    app.phones.list = await api('/api/phones', { method: 'PUT', body: JSON.stringify({ id, on }) });
    delete app.phoneTests[id];
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function testPhone(id) {
  app.phoneTests[id] = 'busy';
  render();
  try {
    await api('/api/phones/test', { method: 'POST', body: JSON.stringify({ id }) });
    app.phoneTests[id] = 'sent';
  } catch (err) {
    app.phoneTests[id] = err.message;
  }
  render();
}

async function sendForm(path, body, done) {
  try {
    done(await api(path, { method: 'POST', body: JSON.stringify(body) }));
    app.draft = {};
  } catch (err) {
    app.draft.error = err.message;
  }
  render();
}

const addDevice = () =>
  sendForm('/api/devices', { name: app.draft.name, role: app.draft.role ?? 'member' }, (added) => {
    app.newDevice = { name: app.draft.name, ...added };
  });

async function savePin(current) {
  const { pinName, pin, expires } = app.draft;
  // An empty PIN field on an existing PIN means: keep it.
  const body = { name: pinName ?? current ?? '', pin: pin || (current === undefined ? '' : undefined) };
  if (expires !== undefined) body.until = expires === 'never' ? null : endOf(expires);
  try {
    app.settings = await api('/api/pins', { method: current === undefined ? 'POST' : 'PUT', body: JSON.stringify({ current, ...body }) });
    location.hash = '#/settings/pins';
  } catch (err) {
    app.draft.error = err.message;
  }
  render();
}

/** Owners rename any device, members their own. */
async function renameDevice(id) {
  const name = app.draft.deviceName ?? '';
  try {
    if (isOwner()) app.settings = await api('/api/devices', { method: 'PUT', body: JSON.stringify({ id, name }) });
    else applyState(await api('/api/me', { method: 'PUT', body: JSON.stringify({ name }) }));
    if (id === app.device.id) app.device.name = name.trim();
    app.draft = {};
    alertLater('Saved');
  } catch (err) {
    app.draft.error = err.message;
  }
  render();
}

async function changeRole(id, role) {
  if (id === app.device?.id) {
    if (possibleOwners().length) return askNextOwner({ role });
    if (!confirm('Give up the owner role on this device? It can no longer change settings.')) return render();
  }
  try {
    app.settings = await api('/api/devices', { method: 'PUT', body: JSON.stringify({ id, role }) });
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

/** The members to choose from before the only owner leaves or steps down. Empty if there is another owner. */
function possibleOwners() {
  const others = (app.settings?.devices ?? []).filter((d) => d.id !== app.device?.id);
  return isOwner() && !others.some((d) => d.role === 'owner') ? others.filter((d) => d.role === 'member') : [];
}

/** Opens the list of members. `then` is what happens next: { role } for this device, or { unpair: true }. */
function askNextOwner(then) {
  app.handover = then;
  app.draft = { nextOwner: possibleOwners()[0].id };
  render();
  $app.querySelector('.sheet input')?.focus();
}

function closeHandover() {
  app.handover = null;
  app.draft = {};
  render();
}

async function handOver() {
  const { role, unpair } = app.handover;
  const { nextOwner } = app.draft;
  try {
    if (unpair) {
      await api('/api/me', { method: 'DELETE', body: JSON.stringify({ nextOwner }) });
      app.handover = null;
      return forgetDevice();
    }
    app.settings = await api('/api/devices', { method: 'PUT', body: JSON.stringify({ id: app.device.id, role, nextOwner }) });
    closeHandover();
  } catch (err) {
    if (err.message === 'unpaired') return;
    app.draft.error = err.message;
    render();
  }
}

async function remove(path, body, question, next) {
  if (!confirm(question)) return;
  try {
    app.settings = await api(path, { method: 'DELETE', body: JSON.stringify(body) });
    location.hash = next;
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

async function saveHome(next) {
  const { homeName = app.homeName, leaveSeconds, countdownSeconds } = app.draft;
  // A time that wasn't touched stays as it is.
  const seconds = (value) => (value === undefined ? undefined : Number(value));
  try {
    app.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ homeName, leaveSeconds: seconds(leaveSeconds), countdownSeconds: seconds(countdownSeconds) }) });
    app.homeName = app.settings.homeName;
    app.defaults = app.settings.defaults;
    location.hash = next;
  } catch (err) {
    app.draft.error = err.message;
  }
  render();
}

async function unpair() {
  if (possibleOwners().length) return askNextOwner({ unpair: true });
  if (!confirm('Unpair this device? To use it again, an owner has to add it.')) return;
  try {
    await api('/api/me', { method: 'DELETE' });
    forgetDevice();
  } catch (err) {
    if (err.message === 'unpaired') return;
    alertLater(err.message);
    render();
  }
}

async function loadHomeKit() {
  app.homeKit = {};
  try {
    app.homeKit = await api('/api/homekit');
  } catch (err) {
    app.homeKit = { error: err.message };
  }
  render();
}

/** Asks whether this can be the first phone. */
async function checkSetup() {
  try {
    app.firstDevice = (await (await fetch('/api/setup')).json()).firstDevice;
    if (!app.token) render();
  } catch {}
}

async function pair(code) {
  const ua = navigator.userAgent;
  const name = ['iPhone', 'iPad', 'Android', 'Mac', 'Windows'].find((n) => ua.includes(n)) ?? 'First device';
  const res = await fetch('/api/pair', { method: 'POST', body: JSON.stringify({ code, name }) }).catch(() => null);
  const body = await res?.json().catch(() => null);
  if (body?.token) {
    // The first phone goes through the setup page once. Everything on it is in Settings too.
    if (app.firstDevice) location.hash = '#/welcome';
    app.firstDevice = false;
    return usePairing(body.token);
  }
  app.setupError = body?.error ?? "Can't reach Home Guard";
  render();
}

function useJoinCode() {
  const code = app.joinCode;
  app.joinCode = '';
  return pair(code);
}

function usePairing(token) {
  app.token = token;
  app.setupError = '';
  localStorage.setItem(TOKEN_KEY, token);
  connect();
}

function alertLater(message) {
  app.toast = message;
  setTimeout(() => {
    app.toast = null;
    render();
  }, 4000);
}

async function loadHistory() {
  try {
    app.history = await api('/api/history?limit=200');
  } catch {
    app.history = app.history ?? [];
  }
  render();
}

async function loadSettings() {
  try {
    app.settings = await api('/api/settings');
  } catch {}
  render();
}

// ---------- screens ----------
/** Draws the page, keeping the cursor in the field being typed in. */
function render() {
  const { ha, draft } = document.activeElement?.dataset ?? {};
  const field = ha ? `[data-ha="${ha}"]` : draft && document.activeElement.type === 'text' ? `[data-draft="${draft}"]` : '';
  const cursor = field ? document.activeElement.selectionStart : 0;
  draw();
  const input = field && $app.querySelector(field);
  if (!input) return;
  input.focus();
  input.setSelectionRange(cursor, cursor);
}

function draw() {
  if (!app.token) return ($app.innerHTML = setupScreen());
  if (route() === '/welcome' && isOwner()) return ($app.innerHTML = welcomeScreen());
  if (!app.snapshot) return ($app.innerHTML = app.offline ? shell(offlineBanner()) : '');
  const s = app.snapshot.state;
  if ((s === 'countdown' || s === 'triggered') && route() === '/') {
    return ($app.innerHTML = s === 'countdown' ? countdownScreen() : alarmScreen());
  }
  if (app.pinFor === 'disarm' && route() === '/') return ($app.innerHTML = pinScreen());
  const r = route();
  let body;
  if (r === '/sensors') body = sensorsPage();
  else if (r === '/history') body = historyPage();
  else if (r.startsWith('/settings')) body = settingsPage(r);
  else body = homePage();
  $app.innerHTML = shell(body);
}

function shell(body) {
  const r = route();
  const tab = (href, label, d, on) => `<a href="#${href}" class="${on ? 'on' : ''}">${icon(d, 22)}${label}</a>`;
  const s = app.snapshot?.state;
  const strip =
    (s === 'countdown' || s === 'triggered') && r !== '/'
      ? `<a href="#/" class="banner" style="background:${s === 'triggered' ? '#FEE2E2' : '#FFEDD5'};border-color:${s === 'triggered' ? '#F87171' : '#FDBA74'};text-decoration:none"><b style="color:#7F1D1D">${s === 'triggered' ? 'Alarm is on' : 'Countdown running'} · back</b></a>`
      : '';
  const sheet = app.handover && possibleOwners().length ? handoverSheet() : '';
  return `<div class="shell">
    <nav class="tabs" data-home="${esc(app.homeName || 'Home Guard')}" ${sheet ? 'inert' : ''}>
      ${tab('/', 'Alarm', SHIELD, r === '/')}
      ${tab('/sensors', 'Sensors', 'M5 3h10v18H5z M19 8v8', r === '/sensors')}
      ${tab('/history', 'History', 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z M12 8v4l3 2', r === '/history')}
      ${tab('/settings', 'Settings', GEAR, r.startsWith('/settings'))}
    </nav>
    <main class="page" ${sheet ? 'inert' : ''}>${app.offline ? offlineBanner() : homeAssistantBanner()}${strip}${body}${app.toast ? `<div class="banner"><span>${esc(app.toast)}</span></div>` : ''}</main>${sheet}
  </div>`;
}

function offlineBanner() {
  return `<div class="banner">${icon('M12 3l10 18H2z M12 10v5 M12 18h.01', 22, '#B45309', 2)}
    <div><b>Can't reach Home Guard</b><span>${app.lastUpdate ? `Last update ${fmtTime(app.lastUpdate)}` : 'Retrying…'}</span></div></div>`;
}

function homeAssistantBanner() {
  const status = app.homeAssistant?.status;
  if (route() === '/settings/home-assistant' || (status !== 'disconnected' && status !== 'auth_failed')) return '';
  return `<a href="#${isOwner() ? '/settings/home-assistant' : '/'}" class="banner" style="text-decoration:none">${icon('M12 3l10 18H2z M12 10v5 M12 18h.01', 22, '#B45309', 2)}
    <div><b>${status === 'auth_failed' ? 'Home Assistant refused the token' : "Can't reach Home Assistant"}</b><span>Doors and windows are not watched</span></div></a>`;
}

function homePage() {
  const snap = app.snapshot;
  const open = snap.openSensors.map(sensorName);
  const watched = app.sensors.filter((s) => s.watch);
  const connected = app.homeAssistant?.status === 'connected';
  const silent = connected ? watched.filter((s) => !s.available).map((s) => s.name) : [];
  const notResponding = silent.length ? `Not responding: ${esc(silent.join(', '))}` : '';
  let cls = '';
  let big = 'Disarmed';
  let sub = 'All doors and windows closed';
  if (!connected) sub = '';
  else if (!watched.length) sub = 'No doors or windows yet';
  else if (open.length || notResponding) sub = [open.length ? `${open.length} open: ${esc(open.join(', '))}` : '', notResponding].filter(Boolean).join('<br>');
  if (snap.state === 'leaving') {
    cls = 'armed';
    big = `Arming · ${modeLabel(snap.mode)}`;
    sub = `<span data-seconds>${secondsLeft()}</span> s to leave`;
  } else if (snap.state === 'armed') {
    cls = 'armed';
    big = `Armed · ${modeLabel(snap.mode)}`;
    sub = [`Since ${fmtTime(snap.since)}`, notResponding].filter(Boolean).join('<br>');
  }
  const armed = snap.state === 'armed' || snap.state === 'leaving';
  const buttons = MODES.map(
    (m) => `<button class="arm-btn ${armed && snap.mode === m.id ? 'current' : ''}" ${app.offline ? 'disabled' : ''} data-arm="${m.id}">
      ${icon(m.icon, 26)}${m.label}</button>`,
  ).join('');
  if (app.homeAssistant?.status === 'not_configured' && snap.state === 'disarmed') {
    return `${homeTitle()}<div class="card status">${icon(SHIELD, 56, '#4B5563', 1.6)}
      <div class="big" style="font-size:22px">Connect Home Assistant</div><div class="sub">It provides your doors and windows</div></div>
      ${isOwner() ? '<a href="#/settings/home-assistant" class="primary link">Set up</a>' : ''}`;
  }
  return `${homeTitle()}
    <div class="card status ${cls} ${app.offline ? 'dim' : ''}">${icon(SHIELD, 56, cls ? '#fff' : '#4B5563', 1.6)}
      <div class="big">${big}</div><div class="sub">${sub}</div></div>
    ${armed ? `<button class="disarm-btn" ${app.offline ? 'disabled' : ''} data-disarm>Disarm</button>` : ''}
    <div class="arm-list">${buttons}</div>`;
}

function countdownScreen() {
  const snap = app.snapshot;
  const left = secondsLeft();
  const pct = snap.countdownSeconds ? Math.round((left / snap.countdownSeconds) * 100) : 0;
  return `<div style="background:var(--count-bg);display:flex;flex-direction:column"><div class="full countdown">
    <div class="head"><h1>Door opened</h1><span class="tag">Armed · ${modeLabel(snap.mode)}</span></div>
    <div><div class="seconds" data-seconds>${left}</div>
      <div style="text-align:center;font-size:15px;color:#9A3412;margin:6px 0 12px">seconds until the alarm</div>
      <div class="bar"><div data-bar style="width:${pct}%"></div></div></div>
    <div class="what">${icon(DOOR, 24, '#C2410C')}${esc(sensorName(snap.trippedBy))}</div>
    ${app.offline ? offlineBanner() : ''}
    ${isShared() ? keypad() : `<button class="big-btn" data-disarm>Disarm</button>`}
  </div></div>`;
}

function alarmScreen() {
  const snap = app.snapshot;
  return `<div style="background:var(--alarm);display:flex;flex-direction:column"><div class="full alarm-screen">
    <div class="center">${icon(SHIELD + ' M12 8v5 M12 16h.01', 64, '#fff', 1.6)}<h1>ALARM</h1>
      <div style="font-size:16px">${esc(sensorName(snap.trippedBy))} opened at ${fmtTime(snap.since)}</div></div>
    <div class="actions"><a href="tel:911">Call 911</a><a href="#/history">What happened</a></div>
    ${app.offline ? offlineBanner() : ''}
    ${isShared() ? keypad() : `<button class="big-btn" data-disarm>Stop alarm and disarm</button>`}
  </div></div>`;
}

function pinScreen() {
  return `<div style="background:var(--count-bg);display:flex;flex-direction:column"><div class="full countdown">
    <div class="head"><h1>Enter your PIN</h1><a href="#/" class="back" data-cancel-pin>Cancel</a></div>
    ${keypad()}
  </div></div>`;
}

function keypad() {
  const dots = Array.from({ length: Math.max(4, app.pin.length) }, (_, i) => `<span class="${i < app.pin.length ? 'on' : ''}"></span>`).join('');
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'ok', '0', 'del']
    .map((k) =>
      k === 'del'
        ? `<button class="plain" data-key="del" aria-label="Delete">${icon('M9 5h11v14H9l-6-7z M12 9l5 6 M17 9l-5 6', 26)}</button>`
        : k === 'ok'
          ? `<button class="plain" data-pin-ok aria-label="Done" style="font-size:17px;font-weight:600">OK</button>`
          : `<button data-key="${k}">${k}</button>`,
    )
    .join('');
  return `<div class="dots">${dots}</div><div class="pin-error">${esc(app.pinError)}</div><div class="keypad">${keys}</div>`;
}

function sensorsPage() {
  const snap = app.snapshot;
  const rows = app.sensors
    .map((s) => {
      const open = snap.openSensors.includes(s.id);
      const skipped = snap.bypassedSensors.includes(s.id) && snap.state !== 'disarmed';
      const [label, cls] = !s.watch ? ['Off', ''] : !s.available ? ['Not responding', 'warn'] : open ? ['Open', 'open'] : ['Closed', ''];
      const pill = `<span class="pill ${cls}">${label}</span>`;
      return `<div class="row"><span class="grow"><span class="title">${esc(s.name)}</span>${skipped ? '<span class="sub">Skipped while armed</span>' : ''}</span>
        ${pill}</div>`;
    })
    .join('');
  return `<h1>Sensors</h1><div class="card">${rows || '<div class="row"><span class="sub">No sensors yet</span></div>'}</div>`;
}

const EVENT_TEXT = {
  triggered: (e) => ['Alarm', sensorName(e.sensor)],
  countdown: (e) => ['Countdown started', `${sensorName(e.sensor)} opened`],
  wrong_pin: () => ['Wrong PIN', ''],
  armed: (e) => [`Armed · ${modeLabel(e.mode)}`, e.by ? `By ${e.by}` : ''],
  leaving: (e) => [`Arming · ${modeLabel(e.mode)}`, e.by ? `By ${e.by}` : ''],
  disarmed: (e) => ['Disarmed', e.by ? `By ${e.by}` : ''],
  sensor_open: (e) => [`${sensorName(e.sensor)} opened`, ''],
  sensor_closed: (e) => [`${sensorName(e.sensor)} closed`, ''],
  ha_offline: () => ['Home Assistant disconnected', 'Doors and windows not watched'],
  ha_online: () => ['Home Assistant connected', ''],
};
const FILTERS = {
  all: () => true,
  alarms: (e) => ['triggered', 'countdown', 'wrong_pin'].includes(e.event),
  arming: (e) => ['armed', 'leaving', 'disarmed'].includes(e.event),
};

function historyPage() {
  if (!app.history) {
    loadHistory();
    return '<h1>History</h1>';
  }
  const chip = (id, label) => `<button class="chip ${app.historyFilter === id ? 'on' : ''}" data-filter="${id}">${label}</button>`;
  let lastDay = '';
  let html = '';
  for (const e of app.history.filter(FILTERS[app.historyFilter])) {
    const day = new Date(e.at).toDateString();
    if (day !== lastDay) {
      if (html) html += '</div>';
      const label = day === new Date().toDateString() ? 'Today' : new Date(e.at).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
      html += `<div class="section-label">${label}</div><div class="card">`;
      lastDay = day;
    }
    const [title, sub] = (EVENT_TEXT[e.event] ?? (() => [e.event, '']))(e);
    html += `<div class="row"><span class="grow"><span class="title">${esc(title)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span><span class="time">${fmtTime(e.at)}</span></div>`;
  }
  if (html) html += '</div>';
  return `<h1>History</h1><div class="chips">${chip('all', 'All')}${chip('alarms', 'Alarms')}${chip('arming', 'Arm and disarm')}</div>
    ${html || '<div class="card"><div class="row"><span class="sub">Nothing yet</span></div></div>'}`;
}

/** Name and value rows for the two times, used in Settings and in the first setup. */
function timeRows(select) {
  return `<div class="row"><span class="title">Exit delay (Away only)</span>${select('leaveSeconds')}</div>
    <div class="row"><span class="title">Entry countdown</span>${select('countdownSeconds')}</div>`;
}

function timeSelect(attr, key, value) {
  return `<select class="inline" data-${attr}="${key}">${[...new Set([...SECOND_CHOICES, value])]
    .sort((a, b) => a - b)
    .map((s) => `<option value="${s}" ${s === value ? 'selected' : ''}>${fmtSeconds(s, key === 'leaveSeconds' ? 'Off' : 'Instant')}</option>`)
    .join('')}</select>`;
}

function volumeRow(sound, title, value) {
  return `<label class="row"><span class="grow"><span class="volume-head"><span class="title">${title}</span><span class="value">${value}%</span></span>
    <input type="range" min="5" max="100" step="5" value="${value}" data-volume="${sound}" aria-label="${title} volume"></span></label>`;
}

const SOUND_TITLES = { countdown: 'Countdown chime', alarm: 'Siren' };

function soundRow(sound, st) {
  const { name } = st.soundChoices[sound].find((s) => s.id === st.sounds[sound]);
  return `<a class="row" href="#/settings/sounds/${sound}"><span class="grow"><span class="title">${SOUND_TITLES[sound]}</span></span><span class="value">${esc(name)}</span>${chevron}</a>`;
}

function soundPage(sound, st) {
  const rows = st.soundChoices[sound].map((s) => `<label class="row"><span class="title">${esc(s.name)}</span>
    <input type="radio" class="pick" name="sound" data-sound="${sound}" value="${esc(s.id)}" ${s.id === st.sounds[sound] ? 'checked' : ''}></label>`);
  return `<a href="#/settings/speakers" class="back">${icon('M15 6l-6 6 6 6', 20, '#1D4ED8', 2)}Siren and speakers</a><h1>${SOUND_TITLES[sound]}</h1>
    <div class="card">${rows.join('')}</div><span class="hint">Tap one to choose it and hear it on this phone.</span>`;
}

function homeNameInput() {
  const name = app.draft.homeName ?? app.homeName;
  return `<input type="text" data-draft="homeName" value="${esc(name)}" placeholder="Home name, such as Maple Street" aria-label="Home name" maxlength="40" autocomplete="off">`;
}

/** Shown once, right after the first phone is paired. */
function welcomeScreen() {
  const d = app.draft;
  const time = (key) => timeSelect('draft', key, Number(d[key] ?? app.defaults?.[key] ?? 0));
  return `<div class="setup"><div class="top">${icon(SHIELD, 64, '#1D4ED8', 1.6)}<h1 style="font-size:26px">Name your home</h1></div>
    <form class="field" data-welcome-form>${homeNameInput()}
      <div class="card">${timeRows(time)}</div>
      ${d.error ? `<div class="error">${esc(d.error)}</div>` : ''}<button class="primary">Next</button></form>
    <span class="hint">This phone is an owner. Only owners can add devices and change settings.</span></div>`;
}

function renameForm(device) {
  return `<form class="field" data-rename-form="${esc(device.id)}"><div class="section-label">Name</div>
    <input type="text" data-draft="deviceName" value="${esc(app.draft.deviceName ?? device.name)}" aria-label="Device name" maxlength="40" autocomplete="off">
    ${app.draft.error ? `<div class="error">${esc(app.draft.error)}</div>` : ''}<button class="primary">Save</button></form>`;
}

function handoverSheet() {
  const { role, unpair } = app.handover;
  const { nextOwner, error } = app.draft;
  return `<div class="sheet-back" data-close-handover><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
    <h2 id="sheet-title">Choose the next owner</h2>
    <form class="field" data-handover-form><div class="card">${possibleOwners()
      .map((d) => `<label class="row"><span class="title">${esc(d.name)}</span>
        <input type="radio" class="pick" name="nextOwner" data-draft="nextOwner" value="${esc(d.id)}" ${d.id === nextOwner ? 'checked' : ''}></label>`)
      .join('')}</div>
      ${error ? `<div class="error">${esc(error)}</div>` : ''}
      <button class="primary">${unpair ? 'Unpair this device' : `Change me to ${roleLabel(role)}`}</button>
      <button type="button" class="plain" data-cancel-handover>Cancel</button></form></div></div>`;
}

function thisDevicePage(back) {
  return `${back}<h1>${back ? 'Home Guard core' : 'Settings'}</h1><div class="card">
    <div class="row"><span class="title">Address</span><span class="value">${esc(location.host)}</span></div>
    <div class="row"><span class="title">This device</span><span class="value">${esc(app.device?.name)} · ${roleLabel(app.device?.role)}</span></div></div>
    ${isShared() || back ? '' : renameForm(app.device)}
    ${back ? '' : '<span class="hint">Only an owner can change settings.</span>'}
    ${isShared() ? '' : '<div class="card"><button class="row" style="width:100%;border:none;background:none;color:#B91C1C;font-size:16px" data-forget>Unpair this device</button></div>'}`;
}

function settingsPage(r) {
  if (!isOwner()) return thisDevicePage('');
  if (!app.settings) {
    loadSettings();
    return '<h1>Settings</h1>';
  }
  const back = `<a href="#/settings" class="back">${icon('M15 6l-6 6 6 6', 20, '#1D4ED8', 2)}Settings</a>`;
  const st = app.settings;
  if (r === '/settings/timing') {
    return `${back}<h1>Alarm timing</h1><div class="card">${timeRows((key) => timeSelect('timing', key, st.defaults[key]))}</div>`;
  }
  if (r === '/settings/home-info') {
    return `${back}<h1>Home Info</h1><form class="field" data-name-form><div class="section-label">Name</div>${homeNameInput()}
      ${app.draft.error ? `<div class="error">${esc(app.draft.error)}</div>` : ''}<button class="primary">Save</button></form>`;
  }
  if (r === '/settings/sounds/countdown' || r === '/settings/sounds/alarm') return soundPage(r.split('/').pop(), st);
  if (r === '/settings/speakers') {
    const note = (text) => `<div class="row"><span class="sub">${esc(text)}</span></div>`;
    const page = (rows) => `${back}<h1>Siren and speakers</h1><div class="card">${rows}</div>
      <div class="section-label">Sound</div><div class="card">${soundRow('countdown', st)}${soundRow('alarm', st)}</div>
      <div class="section-label">Volume</div><div class="card">${volumeRow('countdown', SOUND_TITLES.countdown, st.volumes.countdown)}${volumeRow('alarm', SOUND_TITLES.alarm, st.volumes.alarm)}</div>
      <span class="hint">For all speakers. Test plays the countdown chime a bit louder. Afterwards, speakers go back to their own volume.</span>`;
    if (!app.speakers) loadSpeakers();
    const { list, error } = app.speakers;
    if (error) return page(note(error));
    if (!list) return page(note('Looking for speakers…'));
    const rows = list
      .map((s) => {
        const test = app.speakerTests[s.id];
        const sub = test === 'busy' ? 'Playing…' : test === 'played' ? 'Played' : test || (s.found ? '' : 'Not found on the network');
        return `<div class="row"><span class="grow"><span class="title">${esc(s.name)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span>
          ${s.on ? `<button class="chip" data-test-speaker="${esc(s.id)}" ${test === 'busy' ? 'disabled' : ''}>Test</button>` : ''}
          <input type="checkbox" class="switch" data-speaker="${esc(s.id)}" aria-label="${esc(s.name)}" ${s.on ? 'checked' : ''}></div>`;
      })
      .join('');
    return page(rows || note('No speakers found'));
  }
  if (r === '/settings/phones') {
    const page = (rows, hint) => `${back}<h1>Phone alerts</h1><div class="card">${rows}</div><span class="hint">${hint}</span>`;
    const note = (text) => `<div class="row"><span class="sub">${esc(text)}</span></div>`;
    const how = 'Install the Home Assistant app on a phone, sign in at home and allow notifications.';
    if (!app.homeAssistant?.url) return page(note('Connect Home Assistant first'), how);
    if (!app.phones) loadPhones();
    const { list, error } = app.phones;
    if (error) return page(note(error), how);
    if (!list) return page(note('Looking for phones…'), how);
    const rows = list
      .map((p) => {
        const test = app.phoneTests[p.id];
        const sub = test === 'busy' ? 'Sending…' : test === 'sent' ? 'Sent. Check the phone.' : test ?? '';
        return `<div class="row"><span class="grow"><span class="title">${esc(p.name)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span>
          ${p.on ? `<button class="chip" data-test-phone="${esc(p.id)}" ${test === 'busy' ? 'disabled' : ''}>Test</button>` : ''}
          <input type="checkbox" class="switch" data-phone="${esc(p.id)}" aria-label="${esc(p.name)}" ${p.on ? 'checked' : ''}></div>`;
      })
      .join('');
    return page(rows || note('No phones yet'), rows ? 'Says which door or window opened, when the countdown starts and when the alarm goes off.' : how);
  }
  if (r === '/settings/pins') {
    const rows = st.pins
      .map((p) => `<a class="row" href="#/settings/pins/edit/${encodeURIComponent(p.name)}"><span class="grow"><span class="title">${esc(p.name)}</span><span class="sub">${pinEnd(p.until)}</span></span>${chevron}</a>`)
      .join('');
    return `${back}<h1>PINs</h1><div class="card">${rows}<a class="row" href="#/settings/pins/add"><span class="title" style="color:var(--accent)">Add PIN</span></a></div>
      ${rows ? '' : '<span class="hint">Shared screens need a PIN to disarm.</span>'}`;
  }
  if (r.startsWith('/settings/pins/')) {
    const d = app.draft;
    const edited = r.startsWith('/settings/pins/edit/') ? decodeURIComponent(r.slice('/settings/pins/edit/'.length)) : undefined;
    const old = st.pins.find((p) => p.name === edited);
    const pins = `<a href="#/settings/pins" class="back">${icon('M15 6l-6 6 6 6', 20, '#1D4ED8', 2)}PINs</a>`;
    if (edited !== undefined && !old) return `${pins}<h1>Unknown PIN</h1>`;
    const option = (id, label, selected) => `<option value="${id}" ${selected ? 'selected' : ''}>${label}</option>`;
    const times = [
      old?.until ? option('', pinEnd(old.until), d.expires === undefined) : '',
      option('never', 'Always', d.expires === 'never' || (d.expires === undefined && !old?.until)),
      ...PIN_TIMES.map(([id, label]) => option(id, label, d.expires === id)),
    ].join('');
    return `${pins}<h1>${old ? esc(old.name) : 'Add PIN'}</h1><form class="field" data-pin-form="${esc(edited)}">
      <input type="text" data-draft="pinName" value="${esc(d.pinName ?? edited)}" placeholder="Name" aria-label="Name" maxlength="40" autocomplete="off">
      <input type="text" data-draft="pin" value="${esc(d.pin)}" placeholder="${old ? 'New PIN (optional)' : 'PIN, 4 to 8 digits'}" aria-label="PIN" inputmode="numeric" maxlength="8" autocomplete="off">
      <div class="card"><div class="row"><span class="title">Valid</span><select class="inline" data-draft="expires" aria-label="Valid">${times}</select></div></div>
      ${d.error ? `<div class="error">${esc(d.error)}</div>` : ''}<button class="primary">Save</button></form>
      ${old ? `<div class="card"><button class="row" style="width:100%;border:none;background:none;color:#B91C1C;font-size:16px" data-remove-pin="${esc(edited)}">Remove this PIN</button></div>` : ''}`;
  }
  if (r === '/settings/devices') {
    const rows = st.devices
      .map((d) => `<a class="row" href="#/settings/devices/${d.id}"><span class="grow"><span class="title">${esc(d.name)}</span><span class="sub">${d.id === app.device?.id ? 'This device · ' : ''}${roleLabel(d.role)}</span></span>${chevron}</a>`)
      .join('');
    return `${back}<h1>Devices</h1><div class="card">${rows}<a class="row" href="#/settings/devices/add"><span class="title" style="color:var(--accent)">Add device</span></a></div>`;
  }
  if (r.startsWith('/settings/devices/')) {
    const devices = `<a href="#/settings/devices" class="back">${icon('M15 6l-6 6 6 6', 20, '#1D4ED8', 2)}Devices</a>`;
    const d = app.draft;
    const roles = (attrs, chosen) =>
      `<div class="card">${ROLES.map(([role, title, sub]) => `<label class="row"><span class="grow"><span class="title">${title}</span><span class="sub">${sub}</span></span>
          <input type="radio" class="pick" name="role" ${attrs} value="${role}" ${chosen === role ? 'checked' : ''}></label>`).join('')}</div>`;
    const id = r.split('/')[3];
    if (id !== 'add') {
      const device = st.devices.find((x) => x.id === id);
      if (!device) return `${devices}<h1>Unknown device</h1>`;
      return `${devices}<h1>${esc(device.name)}</h1>${renameForm(device)}
        <div class="section-label">Role</div>${roles(`data-role-for="${esc(id)}"`, device.role)}
        ${id === app.device?.id ? '' : `<div class="card"><button class="row" style="width:100%;border:none;background:none;color:#B91C1C;font-size:16px" data-remove-device="${esc(id)}">Remove this device</button></div>`}`;
    }
    const added = app.newDevice;
    if (added) {
      return `${devices}<h1>${esc(added.name)}</h1><div class="card qr">${added.qr}</div>
        <span class="hint">Scan this with the new device's camera, or open the link on it. It works for 10 minutes. Keep it private.</span>
        <div class="card"><div class="row"><span class="sub" style="overflow-wrap:anywhere;user-select:all">${esc(added.link)}</span></div></div>
        <a href="#/settings/devices" class="primary link">Done</a>`;
    }
    return `${devices}<h1>Add device</h1><form class="field" data-device-form>
      <input type="text" data-draft="name" value="${esc(d.name)}" placeholder="Name, such as Hall iPad" aria-label="Name" maxlength="40" autocomplete="off">
      ${roles('data-draft="role"', d.role ?? 'member')}${d.error ? `<div class="error">${esc(d.error)}</div>` : ''}<button class="primary">Add</button></form>`;
  }
  if (r === '/settings/apple-home') {
    const row = (text) => `<div class="card"><div class="row"><span class="sub">${esc(text)}</span></div></div>`;
    if (!app.homeKit) loadHomeKit();
    const { paired, code, qr, error } = app.homeKit;
    if (error) return `${back}<h1>Apple Home</h1>${row(error)}`;
    if (paired) return `${back}<h1>Apple Home</h1>${row('Added. Arm and disarm in the Home app or with Siri.')}
      <span class="hint">For alerts, turn on notifications for Home Guard and Security Countdown in the Home app.</span>`;
    return `${back}<h1>Apple Home</h1>${code ? `<div class="card qr">${qr}<b>${esc(code)}</b></div><span class="hint">In the Home app: + > Add Accessory, then scan this code</span>` : ''}`;
  }
  if (r === '/settings/sensors') {
    const rows = app.sensors
      .map((s) => `<label class="row"><span class="title">${esc(s.name)}</span><input type="checkbox" class="switch" data-watch="${esc(s.id)}" ${s.watch ? 'checked' : ''}></label>`)
      .join('');
    return `${back}<h1>Doors and windows</h1><div class="card">${rows || '<div class="row"><span class="sub">No doors or windows yet</span></div>'}</div>`;
  }
  if (r === '/settings/home-assistant') {
    const { status, url } = app.homeAssistant ?? {};
    const problem = { disconnected: "Can't reach it", auth_failed: 'Token refused' }[status];
    const current = url
      ? `<div class="card"><div class="row"><span class="title">Address</span><span class="value">${esc(url)}</span></div>
          ${problem ? `<div class="row"><span class="title">Status</span><span class="pill warn">${problem}</span></div>` : ''}</div>`
      : '';
    const f = app.haForm;
    return `${back}<h1>Home Assistant</h1>${current}
      <form class="field" data-ha-form>
        <input data-ha="url" value="${esc(f.url)}" placeholder="http://homeassistant.local:8123" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Address">
        <input data-ha="token" value="${esc(f.token)}" placeholder="Long-lived access token" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Access token">
        <span class="hint">In Home Assistant: your profile > Security > Create token</span>
        ${f.error ? `<div class="error">${esc(f.error)}</div>` : ''}
        <button class="primary" ${f.busy ? 'disabled' : ''}>${f.busy ? 'Connecting…' : url ? 'Change' : 'Connect'}</button>
      </form>`;
  }
  if (r === '/settings/core') return thisDevicePage(back);
  const item = (href, title, d) =>
    `<a class="row" href="#${href}"><span class="ico">${icon(d, 22)}</span><span class="grow"><span class="title">${title}</span></span>${chevron}</a>`;
  return `<h1>Settings</h1>
    <div class="card">${item('/settings/home-info', 'Home Info', 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z')}
      ${item('/settings/timing', 'Alarm timing', 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z M12 8v4l3 2')}
      ${item('/settings/speakers', 'Siren and speakers', 'M4 9v6h4l5 4V5L8 9z M17 9a4 4 0 0 1 0 6')}
      ${item('/settings/phones', 'Phone alerts', 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z M10 21h4')}</div>
    <div class="card">${item('/settings/devices', 'Devices', 'M9 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M3 20a6 6 0 0 1 12 0 M16 4a3 3 0 0 1 0 6 M21 20a6 6 0 0 0-4-5.6')}
      ${item('/settings/pins', 'PINs', 'M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0v4')}
      ${item('/settings/sensors', 'Doors and windows', 'M5 3h10v18H5z M19 8v8')}</div>
    <div class="card">${item('/settings/home-assistant', 'Home Assistant', 'M9 3v5 M15 3v5 M6 8h12v3a6 6 0 0 1-12 0z M12 17v4')}
      ${item('/settings/apple-home', 'Apple Home', 'M7 3h10v18H7z M11 18h2')}
      ${item('/settings/core', 'Home Guard core', 'M4 4h16v7H4z M4 13h16v7H4z M8 7.5h.01 M8 16.5h.01')}</div>`;
}

function setupScreen() {
  return `<div class="setup">
    <div class="top">${icon(SHIELD, 64, '#1D4ED8', 1.6)}<h1 style="font-size:26px">Set up Home Guard</h1></div>
    <ol class="card steps">
      ${
        app.firstDevice
          ? `<li><span class="n">1</span><span>Open the log of the Home Guard container and find <b>Code to pair your first phone</b>.</span></li>
      <li><span class="n">2</span><span>Enter the code below.</span></li>`
          : `<li><span class="n">1</span><span>On an owner's phone, open <b>Settings > Devices > Add device</b>.</span></li>
      <li><span class="n">2</span><span>Scan its QR code with this device's camera, or paste the link below.</span></li>`
      }
      <li><span class="n">3</span><span>Add this page to your Home Screen.</span></li>
    </ol>
    <form class="field" data-pair-form>
      <input name="link" placeholder="${app.firstDevice ? 'Code from the log' : 'Pairing link'}" autocomplete="off" autocapitalize="off" spellcheck="false">
      ${app.setupError ? `<div class="error">${esc(app.setupError)}</div>` : ''}
      <button class="primary">Pair</button>
    </form>
  </div>`;
}

// ---------- events ----------
$app.addEventListener('click', (e) => {
  if ('closeHandover' in e.target.dataset) return closeHandover(); // a tap beside the sheet
  if (e.target.dataset.sound) return chooseSound(e.target.dataset.sound, e.target.value);
  const t = e.target.closest('button, a');
  if (!t) return;
  if (t.dataset.arm) arm(t.dataset.arm);
  else if ('disarm' in t.dataset) disarm();
  else if ('cancelHandover' in t.dataset) closeHandover();
  else if (t.dataset.testSpeaker) testSpeaker(t.dataset.testSpeaker);
  else if (t.dataset.testPhone) testPhone(t.dataset.testPhone);
  else if (t.dataset.removeDevice) remove('/api/devices', { id: t.dataset.removeDevice }, 'Remove this device? It can no longer arm or disarm.', '#/settings/devices');
  else if (t.dataset.removePin) remove('/api/pins', { name: t.dataset.removePin }, 'Remove this PIN?', '#/settings/pins');
  else if (t.dataset.key) pressKey(t.dataset.key);
  else if ('pinOk' in t.dataset) submitPin();
  else if ('cancelPin' in t.dataset) {
    app.pinFor = null;
    app.pin = '';
    render();
  } else if (t.dataset.filter) {
    app.historyFilter = t.dataset.filter;
    render();
  } else if ('forget' in t.dataset) unpair();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && app.handover) closeHandover();
});

$app.addEventListener('change', (e) => {
  const key = e.target.dataset?.timing;
  if (key) saveTiming(key, e.target.value);
  const sensor = e.target.dataset?.watch;
  if (sensor) setWatch(sensor, e.target.checked);
  const roleFor = e.target.dataset?.roleFor;
  if (roleFor) changeRole(roleFor, e.target.value);
  const speaker = e.target.dataset?.speaker;
  if (speaker) setSpeaker(speaker, e.target.checked);
  const phone = e.target.dataset?.phone;
  if (phone) setPhone(phone, e.target.checked);
  const sound = e.target.dataset?.volume;
  if (sound) saveVolume(sound, e.target.value);
});

$app.addEventListener('input', (e) => {
  const field = e.target.dataset?.ha;
  if (field) app.haForm[field] = e.target.value;
  if (e.target.dataset?.volume) e.target.closest('.row').querySelector('.value').textContent = `${e.target.value}%`;
  const draft = e.target.dataset?.draft;
  if (draft) app.draft[draft] = e.target.value || (draft === 'expires' ? undefined : '');
});

$app.addEventListener('submit', (e) => {
  e.preventDefault();
  if ('haForm' in e.target.dataset) return connectHomeAssistant();
  if ('handoverForm' in e.target.dataset) return handOver();
  if ('welcomeForm' in e.target.dataset) return saveHome('#/settings/home-assistant');
  if ('nameForm' in e.target.dataset) return saveHome('#/settings');
  if ('deviceForm' in e.target.dataset) return addDevice();
  if ('pinForm' in e.target.dataset) {
    const { pinForm } = e.target.dataset;
    return savePin(route().startsWith('/settings/pins/edit/') ? pinForm : undefined);
  }
  if (e.target.dataset.renameForm) return renameDevice(e.target.dataset.renameForm);
  const value = new FormData(e.target).get('link')?.toString().trim() ?? '';
  if (/^\d{4}[- ]?\d{4}$/.test(value)) return pair(value);
  const join = value.match(/join=([\w-]+)/);
  if (join) return pair(join[1]);
  const token = (value.match(/pair=([\w-]+)/) ?? [null, value])[1];
  if (!/^[\w-]{16,}$/.test(token)) {
    app.setupError = app.firstDevice ? 'The code has 8 digits.' : 'That does not look like a pairing link.';
    return render();
  }
  usePairing(token);
});

// Re-render on route changes; refresh lists when their page opens.
window.addEventListener('hashchange', () => {
  const r = route();
  if (r === '/history') app.history = null;
  if (r.startsWith('/settings')) app.settings = null;
  if (r === '/settings/speakers') app.speakers = null;
  if (r === '/settings/phones') app.phones = null;
  preview.pause();
  app.homeKit = null;
  app.newDevice = null;
  app.handover = null;
  app.draft = {};
  render();
});

// Keep the seconds and the progress bar moving without redrawing the page.
setInterval(() => {
  if (!app.snapshot?.timerEndsAt) return;
  const left = secondsLeft();
  document.querySelectorAll('[data-seconds]').forEach((el) => (el.textContent = left));
  const bar = document.querySelector('[data-bar]');
  if (bar && app.snapshot.countdownSeconds) bar.style.width = `${Math.round((left / app.snapshot.countdownSeconds) * 100)}%`;
}, 250);

// A paired device keeps its pairing. Otherwise an owner who opens the link for another device loses the owner role.
if (app.joinCode && !app.token) useJoinCode();
else connect().then(() => {
  if (!app.joinCode || !app.token || app.offline) return;
  app.joinCode = '';
  alertLater('This device is already paired. Open the link on the new device.');
  render();
});
