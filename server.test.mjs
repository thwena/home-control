import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDevices } from './devices.mjs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import { loadRooms } from './room-editor.mjs';

const config = JSON.parse(readFileSync(new URL('config.example.json', import.meta.url)));
const origin = 'http://localhost:8080';

async function start(test, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  test.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

function client(base) {
  return (path, body, headers = {}) => fetch(base + path, body ? {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  } : { headers });
}

test('demo serves dashboard, updates states, protects actions and enforces confirmation', async t => {
  const setup = structuredClone(config);
  setup.rooms[0].recipes = true;
  setup.rooms[0].cards.push({ label: 'Lights Off', actions: [] });
  setup.rooms[0].cards.push({ label: 'Display unlock only', actions: [
    { id: 'display-unlock-only', label: 'Unlock', service: 'script.turn_on', target: 'script.unlock_display' },
  ] });
  setup.rooms[0].cards[0].actions.find(action => action.id === 'lights-off').private = true;
  const call = client(await start(t, createApp(setup, { HOME_CONTROL_DEMO: '1' })));
  assert.match(await (await call('/')).text(), /Home Control/);
  const app = await call('/app.js');
  assert.equal(app.status, 200);
  const appSource = await app.text();
  assert.match(appSource, /import \{ confirmAction \} from '\.\/confirm\.js'/);
  assert.doesNotMatch(appSource, /window\.confirm\s*\(/);
  const modal = await call('/confirm.js');
  assert.equal(modal.status, 200);
  assert.match(modal.headers.get('content-type'), /javascript/);
  assert.match(await modal.text(), /showModal\(\)/);
  const editor = await call('/editor.js');
  assert.equal(editor.status, 200);
  assert.doesNotMatch(await editor.text(), /window\.confirm\s*\(/);
  assert.equal((await call('/style.css')).status, 200);
  const locked = await (await call('/api/office')).json();
  assert.deepEqual(locked.cards.map(card => card.label), ['Room lighting']);
  assert.deepEqual(locked.cards[0].actions.map(action => action.id), ['lights-on']);
  assert.equal((await call('/api/office/actions/lights-on', {})).status, 200);
  assert.equal((await (await call('/api/office')).json()).cards[0].state, 'on');
  assert.equal((await call('/api/office/actions/garage-open', { confirmed: true })).status, 403);
  assert.equal((await call('/api/office/unlock', { pin: '2468' }, { origin: 'http://other.test' })).status, 403);
  assert.equal((await call('/api/office/unlock', { pin: 'wrong' })).status, 401);
  const unlock = await call('/api/office/unlock', { pin: '2468' });
  assert.equal(unlock.status, 200);
  const setCookie = unlock.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  const headers = { cookie: setCookie.split(';')[0] };
  const office = await (await call('/api/office', undefined)).json();
  assert.equal(office.unlocked, false);
  const kitchen = await fetch(new URL('/api/kitchen', unlock.url), { headers }).then(r => r.json());
  assert.equal(kitchen.unlocked, false);
  assert.equal((await call('/api/office/actions/garage-open', {}, headers)).status, 409);
  assert.equal((await call('/api/office/actions/garage-open', { confirmed: true }, headers)).status, 200);
  const opened = await fetch(new URL('/api/office', unlock.url), { headers }).then(r => r.json());
  assert.equal(opened.cards.find(card => card.label === 'Garage door').state, 'open');
  assert.deepEqual(opened.cards.find(card => card.label === 'Room lighting').actions.map(action => action.id),
    ['lights-on', 'lights-off']);
  assert.equal(opened.recipes, true);
  assert.ok(opened.cards.some(card => card.label === 'Display unlock only'));
  assert.equal((await call('/api/office/actions/lights-on', {}, headers)).status, 200);
  assert.equal((await call('/api/office/lock', {}, headers)).status, 200);
  const relocked = await (await call('/api/office', undefined, headers)).json();
  assert.deepEqual(relocked.cards.map(card => card.label), ['Room lighting']);
  assert.deepEqual(relocked.cards[0].actions.map(action => action.id), ['lights-on']);
  assert.equal((await call('/api/office/actions/garage-close', { confirmed: true }, headers)).status, 403);
});

test('live mode keeps credentials and target selection on the server', async t => {
  const calls = [];
  const upstream = await start(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ path: request.url, method: request.method, auth: request.headers.authorization ?? request.headers['x-home-control-token'],
      body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/home_control/v1/action/light/turn_off/light.office') {
      response.statusCode = 403;
      response.end('{}');
      return;
    }
    const data = request.url.startsWith('/api/recipes?')
      ? { items: [{ slug: 'soup', name: 'Soup' }], total_pages: 2 }
      : request.url === '/api/recipes/soup'
        ? { name: 'Soup', recipeIngredient: [{ display: 'Stock' }], recipeInstructions: [{ text: 'Simmer.' }] }
        : request.url.startsWith('/api/home_control/v1/state/') ? { state: 'off' } : [];
    response.end(JSON.stringify(data));
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const auth = { cookie: 'hc_device=' + devices.redeem(devices.create('Test browser')) };
  const baseCall = client(await start(t, createApp(config, {
    HOME_CONTROL_PIN: '1234', HA_URL: upstream, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'ha-token',
    MEALIE_URL: upstream, MEALIE_TOKEN: 'recipes-token',
  }, devices)));
  const call = (path, body) => baseCall(path, body, auth);
  assert.equal((await call('/api/office/actions/lights-on', { entity_id: 'light.other' })).status, 200);
  assert.deepEqual(calls.shift(), {
    path: '/api/home_control/v1/action/light/turn_on/light.office', method: 'POST', auth: 'ha-token', body: {},
  });
  const denied = await call('/api/office/actions/lights-off', {});
  assert.equal(denied.status, 403);
  assert.match((await denied.json()).error, /Home Control Permissions does not allow/);
  calls.shift();
  const state = await (await call('/api/office')).json();
  assert.equal(state.cards[0].state, 'off');
  assert.equal(calls.shift().path, '/api/home_control/v1/state/light.office');
  const list = await (await call('/api/kitchen/recipes?q=soup')).json();
  assert.deepEqual(list, { items: [{ slug: 'soup', name: 'Soup' }], more: true });
  assert.deepEqual((await (await call('/api/kitchen/recipes/soup')).json()).steps, ['Simmer.']);
  assert.equal((await call('/api/office/recipes/soup')).status, 404);
  assert.ok(calls.every(call => call.method === 'GET' && call.auth === 'Bearer recipes-token'));
});

test('PIN failures trigger throttling', async t => {
  const call = client(await start(t, createApp(config, { HOME_CONTROL_DEMO: '1' })));
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await call('/api/office/unlock', { pin: '0000' })).status, 401);
  }
  assert.equal((await call('/api/office/unlock', { pin: '2468' })).status, 429);
});

test('pairing persists across restart and revocation blocks a browser', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'home-control-'));
  const path = join(folder, 'devices.sqlite');
  let devices = openDevices(path);
  t.after(() => {
    devices.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const env = { HOME_CONTROL_PIN: '1234', HOME_CONTROL_ORIGIN: 'https://control.test' };
  const base = await start(t, createApp(config, env, devices));
  const pair = code => fetch(base + '/api/pair', {
    method: 'POST', headers: { origin: env.HOME_CONTROL_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal((await fetch(base + '/api/rooms')).status, 401);
  assert.equal((await fetch(base + '/api/kitchen/recipes')).status, 401);
  assert.equal((await pair('bad-code')).status, 401);
  const code = devices.create('Kitchen tablet');
  const result = await pair(code);
  const cookie = result.headers.get('set-cookie');
  assert.equal(result.status, 200);
  assert.match(cookie, /HttpOnly; SameSite=Strict; Secure/);
  assert.equal((await pair(code)).status, 401);
  const headers = { cookie: cookie.split(';')[0] };
  devices.close();
  devices = openDevices(path);
  const restarted = await start(t, createApp(config, env, devices));
  const rooms = () => fetch(restarted + '/api/rooms', { headers });
  assert.equal((await rooms()).status, 200);
  assert.equal((await fetch(restarted + '/api/office', { headers }).then(r => r.json())).unlocked, false);
  const [device] = devices.list();
  assert.equal(device.label, 'Kitchen tablet');
  assert.equal(devices.revoke(device.id), true);
  assert.equal((await rooms()).status, 401);
});

test('Home Display actions call one target with the correct scoped credential', async t => {
  const calls = [];
  const displayServer = await start(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push([request.url, request.headers.authorization, chunks.length ? JSON.parse(Buffer.concat(chunks)) : null]);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ locked: request.url !== '/v1/unlock', sleeping: false }));
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Test browser'));
  const displayCard = {
    label: 'Display', module: 'home-display', display: 'office-pi',
    actions: [
      { id: 'lock', label: 'Lock display', command: 'lock' },
      { id: 'unlock', label: 'Unlock display', command: 'unlock' },
      { id: 'landing', label: 'Landing View', command: 'select', layout: 'Landing View' },
    ],
  };
  const configured = {
    displays: { 'office-pi': { url: displayServer } },
    rooms: [{ id: 'office', name: 'Office', cards: [displayCard] }],
  };
  const env = {
    HOME_CONTROL_PIN: '1234',
    HOME_CONTROL_DISPLAY_CREDENTIALS: JSON.stringify({ 'office-pi': { control_token: 'control', unlock_token: 'unlock' } }),
  };
  const call = client(await start(t, createApp(configured, env, devices)));
  const authorized = { cookie };
  assert.equal((await (await call('/api/office', undefined, authorized)).json()).cards[0].state, 'locked');
  assert.deepEqual(calls.shift(), ['/v1/status', 'Bearer control', null]);
  assert.equal((await call('/api/office/actions/landing', { layout: 'Other' }, authorized)).status, 200);
  assert.deepEqual(calls.shift(), ['/v1/actions', 'Bearer control', { action: 'select', layout: 'Landing View' }]);
  assert.equal((await call('/api/office/actions/lock', {}, authorized)).status, 200);
  assert.deepEqual(calls.shift(), ['/v1/actions', 'Bearer control', { action: 'lock' }]);
  assert.equal((await call('/api/office/actions/unlock', { confirmed: true }, authorized)).status, 403);
  const unlock = await call('/api/office/unlock', { pin: '1234' }, authorized);
  const protectedHeaders = { cookie: cookie + '; ' + unlock.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/api/office/actions/unlock', {}, protectedHeaders)).status, 409);
  assert.equal((await call('/api/office/actions/unlock', { confirmed: true }, protectedHeaders)).status, 200);
  assert.deepEqual(calls, [['/v1/unlock', 'Bearer unlock', {}]]);
  const mixed = structuredClone(configured);
  mixed.rooms[0].cards[0].actions[0].service = 'light.turn_on';
  assert.throws(() => createApp(mixed, env, devices), /Invalid or duplicate action/);
});

test('editor requires pairing and its own password, validates saves and persists room changes', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'home-control-editor-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const roomsFile = join(folder, 'rooms.json');
  const env = { HOME_CONTROL_PIN: '1234', HOME_CONTROL_EDITOR_PASSWORD: 'separate editor password' };
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Test browser'));
  const otherCookie = 'hc_device=' + devices.redeem(devices.create('Other browser'));
  const call = client(await start(t, createApp(config, env, devices, { roomsFile })));
  assert.equal((await call('/editor')).status, 200);
  assert.equal((await call('/api/editor/session', { password: env.HOME_CONTROL_EDITOR_PASSWORD })).status, 401);
  assert.equal((await call('/api/editor/session', { password: '1234' }, { cookie })).status, 401);
  const session = await call('/api/editor/session', { password: env.HOME_CONTROL_EDITOR_PASSWORD }, { cookie });
  assert.equal(session.status, 200);
  const editorCookie = session.headers.get('set-cookie').split(';')[0];
  const headers = { cookie: cookie + '; ' + editorCookie };
  assert.equal((await call('/api/editor/rooms', undefined, { cookie: otherCookie + '; ' + editorCookie })).status, 401);
  const draft = await (await call('/api/editor/rooms', undefined, headers)).json();
  assert.equal((await call('/api/editor/rooms', { ...draft, rooms: [] }, headers)).status, 400);
  draft.rooms[0].name = 'Updated Office';
  assert.equal((await call('/api/editor/rooms', draft, headers)).status, 200);
  assert.equal((await call('/api/editor/rooms', draft, headers)).status, 409);
  const restarted = client(await start(t, createApp(config, env, devices, { roomsFile })));
  const current = await (await restarted('/api/rooms', undefined, { cookie })).json();
  assert.equal(current.rooms[0].name, 'Updated Office');
  assert.equal((await restarted('/api/editor/rooms', undefined, headers)).status, 401);
});

test('configured color buttons send validated RGB or Kelvin to the fixed light', async t => {
  const calls = [];
  const remote = await start(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'POST') calls.push([request.url, JSON.parse(Buffer.concat(chunks))]);
    response.setHeader('Content-Type', 'application/json');
    response.end('{"state":"on","white":{"min":2200,"max":6500,"current":3500}}');
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Color browser'));
  const setup = { rooms: [{ id: 'office', name: 'Office', cards: [{
    label: 'LED strip', entity: 'light.office', actions: [
      { id: 'set-color', label: 'Apply color', service: 'light.turn_on', input: 'color' },
      { id: 'just-on', label: 'On', service: 'light.turn_on' },
      { id: 'white-only', label: 'White', service: 'light.turn_on', input: 'white' },
    ],
  }] }] };
  const call = client(await start(t, createApp(setup, {
    HA_URL: remote, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'scoped-token',
  }, devices)));
  assert.equal((await call('/api/office/actions/set-color', { color: '#xxyyzz' }, { cookie })).status, 400);
  assert.equal((await call('/api/office/actions/set-color', { color: '#12a0FF', target: 'light.other' }, { cookie })).status, 200);
  assert.equal((await call('/api/office/actions/set-color', { kelvin: 3000.5 }, { cookie })).status, 400);
  assert.equal((await call('/api/office/actions/set-color', { kelvin: 3000, color: '#ffffff' }, { cookie })).status, 400);
  assert.equal((await call('/api/office/actions/set-color', { kelvin: 3000, target: 'light.other' }, { cookie })).status, 200);
  assert.equal((await call('/api/office/actions/just-on', { color: '#12a0FF' }, { cookie })).status, 200);
  assert.equal((await call('/api/office/actions/white-only', { color: '#ffffff' }, { cookie })).status, 400);
  assert.equal((await call('/api/office/actions/white-only', { kelvin: 3200 }, { cookie })).status, 200);
  assert.deepEqual(calls, [
    ['/api/home_control/v1/light-color/light.office', { rgb_color: [18, 160, 255] }],
    ['/api/home_control/v1/light-color/light.office', { color_temp_kelvin: 3000 }],
    ['/api/home_control/v1/action/light/turn_on/light.office', {}],
    ['/api/home_control/v1/light-color/light.office', { color_temp_kelvin: 3200 }],
  ]);
  const room = await (await call('/api/office', undefined, { cookie })).json();
  assert.equal(room.cards[0].actions[0].input, 'color');
  assert.deepEqual(room.cards[0].actions[0].white, { min: 2200, max: 6500, current: 3500 });
});

test('room codes and sessions are bound to their room URL', async t => {
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const call = client(await start(t, createApp(config, { HOME_CONTROL_PIN: '1234' }, devices)));
  const office = '/room/office';
  const kitchen = '/room/kitchen';
  assert.equal((await call(office)).status, 200);
  assert.equal((await call('/room/unknown')).status, 404);
  const officeCode = devices.create('Office kiosk', 'office');
  assert.equal((await call('/api/pair', { code: officeCode })).status, 401);
  assert.equal((await call(kitchen + '/api/pair', { code: officeCode })).status, 401);
  const paired = await call(office + '/api/pair', { code: officeCode });
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie');
  assert.match(cookie, /^hc_room_device=.*Path=\/room\/office;/);
  const headers = { cookie: cookie.split(';')[0] };
  const page = await (await call(office + '/api/rooms', undefined, headers)).json();
  assert.deepEqual(page.rooms, [{ id: 'office', name: 'Office' }]);
  assert.equal(page.scoped, true);
  assert.equal(page.editor, false);
  assert.equal((await call('/api/rooms', undefined, headers)).status, 401);
  assert.equal((await call(kitchen + '/api/rooms', undefined, headers)).status, 401);
  assert.equal((await call(office + '/api/kitchen', undefined, headers)).status, 404);
  assert.equal((await call(office + '/api/kitchen/actions/lights-on', {}, headers)).status, 404);
  assert.equal((await call(office + '/api/editor/rooms', undefined, headers)).status, 404);
  const unlocked = await call(office + '/api/office/unlock', { pin: '1234' }, headers);
  assert.match(unlocked.headers.get('set-cookie'), /^hc_room_session=.*Path=\/room\/office;/);
  const master = await call('/api/pair', { code: devices.create('Master browser') });
  const masterCookie = master.headers.get('set-cookie').split(';')[0];
  const masterHeaders = { cookie: masterCookie };
  assert.equal((await call(office + '/api/rooms', undefined, masterHeaders)).status, 401);
  const rooms = await (await call('/api/rooms', undefined, masterHeaders)).json();
  assert.equal(rooms.rooms.length, 2);
  assert.equal(rooms.scoped, false);
});

test('old pairing storage migrates without elevating new room devices', t => {
  const folder = mkdtempSync(join(tmpdir(), 'home-control-legacy-'));
  const file = join(folder, 'devices.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE pairing (hash TEXT PRIMARY KEY, label TEXT NOT NULL, expires INTEGER NOT NULL);'
    + 'CREATE TABLE device (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, expires INTEGER NOT NULL);');
  const token = 'a'.repeat(64);
  old.prepare('INSERT INTO device VALUES (?, ?, ?, ?)').run('legacy', createHash('sha256').update(token).digest('hex'),
    'Old browser', Date.now() + 60_000);
  old.close();
  const devices = openDevices(file);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.equal(devices.authenticate(token), 'legacy');
  assert.equal(devices.authenticate(token, 'office'), undefined);
  const scoped = devices.redeem(devices.create('Room browser', 'office'), 'office');
  assert.ok(devices.authenticate(scoped, 'office'));
  assert.equal(devices.authenticate(scoped), undefined);
  devices.close();
  const legacyReader = new DatabaseSync(file);
  assert.equal(legacyReader.prepare('SELECT id FROM device WHERE hash = ?')
    .get(createHash('sha256').update(scoped).digest('hex')), undefined);
  legacyReader.close();
});

test('temperature control uses only the configured climate target', async t => {
  const calls = [];
  const thermostat = await start(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'POST') calls.push([request.url, JSON.parse(Buffer.concat(chunks))]);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ state: 'heat', temperature: { min: 50, max: 85, target: 69, current: 67, unit: '°F' } }));
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Master browser'));
  const config = { rooms: [{ id: 'kitchen', name: 'Kitchen', cards: [{
    label: 'Living Room', entity: 'climate.living_room_living_room',
    actions: [{ id: 'set', label: 'Set temperature', service: 'climate.set_temperature', input: 'temperature' }],
  }] }] };
  const call = client(await start(t, createApp(config, {
    HA_URL: thermostat, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'scoped-token',
  }, devices)));
  const room = await (await call('/api/kitchen', undefined, { cookie })).json();
  assert.equal(room.cards[0].temperature.target, 69);
  assert.equal(room.cards[0].actions[0].confirm, false);
  assert.equal(room.protected, false);
  assert.equal((await call('/api/kitchen/actions/set', { temperature: '72' }, { cookie })).status, 400);
  assert.equal((await call('/api/kitchen/actions/set', { temperature: 72, target: 'climate.other' }, { cookie })).status, 200);
  assert.equal((await call('/api/kitchen/actions/set', { low: 78, high: 68 }, { cookie })).status, 400);
  assert.equal((await call('/api/kitchen/actions/set', { low: 68, high: 76, target: 'climate.other' }, { cookie })).status, 200);
  assert.deepEqual(calls, [
    ['/api/home_control/v1/climate-temperature/climate.living_room_living_room', { temperature: 72 }],
    ['/api/home_control/v1/climate-temperature/climate.living_room_living_room', { target_temp_low: 68, target_temp_high: 76 }],
  ]);
});

test('opt-in room import preserves editor rooms and does not re-add a removed import', t => {
  const folder = mkdtempSync(join(tmpdir(), 'home-control-import-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'rooms.json');
  const office = { id: 'office', name: 'Edited Office', cards: [] };
  const kitchen = { id: 'kitchen', name: 'Kitchen', recipes: true, cards: [] };
  writeFileSync(file, JSON.stringify({ rooms: [office] }));
  assert.deepEqual(loadRooms(file, [kitchen], ['kitchen']), { rooms: [office, kitchen], imported: ['kitchen'] });
  writeFileSync(file, JSON.stringify({ rooms: [office], imported: ['kitchen'] }));
  assert.deepEqual(loadRooms(file, [kitchen], ['kitchen']), { rooms: [office], imported: ['kitchen'] });
});

test('plug toggle reports the action target state and sends the scoped switch action', async t => {
  let state = 'off';
  const calls = [];
  const upstream = await start(t, createServer(async (request, response) => {
    if (request.method === 'POST') {
      for await (const chunk of request) { /* Consume the request body. */ }
      calls.push(request.url);
      state = 'on';
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ state: request.url.endsWith('/switch.other') ? 'off' : state }));
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Plug browser'));
  const setup = { rooms: [{ id: 'office', name: 'Office', cards: [{
    label: 'Plug', entity: 'switch.other', actions: [
      { id: 'toggle-plug', label: 'Toggle plug', service: 'switch.toggle', target: 'switch.plug' },
    ],
  }] }] };
  const call = client(await start(t, createApp(setup, {
    HA_URL: upstream, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'scoped-token',
  }, devices)));
  const room = async () => (await call('/api/office', undefined, { cookie })).json();
  assert.equal((await room()).cards[0].actions[0].toggleState, 'off');
  assert.equal((await call('/api/office/actions/toggle-plug', {}, { cookie })).status, 200);
  const updated = await room();
  assert.equal(updated.cards[0].state, 'off');
  assert.equal(updated.cards[0].actions[0].toggleState, 'on');
  assert.equal(updated.cards[0].actions[0].showsCardState, undefined);
  setup.rooms[0].cards[0].entity = 'switch.plug';
  const sameTarget = await room();
  assert.equal(sameTarget.cards[0].actions[0].showsCardState, true);
  assert.deepEqual(calls, ['/api/home_control/v1/action/switch/toggle/switch.plug']);
});

test('brightness and presets use exact grants and expose state-read errors on their card', async t => {
  const calls = [];
  const upstream = await start(t, createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'POST') calls.push([request.url, JSON.parse(Buffer.concat(chunks))]);
    if (request.url.endsWith('/light.denied')) response.statusCode = 403;
    response.end(JSON.stringify({ state: 'on', brightness: { current: 42 } }));
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Kitchen browser'));
  const setup = { rooms: [{ id: 'kitchen', name: 'Kitchen', cards: [
    { label: 'Cabinets', entity: 'light.cabinets', actions: [
      { id: 'brightness', label: 'Brightness', service: 'light.turn_on', input: 'brightness' },
    ] },
    { label: 'Unavailable state', entity: 'light.denied', actions: [] },
    { label: 'Presets', actions: [{ id: 'cooking', label: 'Cooking', target: 'scene.kitchen_cooking', service: 'scene.turn_on' }] },
  ] }] };
  const call = client(await start(t, createApp(setup, {
    HA_URL: upstream, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'scoped-token',
  }, devices)));
  const room = await (await call('/api/kitchen', undefined, { cookie })).json();
  assert.equal(room.cards[0].actions[0].brightness.current, 42);
  assert.match(room.cards[1].stateError, /State read permission/);
  assert.equal((await call('/api/kitchen/actions/brightness', { brightness: 0 }, { cookie })).status, 400);
  assert.equal((await call('/api/kitchen/actions/brightness', { brightness: 75, target: 'light.other' }, { cookie })).status, 200);
  assert.equal((await call('/api/kitchen/actions/cooking', {}, { cookie })).status, 200);
  assert.deepEqual(calls, [
    ['/api/home_control/v1/light-color/light.cabinets', { brightness_pct: 75 }],
    ['/api/home_control/v1/action/scene/turn_on/scene.kitchen_cooking', {}],
  ]);
});

test('room PINs override the shared PIN on room pages and the master dashboard', async t => {
  const setup = structuredClone(config);
  const office = setup.rooms[0];
  setup.rooms.push({ ...structuredClone(office), id: 'bedroom', name: 'Bedroom' });
  setup.rooms.push({ ...structuredClone(office), id: 'guest', name: 'Guest' });
  const env = {
    HOME_CONTROL_PIN: '3333',
    HOME_CONTROL_ROOM_PINS: JSON.stringify({ office: '0123', bedroom: '2222' }),
  };
  assert.throws(() => createApp(setup, { ...env, HOME_CONTROL_PIN: '' }), /protected controls in guest/);
  assert.throws(() => createApp(setup, { ...env, HOME_CONTROL_ROOM_PINS: '{"office":1234}' }),
    /HOME_CONTROL_ROOM_PINS/);
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const call = client(await start(t, createApp(setup, env, devices)));
  const master = await call('/api/pair', { code: devices.create('Master') });
  const headers = { cookie: master.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/api/office/unlock', { pin: '3333' }, headers)).status, 401);
  assert.equal((await call('/api/bedroom/unlock', { pin: '0123' }, headers)).status, 401);
  assert.equal((await call('/api/bedroom/unlock', { pin: '2222' }, headers)).status, 200);
  assert.equal((await call('/api/guest/unlock', { pin: '3333' }, headers)).status, 200);
  assert.equal((await (await call('/api/kitchen', undefined, headers)).json()).protected, false);
  const officeDevice = await call('/room/office/api/pair', { code: devices.create('Office', 'office') });
  const officeHeaders = { cookie: officeDevice.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/room/office/api/office/unlock', { pin: '0123' }, officeHeaders)).status, 200);
});

test('Kitchen groceries use the configured Mealie list and separate credentials', async t => {
  const listId = '11111111-1111-4111-8111-111111111111';
  const itemId = '22222222-2222-4222-8222-222222222222';
  const recipeId = '33333333-3333-4333-8333-333333333333';
  const otherId = '44444444-4444-4444-8444-444444444444';
  const lists = '/api/households/shopping/lists';
  const items = '/api/households/shopping/items';
  const requests = [];
  let listItems = [];
  let failCheck = false;
  const mealie = await start(t, createServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body = input ? JSON.parse(input) : null;
    const { url, method, headers } = request;
    requests.push({ url, method, token: headers.authorization, body });
    let result;
    if (url === lists + '/' + listId) result = { id: listId, name: 'Groceries', listItems };
    else if (url === items && method === 'POST') {
      const item = { id: itemId, ...body };
      listItems.push(item);
      result = item;
    } else if (url === items + '/' + itemId && method === 'PUT') {
      if (failCheck) response.statusCode = 403;
      else listItems[0] = body;
      result = {};
    } else if (url.startsWith(items + '?') && method === 'DELETE') {
      const ids = new URL(url, origin).searchParams.getAll('ids');
      listItems = listItems.filter(item => !ids.includes(item.id));
      result = { error: false };
    } else if (url === '/api/recipes/tomato-toast') result = { id: recipeId, name: 'Tomato Toast' };
    else if (url === lists + '/' + listId + '/recipe/' + recipeId && method === 'POST') result = {};
    else { response.statusCode = 404; result = {}; }
    response.end(JSON.stringify(result));
  }));
  const setup = structuredClone(config);
  Object.assign(setup.rooms.find(room => room.id === 'kitchen'), { recipes: true, groceryList: listId });
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const call = client(await start(t, createApp(setup, {
    HOME_CONTROL_PIN: '1234', MEALIE_URL: mealie, MEALIE_TOKEN: 'recipe-token',
    MEALIE_GROCERY_TOKEN: 'grocery-token',
  }, devices)));
  const prefix = '/room/kitchen/api/';
  const paired = await call(prefix + 'pair', { code: devices.create('Fridge', 'kitchen') });
  const headers = { cookie: paired.headers.get('set-cookie').split(';')[0] };
  const groceryPath = prefix + 'kitchen/groceries';
  assert.equal((await call(groceryPath)).status, 401);
  assert.equal((await call(prefix + 'office/groceries', undefined, headers)).status, 404);
  assert.equal((await call(groceryPath, { note: ' milk ', shoppingListId: otherId }, headers)).status, 200);
  assert.equal(requests.at(-1).body.shoppingListId, listId);
  assert.equal((await (await call(groceryPath, undefined, headers)).json()).items[0].label, 'milk');
  listItems[0].checked = true;
  assert.equal((await (await call(groceryPath, undefined, headers)).json()).items[0].checked, true);
  assert.equal((await call(groceryPath + '/check', { itemId: otherId, checked: false }, headers)).status, 404);
  assert.equal((await call(groceryPath + '/check', { itemId, checked: false }, headers)).status, 200);
  assert.equal(listItems[0].checked, false);
  failCheck = true;
  assert.equal((await call(groceryPath + '/check', { itemId, checked: true }, headers)).status, 403);
  assert.equal((await (await call(groceryPath, undefined, headers)).json()).items[0].checked, false);
  assert.equal((await call(groceryPath + '/recipe', { slug: 'tomato-toast', listId: otherId }, headers)).status, 200);
  assert.deepEqual(requests.slice(-2).map(({ url, token }) => [url, token]), [
    ['/api/recipes/tomato-toast', 'Bearer recipe-token'],
    [lists + '/' + listId + '/recipe/' + recipeId, 'Bearer grocery-token'],
  ]);
  listItems.push({ id: recipeId, shoppingListId: listId, note: 'Bread', checked: true });
  assert.equal((await call(groceryPath + '/clear', {}, headers)).status, 409);
  assert.equal(listItems.length, 2);
  assert.equal((await call(groceryPath + '/clear', { confirmed: true, listId: otherId, ids: [otherId] }, headers)).status, 200);
  assert.equal(requests.at(-1).method, 'DELETE');
  assert.deepEqual(new URL(requests.at(-1).url, origin).searchParams.getAll('ids'), [itemId, recipeId]);
  assert.deepEqual((await (await call(groceryPath, undefined, headers)).json()).items, []);
  assert.ok(requests.filter(r => r.url.startsWith('/api/households/')).every(r => r.token === 'Bearer grocery-token'));
});

test('music dropdown hands active playback to the exact selected output, not a toggle', async t => {
  const living = 'media_player.living_room';
  const whole = 'media_player.whole_house';
  const states = { [living]: 'playing', [whole]: 'playing' };
  const posts = [];
  const upstream = await start(t, createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const id = req.url.split('/').at(-1);
    if (req.url.includes('/state/')) {
      return res.end(JSON.stringify({ state: states[id] ?? 'off', media: { controls: ['media_play', 'media_pause'] } }));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    posts.push({ path: req.url, body: JSON.parse(body || '{}') });
    if (req.url.includes('/music-exclusive/')) {
      states[living] = id === living ? 'playing' : 'idle';
      states[whole] = id === whole ? 'playing' : 'idle';
      return res.end('{"accepted":true}');
    }
    res.end('{}');
  }));
  const setup = structuredClone(config);
  setup.rooms[0].cards.push({
    label: 'Music Handoff Test', kind: 'music', entity: living, wholeHouseEntity: whole,
    actions: [
      { id: 'music-handoff-toggle', label: 'Play/Pause', service: 'media_player.media_play_pause' },
      { id: 'music-handoff-other', label: 'Volume up', service: 'media_player.volume_up' },
    ],
  });
  setup.rooms[0].cards.push({
    label: 'Confirmed Music Test', kind: 'music', entity: living, wholeHouseEntity: whole,
    actions: [{ id: 'music-handoff-confirmed', label: 'Play', service: 'media_player.media_play', confirm: true }],
  });
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const auth = { cookie: 'hc_device=' + devices.redeem(devices.create('Music browser')) };
  const call = client(await start(t, createApp(setup, {
    HOME_CONTROL_PIN: '1234', HA_URL: upstream, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'ha-token',
  }, devices)));
  const dashboard = await (await call('/api/office?music=whole-house', undefined, auth)).json();
  assert.equal(dashboard.cards.find(c => c.label === 'Music Handoff Test').musicHandoff, 'music-handoff-toggle');
  assert.equal(dashboard.cards.find(c => c.label === 'Confirmed Music Test').musicHandoff, undefined);

  const path = '/api/office/actions/music-handoff-toggle';
  const toLiving = { handoffFrom: 'whole-house', musicOutput: 'living-room' };
  const toWhole = { handoffFrom: 'living-room', musicOutput: 'whole-house' };
  const response = await call(path, toLiving, auth);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { moved: true });
  assert.deepEqual(posts, [{ path: '/api/home_control/v1/music-exclusive/' + living, body: { operation: 'resume' } }]);
  assert.deepEqual(await (await call(path, toWhole, auth)).json(), { moved: true });
  assert.equal(posts.at(-1).path, '/api/home_control/v1/music-exclusive/' + whole);

  // Change the server's actual source state without waiting for the UI cache.
  states[whole] = 'idle';
  assert.deepEqual(await (await call(path, toLiving, auth)).json(), { moved: false });
  assert.equal(posts.length, 2);

  states[whole] = 'playing';
  states[living] = 'unavailable';
  assert.equal((await call(path, toLiving, auth)).status, 409);
  assert.equal(posts.length, 2);
  assert.equal((await call(path, { handoffFrom: 'whole-house', musicOutput: 'media_player.garage' }, auth)).status, 400);
  assert.equal((await call('/api/office/actions/music-handoff-other', toLiving, auth)).status, 400);
  assert.equal((await call('/api/office/actions/music-handoff-confirmed', toLiving, auth)).status, 409);
  assert.equal((await call(path, toLiving)).status, 401);
  assert.equal(posts.length, 2);
});
