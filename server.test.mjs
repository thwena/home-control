import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDevices } from './devices.mjs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from './server.mjs';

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
  setup.rooms[0].cards.push({ label: 'Display unlock only', actions: [
    { id: 'display-unlock-only', label: 'Unlock', service: 'script.turn_on', target: 'script.unlock_display' },
  ] });
  setup.rooms[0].cards[0].actions.find(action => action.id === 'lights-off').private = true;
  const call = client(await start(t, createApp(setup, { HOME_CONTROL_DEMO: '1' })));
  assert.match(await (await call('/')).text(), /Home Control/);
  assert.equal((await call('/app.js')).status, 200);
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

test('configured color buttons send only a validated RGB value to the fixed light', async t => {
  const calls = [];
  const remote = await start(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'POST') calls.push([request.url, JSON.parse(Buffer.concat(chunks))]);
    response.setHeader('Content-Type', 'application/json');
    response.end('{"state":"on"}');
  }));
  const devices = openDevices(':memory:');
  t.after(() => devices.close());
  const cookie = 'hc_device=' + devices.redeem(devices.create('Color browser'));
  const setup = { rooms: [{ id: 'office', name: 'Office', cards: [{
    label: 'LED strip', entity: 'light.office', actions: [
      { id: 'set-color', label: 'Apply color', service: 'light.turn_on', input: 'color' },
      { id: 'just-on', label: 'On', service: 'light.turn_on' },
    ],
  }] }] };
  const call = client(await start(t, createApp(setup, {
    HA_URL: remote, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'scoped-token',
  }, devices)));
  assert.equal((await call('/api/office/actions/set-color', { color: '#xxyyzz' }, { cookie })).status, 400);
  assert.equal((await call('/api/office/actions/set-color', { color: '#12a0FF', target: 'light.other' }, { cookie })).status, 200);
  assert.equal((await call('/api/office/actions/just-on', { color: '#12a0FF' }, { cookie })).status, 200);
  assert.deepEqual(calls, [
    ['/api/home_control/v1/light-color/light.office', { rgb_color: [18, 160, 255] }],
    ['/api/home_control/v1/action/light/turn_on/light.office', {}],
  ]);
  const room = await (await call('/api/office', undefined, { cookie })).json();
  assert.equal(room.cards[0].actions[0].input, 'color');
});
