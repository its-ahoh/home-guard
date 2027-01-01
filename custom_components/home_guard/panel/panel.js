// Home Guard's own page in Home Assistant. Plain JavaScript with no build step.
// Home Assistant gives it a `hass` object, which is signed in already; websocket.py answers.

const MODES = [
  { id: 'home', label: 'Home', icon: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z' },
  { id: 'away', label: 'Away', icon: 'M14 4h5v16h-5 M10 8l-4 4 4 4 M6 12h10' },
];
const SECOND_CHOICES = [0, 15, 30, 45, 60, 90, 120, 180];
const GEAR =
  'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z';
const SHIELD = 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z';
const DOOR = 'M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17 M3 21h18 M15 12h.01';

const MENU = 'M4 7h16 M4 12h16 M4 17h16';

// ---------- state ----------
const app = {
  hass: null,
  narrow: false, // Home Assistant's sidebar is hidden, so this page needs a button for it
  static: '/home_guard_static',
  snapshot: null,
  sensors: [],
  sensorMode: 'away', // the one shown in the sensor settings
  defaults: null,
  homeName: '',
  me: null, // { id, name, role, admin }
  clockOffset: 0, // serverTime - Date.now()
  offline: false,
  lastUpdate: null,
  history: null,
  historyFilter: 'all',
  settings: null,
  speakers: null, // { list, error }; null = not searched yet
  phones: null, // { list, error }; null = not asked yet
  phoneTests: {}, // id -> 'busy' | 'done' | what went wrong
  speakerTests: {}, // id -> 'busy' | 'done' | what went wrong
  pin: '',
  pinError: '',
  pinFor: null, // 'disarm' while a shared screen is asking for a PIN outside countdown/alarm
  draft: {}, // what is typed in the forms
  handover: null, // { role } the only owner is about to take, while choosing the next owner
  appleHome: null, // { bridge, error, busy }
};

// ---------- helpers ----------
const $app = document.createElement('div');
$app.id = 'app';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = (d, size = 24, color = 'currentColor', width = 1.8) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d
    .split(' M')
    .map((p, i) => `<path d="${i ? 'M' + p : p}"/>`)
    .join('')}</svg>`;
const chevron = `<span class="chev">${icon('M9 6l6 6-6 6', 18, '#9CA3AF', 2)}</span>`;
const PERSON = 'M12 4a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z M5 20a7 7 0 0 1 14 0';
const DOORS = 'door';
const kindOf = (id) => app.sensors.find((s) => s.id === id)?.kind ?? DOORS;
const did = (kind) => ((kind ?? DOORS) === DOORS ? 'opened' : 'noticed movement');
const KINDS = [
  { id: DOORS, label: 'Door', icon: DOOR, on: 'M13 4h3a2 2 0 0 1 2 2v14 M2 20h3 M13 20h9 M10 12v.01 M13 4.56v16.16a1 1 0 0 1-1.24.97L5 20V5.56a2 2 0 0 1 1.52-1.94l4-1A2 2 0 0 1 13 4.56z' },
  { id: 'motion', label: 'Motion', icon: 'M13 3a1 1 0 1 0 0 2 1 1 0 0 0 0-2z M7 21l3-4 M16 21l-2-4-3-3 1-6 M6 12l2-3 4-1 3 3 3 1' },
  { id: 'occupancy', label: 'Person', icon: PERSON },
];
const sensorName = (id) => app.sensors.find((s) => s.id === id)?.name ?? id;
const modeLabel = (m) => MODES.find((x) => x.id === m)?.label ?? '';
const now = () => Date.now() + app.clockOffset;
const secondsLeft = () => (app.snapshot?.timerEndsAt ? Math.max(0, Math.ceil((app.snapshot.timerEndsAt - now()) / 1000)) : 0);
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtSeconds = (s, zero = 'Instant') => (s === 0 ? zero : s < 60 || s % 60 ? `${s} s` : `${s / 60} min`);
let path = '/';
const route = () => path;
const isShared = () => app.me?.role === 'shared';
const isOwner = () => app.me?.role === 'owner';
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
const title = (text) => `<div class="title-bar">${app.narrow ? `<button class="menu" data-menu aria-label="Menu">${icon(MENU, 24)}</button>` : ''}<h1>${esc(text)}</h1></div>`;
const homeTitle = () => title(app.homeName || 'Home Guard');

/** Asks websocket.py. Fails with a message for the person. */
async function api(command, data = {}) {
  try {
    return await app.hass.callWS({ type: `home_guard/${command}`, ...data });
  } catch (err) {
    throw Object.assign(new Error(err?.message ?? "Can't reach Home Assistant"), { code: err?.code });
  }
}

/** Runs something from a button, and shows what went wrong. */
async function attempt(work) {
  try {
    await work();
  } catch (err) {
    alertLater(err.message);
  }
  render();
}

function go(to) {
  path = to;
  if (to === '/history') app.history = null;
  if (to.startsWith('/settings')) app.settings = null;
  if (to === '/settings/speakers') app.speakers = null;
  if (to === '/settings/phones') app.phones = null;
  preview.pause();
  app.appleHome = null;
  app.handover = null;
  app.draft = {};
  render();
}

// ---------- live connection ----------
let stop = null; // ends the subscription
let connection = null;
let wanted = false; // this page is on screen
let retry = null;

const myVersion = new URL(import.meta.url).searchParams.get('v');

function applyState(state) {
  app.oldPage = Boolean(state.pageVersion && myVersion && state.pageVersion !== myVersion);
  const before = app.snapshot?.state;
  app.clockOffset = state.serverTime - Date.now();
  app.lastUpdate = Date.now();
  app.offline = false;
  Object.assign(app, { snapshot: state.snapshot, sensors: state.sensors, defaults: state.defaults, homeName: state.homeName, me: state.me });
  const after = state.snapshot.state;
  if (before !== after) onStateChanged(after);
}

/** Subscribes, and keeps trying while Home Assistant or Home Guard is still starting. */
async function connect() {
  clearTimeout(retry);
  if (!wanted || stop || !app.hass) return;
  const mine = (stop = () => {});
  if (connection !== app.hass.connection) {
    connection = app.hass.connection;
    connection.addEventListener('disconnected', lost);
    connection.addEventListener('ready', connect);
  }
  try {
    const end = await connection.subscribeMessage(
      (msg) => {
        if (stop !== mine && stop !== mine.end) return; // from before
        if (msg.stopped) return lost(), connect();
        if (msg.state) applyState(msg.state);
        if (msg.history) app.history?.unshift(msg.history);
        render();
      },
      { type: 'home_guard/subscribe' },
      { resubscribe: false },
    );
    mine.end = end;
    if (stop === mine) stop = end;
    else end().catch(() => {});
  } catch {
    // Home Guard is starting, or was switched off
    if (stop === mine) stop = null;
    app.offline = true;
    render();
    retry = setTimeout(connect, 3000);
  }
}

function lost() {
  stop = null;
  app.offline = true;
  render();
}

function disconnect() {
  wanted = false;
  clearTimeout(retry);
  const end = stop;
  stop = null;
  Promise.resolve(end?.()).catch(() => {});
}

function onStateChanged(after) {
  app.pin = '';
  app.pinError = '';
  if (after === 'disarmed') app.pinFor = null;
  if (after === 'countdown' || after === 'triggered') path = '/';
}

// ---------- actions ----------
const arm = (mode) => attempt(() => api('arm', { mode }));

function disarm() {
  if (!isShared()) return attempt(() => api('disarm'));
  app.pinFor = 'disarm';
  app.pin = '';
  app.pinError = '';
  render();
}

function pressKey(k) {
  if (k === 'del') app.pin = app.pin.slice(0, -1);
  else if (app.pin.length < 8) app.pin += k;
  app.pinError = '';
  render();
}

async function submitPin() {
  if (app.pin.length < 4) return;
  const { pin } = app;
  app.pin = '';
  try {
    await api('disarm', { pin });
    app.pinFor = null;
  } catch (err) {
    app.pinError = err.message;
  }
  render();
}

const saveSettings = (changes) => attempt(async () => (app.settings = await api('settings/update', changes)));

const preview = new Audio();

/** Plays a sound once on this phone, and uses it from now on. */
function chooseSound(sound, id) {
  preview.src = `${app.static}/sounds/${sound}-${id}.wav?v=${myVersion}`; // browsers keep sounds
  preview.play().catch(() => {}); // stopped by the next tap
  if (app.settings.sounds[sound] !== id) saveSettings({ [`${sound}_sound`]: id });
}

const setWatch = (item, mode, on) => attempt(() => api('sensor', { item, mode, on }));

/** `what` is 'speakers' or 'phones'. */
async function loadList(what) {
  app[what] = { list: null, error: '' };
  app[what === 'speakers' ? 'speakerTests' : 'phoneTests'] = {};
  const mine = app[what];
  try {
    mine.list = await api(what);
  } catch (err) {
    mine.error = err.message;
  }
  render();
}

const setSpeaker = (item, on) =>
  attempt(async () => {
    await api('speaker', { item, on });
    app.speakers.list.find((s) => s.id === item).on = on;
    delete app.speakerTests[item];
    if (!on) return;
    render();
    const list = await api('speakers'); // tells whether this one knows its volume
    if (app.speakers?.list) app.speakers.list = list;
  });

const setWay = (item, way) =>
  attempt(async () => {
    try {
      await api('speaker/way', { item, way });
      delete app.speakerTests[item];
    } finally {
      const list = await api('speakers'); // the other way may not tell its volume
      if (app.speakers?.list) app.speakers.list = list;
    }
  });

const setNormalVolume = (item, volume) =>
  attempt(async () => {
    await api('speaker/volume', { item, volume });
    app.speakers.list.find((s) => s.id === item).normalVolume = volume;
  });

const setPhone = (item, on) =>
  attempt(async () => {
    await api('phone', { item, on });
    app.phones.list.find((p) => p.id === item).on = on;
    delete app.phoneTests[item];
  });

async function test(tests, command, item) {
  tests[item] = 'busy';
  render();
  try {
    await api(command, { item });
    tests[item] = 'done';
    setTimeout(() => {
      if (tests[item] !== 'done') return;
      delete tests[item];
      render();
    }, 3000);
  } catch (err) {
    tests[item] = err.message;
  }
  render();
}

/** The button itself tells how the test goes. Only what went wrong needs a line of text. */
function testButton(what, id, state, busy, done) {
  const text = state === 'busy' ? busy : state === 'done' ? done : 'Test';
  return `<button class="chip test${state === 'done' ? ' on' : ''}" data-test-${what}="${esc(id)}" ${state === 'busy' ? 'disabled' : ''}>${text}</button>`;
}

const testProblem = (state) => (state && state !== 'busy' && state !== 'done' ? state : '');

async function savePin(current) {
  const { pinName, pin, expires } = app.draft;
  const data = { name: pinName ?? current ?? '' };
  if (current !== undefined) data.current = current;
  // An empty PIN field on an existing PIN means: keep it.
  if (pin || current === undefined) data.pin = pin ?? '';
  if (expires !== undefined) data.until = expires === 'never' ? null : endOf(expires);
  try {
    await api('pin/save', data);
    return go('/settings/pins');
  } catch (err) {
    app.draft.error = err.message;
  }
  render();
}

async function removePin(item) {
  if (!confirm('Remove this PIN?')) return;
  await attempt(async () => {
    await api('pin/remove', { item });
    go('/settings/pins');
  });
}

async function changeRole(item, role) {
  if (item === app.me.id && role !== 'owner') {
    if (possibleOwners().length) return askNextOwner(role);
    if (!confirm('Give up the owner role? You can no longer change settings.')) return render();
  }
  await attempt(async () => (app.settings = await api('role', { item, role })));
}

/** The members to choose from before the only owner steps down. Empty if there is another owner. */
function possibleOwners() {
  const others = (app.settings?.people ?? []).filter((p) => p.id !== app.me?.id);
  return isOwner() && !others.some((p) => p.role === 'owner') ? others.filter((p) => p.role === 'member') : [];
}

function askNextOwner(role) {
  app.handover = { role };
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
  try {
    await api('role', { item: app.me.id, role: app.handover.role, next_owner: app.draft.nextOwner });
    go('/settings');
  } catch (err) {
    app.draft.error = err.message;
    render();
  }
}

async function saveHome(next) {
  const { homeName = app.homeName, leaveSeconds, countdownSeconds } = app.draft;
  const changes = { home_name: homeName };
  // A time that wasn't touched stays as it is.
  if (leaveSeconds !== undefined) changes.leave_seconds = Number(leaveSeconds);
  if (countdownSeconds !== undefined) changes.countdown_seconds = Number(countdownSeconds);
  try {
    await api('settings/update', changes);
    app.homeName = homeName.trim();
    return go(next);
  } catch (err) {
    app.draft.error = err.message;
  }
  render();
}

async function loadAppleHome(command = 'apple_home') {
  const mine = (app.appleHome ??= {});
  try {
    Object.assign(mine, { error: '' }, await api(command));
  } catch (err) {
    mine.error = err.message;
  }
  mine.busy = false;
  if (app.appleHome === mine) render();
}

function alertLater(message) {
  app.toast = message;
  setTimeout(() => {
    app.toast = null;
    render();
  }, 4000);
}

async function loadHistory() {
  app.history = [];
  try {
    app.history = await api('history');
  } catch {}
  render();
}

async function loadSettings() {
  try {
    app.settings = await api('settings');
    render();
  } catch (err) {
    alertLater(err.message);
  }
}

// ---------- screens ----------
// Drawing the page replaces its buttons. One replaced between pressing and letting go would never get its click,
// so while something is pressed the drawing waits, but never for long.
let pressed = null; // the timer that ends the wait
let late = false; // there is something new to draw

function release() {
  clearTimeout(pressed);
  pressed = null;
  if (late) render();
}

function waitFor(ms) {
  clearTimeout(pressed);
  pressed = setTimeout(release, ms);
}

$app.addEventListener('pointerdown', () => waitFor(1500), true);
for (const end of ['pointerup', 'pointercancel']) window.addEventListener(end, () => pressed && waitFor(100), true); // on a phone the click comes a little later
$app.addEventListener(
  'click',
  () => {
    if (!pressed) return;
    clearTimeout(pressed);
    pressed = null;
    setTimeout(() => late && render()); // after the button has done its work
  },
  true,
);

/** Draws the page, keeping the place on it and the cursor in the field being typed in. */
function render() {
  late = Boolean(pressed);
  if (late) return;
  const active = $app.getRootNode().activeElement;
  const draft = active?.type === 'text' ? active.dataset.draft : '';
  const cursor = draft ? active.selectionStart : 0;
  const top = $app.querySelector('.page')?.scrollTop ?? 0;
  draw();
  const page = $app.querySelector('.page');
  if (page && drawn === path) page.scrollTop = top;
  drawn = path;
  const input = draft && $app.querySelector(`[data-draft="${draft}"]`);
  if (!input) return;
  input.focus();
  input.setSelectionRange(cursor, cursor);
}
let drawn = '';

function draw() {
  if (!app.snapshot) return ($app.innerHTML = app.offline ? shell(offlineBanner()) : '');
  const s = app.snapshot.state;
  if ((s === 'countdown' || s === 'triggered') && path === '/') {
    return ($app.innerHTML = s === 'countdown' ? countdownScreen() : alarmScreen());
  }
  if (app.pinFor === 'disarm' && path === '/') return ($app.innerHTML = pinScreen());
  if (!app.homeName && isOwner() && s === 'disarmed') return ($app.innerHTML = welcomeScreen());
  let body;
  if (path === '/sensors') body = sensorsPage();
  else if (path === '/history') body = historyPage();
  else if (path.startsWith('/settings')) body = settingsPage(path);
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
    <main class="page" ${sheet ? 'inert' : ''}>${app.offline ? offlineBanner() : ''}${app.oldPage ? UPDATE_BANNER : ''}${strip}${body}${app.toast ? `<div class="banner"><span>${esc(app.toast)}</span></div>` : ''}</main>${sheet}
  </div>`;
}

/** The person chooses when: they may be in the middle of something. */
const UPDATE_BANNER = '<div class="locked"><span>Home Guard was updated</span><button data-reload>Reload</button></div>';

function offlineBanner() {
  return `<div class="banner">${icon('M12 3l10 18H2z M12 10v5 M12 18h.01', 22, '#B45309', 2)}
    <div><b>Can't reach Home Guard</b><span>${app.lastUpdate ? `Last update ${fmtTime(app.lastUpdate)}` : 'Retrying…'}</span></div></div>`;
}

function homePage() {
  const snap = app.snapshot;
  const open = snap.openSensors.filter((id) => kindOf(id) === DOORS).map(sensorName);
  const watched = app.sensors.filter((s) => (snap.mode ? s[snap.mode] : s.home || s.away));
  const silent = watched.filter((s) => !s.available).map((s) => s.name);
  const notResponding = silent.length ? `Not responding: ${esc(silent.join(', '))}` : '';
  let cls = '';
  let big = 'Disarmed';
  let sub = 'All doors and windows closed';
  if (!watched.length) sub = 'No sensors in use yet';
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
    <div class="head"><h1>${kindOf(snap.trippedBy) === DOORS ? 'Door opened' : 'Movement'}</h1><span class="tag">Armed · ${modeLabel(snap.mode)}</span></div>
    <div><div class="seconds" data-seconds>${left}</div>
      <div style="text-align:center;font-size:15px;color:#9A3412;margin:6px 0 12px">seconds until the alarm</div>
      <div class="bar"><div data-bar style="width:${pct}%"></div></div></div>
    <div class="what">${icon(kindOf(snap.trippedBy) === DOORS ? DOOR : PERSON, 24, '#C2410C')}${esc(sensorName(snap.trippedBy))}</div>
    ${app.offline ? offlineBanner() : ''}
    ${isShared() ? keypad() : `<button class="big-btn" data-disarm>Disarm</button>`}
  </div></div>`;
}

function alarmScreen() {
  const snap = app.snapshot;
  return `<div style="background:var(--alarm);display:flex;flex-direction:column"><div class="full alarm-screen">
    <div class="center">${icon(SHIELD + ' M12 8v5 M12 16h.01', 64, '#fff', 1.6)}<h1>ALARM</h1>
      <div style="font-size:16px">${esc(sensorName(snap.trippedBy))} ${did(kindOf(snap.trippedBy))} at ${fmtTime(snap.since)}</div></div>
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

/** One row for each place, with an icon for its door, movement and somebody there. `mark` draws an icon, `sub` the small text; a place with something `active` stands out. */
function sensorRows(mark, sub = () => '', active = () => false) {
  const places = new Map();
  for (const s of app.sensors) {
    const [id, name] = s.place;
    if (!places.has(id)) places.set(id, { name, sensors: [] });
    places.get(id).sensors.push(s);
  }
  // A device with two doors gets a row for each sensor, or nobody could tell them apart
  const rows = [...places.values()].flatMap((p) =>
    new Set(p.sensors.map((s) => s.kind)).size === p.sensors.length ? [p] : p.sensors.map((s) => ({ name: s.name, sensors: [s] })),
  );
  if (!rows.length) return '<div class="card"><div class="row"><span class="sub">No sensors yet</span></div></div>';
  const html = rows
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, sensors }) => {
      const marks = KINDS.map((k) => {
        const s = sensors.find((x) => x.kind === k.id);
        return s ? mark(s, k) : '<span></span>';
      });
      const text = sub(sensors);
      return `<div class="row ${sensors.some(active) ? 'active' : ''}"><span class="grow"><span class="title">${esc(name)}</span>${text ? `<span class="sub">${text}</span>` : ''}</span>
        <span class="marks">${marks.join('')}</span></div>`;
    });
  const names = KINDS.map((k) => `<span>${app.sensors.some((s) => s.kind === k.id) ? k.label : ''}</span>`);
  return `<div class="card"><div class="row names"><span>Place</span><span class="marks">${names.join('')}</span></div>${html.join('')}</div>`;
}

function sensorsPage() {
  const snap = app.snapshot;
  const isOpen = (s) => snap.openSensors.includes(s.id);
  const used = (s) => s.home || s.away;
  const mark = (s, k) => {
    const [cls, label] = !used(s) ? ['unused', 'not used'] : !s.available ? ['warn', 'not responding'] : isOpen(s) ? ['open', 'on'] : ['', 'off'];
    return `<span class="mark ${cls}" role="img" aria-label="${k.label}: ${k.id === DOORS && used(s) && s.available ? (isOpen(s) ? 'open' : 'closed') : label}">${icon(cls === 'open' ? (k.on ?? k.icon) : k.icon, 24)}</span>`;
  };
  // Only what needs attention is written out
  const sub = (sensors) => {
    const door = sensors.find((s) => s.kind === DOORS && used(s));
    if (sensors.some((s) => used(s) && !s.available)) return 'Not responding';
    if (!door || !isOpen(door)) return '';
    return snap.state !== 'disarmed' && snap.bypassedSensors.includes(door.id) ? 'Open, skipped while armed' : 'Open';
  };
  const edit = isOwner() ? `<a class="edit" href="#/settings/sensors" aria-label="Choose sensors">${icon(GEAR, 24)}</a>` : '';
  return `<div class="title-bar">${title('Sensors')}${edit}</div>${sensorRows(mark, sub, (s) => used(s) && s.available && isOpen(s))}`;
}

const by = (e) => `By ${e.by ?? 'the Home app or an automation'}`;
const EVENT_TEXT = {
  triggered: (e) => ['Alarm', e.sensor],
  countdown: (e) => ['Countdown started', `${e.sensor} ${did(e.kind)}`],
  wrong_pin: () => ['Wrong PIN', ''],
  armed: (e) => [`Armed · ${modeLabel(e.mode)}`, by(e)],
  leaving: (e) => [`Arming · ${modeLabel(e.mode)}`, by(e)],
  disarmed: (e) => ['Disarmed', by(e)],
  sensor_open: (e) => [`${e.sensor} opened`, ''],
  sensor_closed: (e) => [`${e.sensor} closed`, ''],
  restarted: () => ['Home Assistant started again', 'Sensors were not watched until now'],
};
const FILTERS = {
  all: () => true,
  alarms: (e) => ['triggered', 'countdown', 'wrong_pin'].includes(e.event),
  arming: (e) => ['armed', 'leaving', 'disarmed'].includes(e.event),
};

function historyPage() {
  if (!app.history) {
    loadHistory();
    return title('History');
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
  return `${title('History')}<div class="chips">${chip('all', 'All')}${chip('alarms', 'Alarms')}${chip('arming', 'Arm and disarm')}</div>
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

/** For a speaker that can play in two ways. Only the chosen one is used. */
function wayRow(s) {
  return `<label class="row under"><span class="grow"><span class="title">Plays with</span><span class="sub">If Test makes no sound, choose the other one</span></span>
    <select class="inline" data-way="${esc(s.id)}">${s.ways.map((w) => `<option value="${esc(w.id)}" ${w.id === s.way ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>`;
}

/** For a speaker that doesn't tell its volume, so it can't be put back by itself. */
function normalVolumeRow(s) {
  const choices = Array.from({ length: 20 }, (_, i) => (i + 1) * 5);
  const option = (value, text) => `<option value="${value}" ${value === (s.normalVolume ?? '') ? 'selected' : ''}>${text}</option>`;
  return `<label class="row under"><span class="grow"><span class="title">Volume afterwards</span><span class="sub">${s.normalVolume ? 'This speaker doesn’t tell its volume' : 'This speaker doesn’t tell its volume, so it stays as loud as the last sound'}</span></span>
    <select class="inline" data-normal-volume="${esc(s.id)}">${option('', 'Leave as is')}${choices.map((v) => option(v, `${v}%`)).join('')}</select></label>`;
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
    <div class="card">${rows.join('')}</div><span class="hint">Tap one to choose it and hear it here.${sound === 'countdown' ? ' It gets faster until the time is up.' : ''}</span>`;
}

function homeNameInput() {
  const name = app.draft.homeName ?? app.homeName;
  return `<input type="text" data-draft="homeName" value="${esc(name)}" placeholder="Home name, such as Maple Street" aria-label="Home name" maxlength="40" autocomplete="off">`;
}

/** Shown once, by the first owner who opens this page. */
function welcomeScreen() {
  const d = app.draft;
  const time = (key) => timeSelect('draft', key, Number(d[key] ?? app.defaults?.[key] ?? 0));
  return `<div class="setup"><div class="top">${icon(SHIELD, 64, '#1D4ED8', 1.6)}<h1 style="font-size:26px">Name your home</h1></div>
    <form class="field" data-welcome-form>${homeNameInput()}
      <div class="card">${timeRows(time)}</div>
      ${d.error ? `<div class="error">${esc(d.error)}</div>` : ''}<button class="primary">Next</button></form>
    <span class="hint">You are an owner. Only owners can change settings.</span></div>`;
}

function handoverSheet() {
  const { role } = app.handover;
  const { nextOwner, error } = app.draft;
  return `<div class="sheet-back" data-close-handover><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
    <h2 id="sheet-title">Choose the next owner</h2>
    <form class="field" data-handover-form><div class="card">${possibleOwners()
      .map((d) => `<label class="row"><span class="title">${esc(d.name)}</span>
        <input type="radio" class="pick" name="nextOwner" data-draft="nextOwner" value="${esc(d.id)}" ${d.id === nextOwner ? 'checked' : ''}></label>`)
      .join('')}</div>
      ${error ? `<div class="error">${esc(error)}</div>` : ''}
      <button class="primary">Change me to ${roleLabel(role)}</button>
      <button type="button" class="plain" data-cancel-handover>Cancel</button></form></div></div>`;
}

const ADMIN_HINT = 'An administrator of Home Assistant can change everything there, whatever the role. Use a normal account for members and shared screens.';

function mePage() {
  return `${title('Settings')}<div class="card"><div class="row"><span class="title">${esc(app.me.name)}</span><span class="value">${roleLabel(app.me.role)}</span></div></div>
    <span class="hint">Only an owner can change settings.</span>`;
}

function settingsPage(r) {
  if (!isOwner()) return mePage();
  if (!app.settings) {
    loadSettings();
    return title('Settings');
  }
  const back = `<a href="#/settings" class="back">${icon('M15 6l-6 6 6 6', 20, '#1D4ED8', 2)}Settings</a>`;
  const st = app.settings;
  if (r === '/settings/timing') {
    return `${back}<h1>Alarm timing</h1><div class="card">${timeRows((key) => timeSelect('timing', key, app.defaults[key]))}</div>`;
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
      <span class="hint">For all speakers. Test plays two chimes, a bit louder. Afterwards, each speaker gets back the volume it had.</span>`;
    if (!app.speakers) loadList('speakers');
    const { list, error } = app.speakers;
    if (error) return page(note(error));
    if (!list) return page(note('Looking for speakers…'));
    const rows = list
      .map((s) => {
        const test = app.speakerTests[s.id];
        const via = s.ways.length ? s.ways.map((w) => w.name).join(' or ') : s.via;
        const sub = testProblem(test) || (s.found ? via : 'Not found');
        const twin = s.twin ? '<span class="sub">Another one has this name. If it is the same speaker, switch on only one.</span>' : '';
        return `<div class="row"><span class="grow"><span class="title">${esc(s.name)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}${twin}</span>
          ${s.on ? testButton('speaker', s.id, test, 'Playing…', 'Played') : ''}
          <input type="checkbox" class="switch" data-speaker="${esc(s.id)}" aria-label="${esc(s.name)}" ${s.on ? 'checked' : ''}></div>${s.on && s.ways.length ? wayRow(s) : ''}${s.on && s.tellsVolume === false ? normalVolumeRow(s) : ''}`;
      })
      .join('');
    return page(rows || note('No speakers found'));
  }
  if (r === '/settings/phones') {
    const page = (rows, hint) => `${back}<h1>Phone alerts</h1><div class="card">${rows}</div><span class="hint">${hint}</span>`;
    const note = (text) => `<div class="row"><span class="sub">${esc(text)}</span></div>`;
    const how = 'Install the Home Assistant app on a phone, sign in at home and allow notifications.';
    if (!app.phones) loadList('phones');
    const { list, error } = app.phones;
    if (error) return page(note(error), how);
    if (!list) return page(note('Looking for phones…'), how);
    const rows = list
      .map((p) => {
        const test = app.phoneTests[p.id];
        const sub = testProblem(test);
        return `<div class="row"><span class="grow"><span class="title">${esc(p.name)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span>
          ${p.on ? testButton('phone', p.id, test, 'Sending…', 'Sent') : ''}
          <input type="checkbox" class="switch" data-phone="${esc(p.id)}" aria-label="${esc(p.name)}" ${p.on ? 'checked' : ''}></div>`;
      })
      .join('');
    return page(rows || note('No phones yet'), rows ? 'Says which sensor went off, when the countdown starts and when the alarm goes off.' : how);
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
  if (r === '/settings/people') {
    const rows = st.people
      .map((p) => `<a class="row" href="#/settings/people/${esc(p.id)}"><span class="grow"><span class="title">${esc(p.name)}</span><span class="sub">${p.id === app.me.id ? 'You · ' : ''}${roleLabel(p.role)}</span></span>${chevron}</a>`)
      .join('');
    return `${back}<h1>People</h1><div class="card">${rows}</div>
      <span class="hint">Everybody with an account in Home Assistant. An owner of Home Assistant adds accounts in its Settings > People. Give a wall tablet its own account, and make it a shared screen.</span>`;
  }
  if (r.startsWith('/settings/people/')) {
    const people = `<a href="#/settings/people" class="back">${icon('M15 6l-6 6 6 6', 20, '#1D4ED8', 2)}People</a>`;
    const person = st.people.find((p) => p.id === r.split('/')[3]);
    if (!person) return `${people}<h1>Unknown person</h1>`;
    const roles = ROLES.map(([role, name, sub]) => `<label class="row"><span class="grow"><span class="title">${name}</span><span class="sub">${sub}</span></span>
        <input type="radio" class="pick" name="role" data-role-for="${esc(person.id)}" value="${role}" ${person.role === role ? 'checked' : ''}></label>`);
    return `${people}<h1>${esc(person.name)}</h1><div class="section-label">Role</div><div class="card">${roles.join('')}</div>
      ${person.admin && person.role !== 'owner' ? `<span class="hint">${ADMIN_HINT}</span>` : ''}`;
  }
  if (r === '/settings/apple-home') {
    const note = (text) => `<div class="card"><div class="row"><span class="sub">${esc(text)}</span></div></div>`;
    if (!app.appleHome) loadAppleHome();
    const { bridge, error, busy } = app.appleHome;
    const head = `${back}<h1>Apple Home</h1>`;
    if (error) return `${head}${note(error)}`;
    if (busy) return `${head}${note('Starting…')}`;
    if (bridge) {
      const steps = ['In Home Assistant, open Notifications and find “HomeKit Pairing”.', 'In the Home app: + > Add Accessory. Scan the code in that notification.', 'For alerts, turn on notifications for Home Guard and Security Countdown in the Home app.'];
      return `${head}<div class="card">${steps.map((s, i) => `<div class="row"><span class="step">${i + 1}</span><span class="grow"><span class="title">${esc(s)}</span></span></div>`).join('')}</div>
        <span class="hint">Home Guard is in the HomeKit Bridge “${esc(bridge)}”. No notification, or Home Guard is missing in the Home app? Reload that bridge in Home Assistant: Settings > Devices & services > HomeKit Bridge. A bridge that is in the Home app already needs no code.</span>`;
    }
    if (bridge === null) return `${head}${note('Arm and disarm in the Home app or with Siri, and get its alerts.')}<button class="primary" data-apple-home>Set up</button>
      <span class="hint">This adds a HomeKit Bridge to Home Assistant, with only Home Guard in it.</span>`;
    return head;
  }
  if (r === '/settings/sensors') {
    const mode = app.sensorMode;
    const locked = app.snapshot.state !== 'disarmed';
    const modes = MODES.map((m) => `<button data-sensor-mode="${m.id}" aria-pressed="${m.id === mode}">${icon(m.icon, 22)}${m.label}</button>`);
    const rows = sensorRows(
      (s, k) => `<button class="mark" role="switch" aria-checked="${s[mode]}" aria-label="${esc(s.name)}" data-watch="${esc(s.id)}" ${locked ? 'disabled' : ''}>${icon(k.icon, 24)}</button>`,
    );
    return `${back}<h1>Sensors</h1><div class="modes">${modes.join('')}</div>
      ${locked ? '<div class="locked"><span>Changes are not allowed while armed</span><button data-disarm>Disarm</button></div>' : `<span class="hint">Blue sets off the alarm in ${modeLabel(mode)}. Tap to change.</span>`}${rows}`;
  }
  const item = (href, title, d) =>
    `<a class="row" href="#${href}"><span class="ico">${icon(d, 22)}</span><span class="grow"><span class="title">${title}</span></span>${chevron}</a>`;
  return `${title('Settings')}
    <div class="card">${item('/settings/home-info', 'Home Info', 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z')}
      ${item('/settings/timing', 'Alarm timing', 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z M12 8v4l3 2')}
      ${item('/settings/speakers', 'Siren and speakers', 'M4 9v6h4l5 4V5L8 9z M17 9a4 4 0 0 1 0 6')}
      ${item('/settings/phones', 'Phone alerts', 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z M10 21h4')}</div>
    <div class="card">${item('/settings/people', 'People', 'M9 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M3 20a6 6 0 0 1 12 0 M16 4a3 3 0 0 1 0 6 M21 20a6 6 0 0 0-4-5.6')}
      ${item('/settings/pins', 'PINs', 'M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0v4')}
      ${item('/settings/sensors', 'Sensors', 'M5 3h10v18H5z M19 8v8')}</div>
    <div class="card">${item('/settings/apple-home', 'Apple Home', 'M7 3h10v18H7z M11 18h2')}</div>`;
}

// ---------- events ----------
$app.addEventListener('click', (e) => {
  if ('closeHandover' in e.target.dataset) return closeHandover(); // a tap beside the sheet
  if (e.target.dataset.sound) return chooseSound(e.target.dataset.sound, e.target.value);
  const t = e.target.closest('button, a');
  if (!t) return;
  const link = t.getAttribute('href');
  if (link?.startsWith('#')) {
    e.preventDefault(); // the address belongs to Home Assistant
    if ('cancelPin' in t.dataset) {
      app.pinFor = null;
      app.pin = '';
    }
    go(link.slice(1));
  } else if (t.dataset.arm) arm(t.dataset.arm);
  else if ('disarm' in t.dataset) disarm();
  else if ('reload' in t.dataset) location.reload();
  else if ('menu' in t.dataset) $app.dispatchEvent(new Event('hass-toggle-menu', { bubbles: true, composed: true }));
  else if ('cancelHandover' in t.dataset) closeHandover();
  else if (t.dataset.testSpeaker) test(app.speakerTests, 'speaker/test', t.dataset.testSpeaker);
  else if (t.dataset.testPhone) test(app.phoneTests, 'phone/test', t.dataset.testPhone);
  else if (t.dataset.removePin) removePin(t.dataset.removePin);
  else if (t.dataset.key) pressKey(t.dataset.key);
  else if ('pinOk' in t.dataset) submitPin();
  else if ('appleHome' in t.dataset) {
    app.appleHome.busy = true;
    render();
    loadAppleHome('apple_home/setup');
  } else if (t.dataset.filter) {
    app.historyFilter = t.dataset.filter;
    render();
  } else if (t.dataset.sensorMode) {
    app.sensorMode = t.dataset.sensorMode;
    render();
  } else if (t.dataset.watch) setWatch(t.dataset.watch, app.sensorMode, t.getAttribute('aria-checked') !== 'true');
});

$app.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && app.handover) closeHandover();
  if (e.target.matches('input')) e.stopPropagation(); // Home Assistant has shortcuts on letters
});

$app.addEventListener('change', (e) => {
  const { timing, roleFor, speaker, phone, volume, normalVolume, way } = e.target.dataset;
  if (timing) saveSettings({ [timing === 'leaveSeconds' ? 'leave_seconds' : 'countdown_seconds']: Number(e.target.value) });
  if (roleFor) changeRole(roleFor, e.target.value);
  if (speaker) setSpeaker(speaker, e.target.checked);
  if (phone) setPhone(phone, e.target.checked);
  if (way) setWay(way, e.target.value);
  if (normalVolume) setNormalVolume(normalVolume, e.target.value ? Number(e.target.value) : null);
  if (volume) saveSettings({ [`${volume}_volume`]: Number(e.target.value) });
});

$app.addEventListener('input', (e) => {
  if (e.target.dataset.volume) e.target.closest('.row').querySelector('.value').textContent = `${e.target.value}%`;
  const { draft } = e.target.dataset;
  if (draft) app.draft[draft] = e.target.value || (draft === 'expires' ? undefined : '');
});

$app.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target.dataset;
  if ('handoverForm' in form) handOver();
  else if ('welcomeForm' in form) saveHome('/');
  else if ('nameForm' in form) saveHome('/settings');
  else if ('pinForm' in form) savePin(path.startsWith('/settings/pins/edit/') ? form.pinForm : undefined);
});

// Keep the seconds and the progress bar moving without redrawing the page.
setInterval(() => {
  if (!wanted || !app.snapshot?.timerEndsAt) return;
  const left = secondsLeft();
  $app.querySelectorAll('[data-seconds]').forEach((el) => (el.textContent = left));
  const bar = $app.querySelector('[data-bar]');
  if (bar && app.snapshot.countdownSeconds) bar.style.width = `${Math.round((left / app.snapshot.countdownSeconds) * 100)}%`;
}, 250);

// ---------- the element Home Assistant puts on screen ----------
const STYLE = `
:host {
  display: block; height: 100vh; height: 100dvh;
  --bg: #F4F5F7; --card: #FFFFFF; --text: #111827; --muted: #4B5563; --faint: #6B7280;
  --line: #E5E7EB; --line-soft: #F3F4F6; --accent: #1D4ED8; --accent-soft: #EFF4FF;
  --ok: #15803D; --warn-bg: #FEF3C7; --warn-line: #F59E0B; --warn-text: #78350F;
  --count-bg: #FFF7ED; --count: #C2410C; --count-text: #431407; --count-soft: #FED7AA;
  --alarm: #991B1B; --alarm-dark: #7F1D1D;
  font-family: Inter, -apple-system, system-ui, sans-serif;
}
* { box-sizing: border-box; }
#app { position: relative; height: 100%; display: flex; flex-direction: column; container-type: inline-size; background: var(--bg); color: var(--text); font-size: 16px; line-height: normal; -webkit-tap-highlight-color: transparent; }
#app > * { flex: 1; min-height: 0; overflow-y: auto; }
button, select, input { font: inherit; }
button { cursor: pointer; }
a { color: var(--accent); }
.hidden { display: none !important; }

#app > .shell { display: flex; flex-direction: column; overflow: hidden; }
.page { flex: 1; min-height: 0; overflow-y: auto; padding: calc(var(--safe-area-inset-top, 0px) + 24px) 20px 32px; display: flex; flex-direction: column; gap: 16px; max-width: 720px; width: 100%; margin: 0 auto; }
h1 { margin: 0; font-size: 28px; font-weight: 700; }
.title-bar { display: flex; align-items: center; gap: 8px; }
.menu { display: flex; margin-left: -10px; padding: 10px; border: none; background: none; color: var(--text); }
.card { background: var(--card); border-radius: 16px; overflow: hidden; }
.section-label { font-size: 13px; font-weight: 600; color: var(--muted); padding: 4px 4px 0; }

/* Offline banner */
.banner { display: flex; gap: 12px; align-items: flex-start; padding: 14px 16px; border-radius: 16px; background: var(--warn-bg); border: 1px solid var(--warn-line); }
.banner b { display: block; font-size: 15px; color: var(--warn-text); }
.banner span { font-size: 13px; color: #92400E; }

/* Status */
.status { padding: 24px; display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; }
.status .big { font-size: 32px; font-weight: 700; }
.status .sub { font-size: 15px; color: var(--muted); }
.status.armed { background: var(--accent); color: #fff; }
.status.armed .sub { color: #DBE4FF; }
.dim { opacity: .6; pointer-events: none; }

.arm-btn { display: flex; align-items: center; gap: 14px; width: 100%; padding: 16px; border: none; border-radius: 16px; background: var(--accent); color: #fff; font-size: 17px; font-weight: 600; text-align: left; }
.arm-btn.current { background: var(--accent-soft); color: var(--accent); box-shadow: inset 0 0 0 2px var(--accent); }
.arm-btn:disabled { background: #9CA3AF; }
.arm-list { display: flex; flex-direction: column; gap: 10px; }
.disarm-btn { height: 56px; border: none; border-radius: 16px; background: var(--card); color: var(--text); font-size: 17px; font-weight: 600; box-shadow: inset 0 0 0 1px #D1D5DB; }

/* Rows */
.row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 16px; border-top: 1px solid var(--line-soft); color: var(--text); text-decoration: none; min-height: 52px; }
.row:first-child { border-top: none; }
.row .title { font-size: 16px; }
.row .sub { font-size: 13px; color: var(--faint); }
.row .grow { flex-grow: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; overflow-wrap: anywhere; }
.row .value { font-size: 15px; color: var(--faint); }
.chev { color: #9CA3AF; }
.ico { display: flex; flex-shrink: 0; color: var(--muted); }
.pill { font-size: 13px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: #E5E7EB; color: var(--muted); }
.pill.open { background: #FFEDD5; color: #9A3412; }
.back { display: inline-flex; align-items: center; gap: 2px; font-size: 16px; color: var(--accent); text-decoration: none; }
.volume-head { display: flex; justify-content: space-between; gap: 12px; }
input[type=range] { width: 100%; margin: 6px 0 0; accent-color: var(--accent); }
select.inline { border: none; background: transparent; color: var(--accent); font-size: 16px; text-align: right; appearance: none; -webkit-appearance: none; padding-right: 18px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%231D4ED8' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 9l4-4 4 4'/%3E%3Cpath d='M8 15l4 4 4-4'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: right center; }

/* Chips (history filter) */
.chips { display: flex; gap: 8px; }
.chip { border: 1px solid #D1D5DB; background: var(--card); border-radius: 999px; padding: 6px 14px; font-size: 14px; color: var(--text); }
.chip.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.chip.test { flex-shrink: 0; min-width: 92px; text-align: center; }
.time { font-size: 13px; color: var(--faint); white-space: nowrap; }

/* Tab bar / sidebar */
.page > *, .full { flex-shrink: 0; }
.tabs { order: 1; display: grid; grid-template-columns: repeat(4, 1fr); background: var(--card); border-top: 1px solid var(--line); padding: 8px 8px calc(var(--safe-area-inset-bottom, 0px) + 8px); }
.tabs a { display: flex; flex-direction: column; align-items: center; gap: 2px; font-size: 11px; color: var(--muted); text-decoration: none; padding: 4px; }
.tabs a.on { color: var(--accent); font-weight: 600; }
@container (min-width: 900px) {
  #app > .shell { flex-direction: row; }
  .tabs { order: 0; flex-shrink: 0; width: 220px; display: flex; flex-direction: column; gap: 6px; padding: 32px 16px; border-top: none; border-right: 1px solid var(--line); }
  .tabs::before { content: attr(data-home); font-size: 20px; font-weight: 700; padding: 0 12px 20px; overflow-wrap: anywhere; }
  .tabs a { flex-direction: row; gap: 10px; height: 44px; padding: 0 12px; border-radius: 10px; font-size: 15px; font-weight: 500; color: #374151; }
  .tabs a.on { background: var(--accent-soft); color: var(--accent); }
  .page { padding: 32px 32px 32px; }
}

/* Full-screen countdown and alarm */
.full { flex-grow: 1; width: 100%; padding: calc(var(--safe-area-inset-top, 0px) + 32px) 20px calc(var(--safe-area-inset-bottom, 0px) + 24px); display: flex; flex-direction: column; gap: 22px; max-width: 520px; margin: 0 auto; }
.full.countdown { color: var(--count-text); }
.full .head { display: flex; justify-content: space-between; align-items: center; }
.full .head h1 { font-size: 22px; }
.tag { font-size: 13px; font-weight: 600; color: #9A3412; background: #FFEDD5; padding: 6px 10px; border-radius: 999px; }
.seconds { font-size: 96px; font-weight: 700; line-height: 1; color: var(--count); font-variant-numeric: tabular-nums; text-align: center; }
.bar { height: 8px; border-radius: 4px; background: var(--count-soft); overflow: hidden; }
.bar div { height: 100%; background: var(--count); transition: width 1s linear; }
.what { display: flex; align-items: center; gap: 12px; background: #fff; border-radius: 16px; padding: 14px 16px; font-size: 16px; font-weight: 600; }
.big-btn { margin-top: auto; height: 64px; border: none; border-radius: 18px; font-size: 20px; font-weight: 700; }
.full.countdown { justify-content: center; }
.countdown .big-btn { background: var(--count); color: #fff; margin-top: 0; }
.alarm-screen { color: #fff; }
.alarm-screen h1 { font-size: 40px; letter-spacing: .02em; text-align: center; }
.alarm-screen .center { display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; color: #FEE2E2; }
.alarm-screen .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.alarm-screen .actions a { height: 48px; border-radius: 14px; display: flex; align-items: center; justify-content: center; font-weight: 600; text-decoration: none; }
.alarm-screen .actions a:first-child { background: #fff; color: var(--alarm); }
.alarm-screen .actions a:last-child { border: 1px solid #FCA5A5; color: #fff; }
.alarm-screen .big-btn { background: #fff; color: var(--alarm); }

/* PIN keypad (shared screens) */
.dots { display: flex; justify-content: center; gap: 16px; }
.dots span { width: 14px; height: 14px; border-radius: 7px; border: 2px solid currentColor; opacity: .5; }
.dots span.on { background: currentColor; opacity: 1; }
.keypad { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px 20px; padding: 0 16px; margin-top: auto; }
.keypad button { height: 64px; border-radius: 32px; font-size: 26px; font-weight: 500; border: 1px solid var(--count-soft); background: #fff; color: inherit; }
.alarm-screen .keypad button { background: var(--alarm-dark); border-color: #B91C1C; }
.keypad button.plain { background: transparent !important; border: none; }
.pin-error { text-align: center; font-size: 14px; font-weight: 600; min-height: 20px; }

/* Setup */
.setup { padding: calc(var(--safe-area-inset-top, 0px) + 72px) 24px 48px; max-width: 480px; margin: 0 auto; min-height: 100%; display: flex; flex-direction: column; gap: 24px; }
.setup .top { display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; }
.steps { margin: 0; padding: 20px; list-style: none; display: flex; flex-direction: column; gap: 16px; }
.steps li { display: flex; gap: 12px; font-size: 15px; line-height: 1.4; }
.steps .n { width: 26px; height: 26px; border-radius: 13px; background: var(--accent-soft); color: var(--accent); font-size: 14px; font-weight: 600; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
.field { display: flex; flex-direction: column; gap: 8px; }
.field input { height: 48px; border-radius: 12px; border: 1px solid #D1D5DB; padding: 0 14px; background: #fff; }
.primary { height: 54px; border-radius: 16px; border: none; background: var(--accent); color: #fff; font-size: 17px; font-weight: 600; }
.error { color: #B91C1C; font-size: 14px; }

/* Home Assistant and sensor settings */
.pill.warn { background: var(--warn-bg); color: var(--warn-text); }
.hint { font-size: 13px; color: var(--faint); padding: 0 4px 4px; }
.primary:disabled { background: #9CA3AF; }
.primary.link { display: flex; align-items: center; justify-content: center; text-decoration: none; }
.marks { display: grid; grid-template-columns: repeat(3, 44px); gap: 8px; flex-shrink: 0; }
.mark { display: flex; align-items: center; justify-content: center; width: 44px; height: 44px; padding: 0; border: none; border-radius: 12px; background: #F9FAFB; color: #B4BAC4; }
.mark.open { background: #EA580C; color: #fff; }
.mark.warn { background: var(--warn-bg); color: var(--warn-text); }
.mark.unused { background: linear-gradient(to top right, transparent 48.5%, #D1D5DB 48.5% 51.5%, transparent 51.5%) center / 26px 26px no-repeat; color: #D1D5DB; }
button.mark { background: none; color: #9CA3AF; box-shadow: inset 0 0 0 1.5px #D1D5DB; }
button.mark[aria-checked=true] { background: var(--accent); color: #fff; box-shadow: none; }
button.mark:disabled { opacity: .5; cursor: default; }
.row.names { min-height: 0; padding: 9px 16px; background: #FAFBFC; font-size: 12px; font-weight: 600; color: var(--faint); }
.names .marks { text-align: center; }
.row.active .title { font-weight: 600; }
.locked { display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 16px; border-radius: 16px; background: var(--warn-bg); color: var(--warn-text); font-size: 15px; font-weight: 600; }
.locked span { flex-grow: 1; }
.locked button { height: 44px; padding: 0 20px; border: none; border-radius: 12px; background: var(--accent); color: #fff; font-weight: 600; }
.modes { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; border-radius: 14px; background: var(--line); }
.modes button { display: flex; align-items: center; justify-content: center; gap: 8px; height: 44px; border: none; border-radius: 11px; background: none; color: var(--muted); font-weight: 600; }
.modes button[aria-pressed=true] { background: var(--card); color: var(--accent); }
.title-bar .edit { display: flex; margin-left: auto; padding: 10px; }
.switch { appearance: none; -webkit-appearance: none; flex-shrink: 0; width: 48px; height: 28px; margin: 0; border-radius: 14px; background: #D1D5DB; position: relative; cursor: pointer; transition: background .15s; }
.switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 24px; height: 24px; border-radius: 12px; background: #fff; transition: left .15s; }
.switch:checked { background: var(--accent); }
.switch:checked::after { left: 22px; }
.switch:disabled { opacity: .5; }


.row.under { border-top: none; padding-top: 0; }
.step { flex-shrink: 0; width: 26px; height: 26px; border-radius: 13px; background: var(--accent-soft); color: var(--accent); font-size: 14px; font-weight: 600; line-height: 26px; text-align: center; }
.card a.row:first-child { border-top: none; }

.pick { width: 22px; height: 22px; margin: 0; flex-shrink: 0; accent-color: var(--accent); }

/* A panel that slides over the page to ask one thing */
.sheet-back { position: absolute; inset: 0; z-index: 10; display: flex; align-items: flex-end; justify-content: center; background: rgb(17 24 39 / 45%); }
.sheet { width: 100%; max-width: 480px; max-height: 85%; overflow-y: auto; padding: 24px 16px calc(var(--safe-area-inset-bottom, 0px) + 12px); border-radius: 24px 24px 0 0; background: var(--bg); }
.sheet h2 { margin: 0 4px 14px; font-size: 20px; }
.plain { height: 48px; border: none; background: none; color: var(--accent); font-size: 16px; }
@container (min-width: 900px) {
  .sheet-back { align-items: center; }
  .sheet { border-radius: 24px; }
}
`;

class HomeGuardPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `<style>${STYLE}</style>`;
  }

  set hass(hass) {
    app.hass = hass;
    connect();
  }

  set narrow(narrow) {
    if (app.narrow === narrow) return;
    app.narrow = narrow;
    if (app.snapshot) render();
  }

  set panel(panel) {
    app.static = panel?.config?.static ?? app.static;
  }

  connectedCallback() {
    this.shadowRoot.append($app);
    wanted = true;
    go('/');
    connect();
  }

  disconnectedCallback() {
    disconnect();
  }
}

if (!customElements.get('home-guard-panel')) customElements.define('home-guard-panel', HomeGuardPanel);
