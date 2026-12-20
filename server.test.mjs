import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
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
  return (path, body, headers = {}) => fetch(base + path, body && {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('demo serves dashboard, updates states, protects actions and enforces confirmation', async t => {
  const call = client(await start(t, createApp(config, { HOME_CONTROL_DEMO: '1' })));
  assert.match(await (await call('/')).text(), /Home Control/);
  assert.equal((await call('/app.js')).status, 200);
  assert.equal((await call('/style.css')).status, 200);
  const locked = await (await call('/api/office')).json();
  assert.deepEqual(locked.cards.map(card => card.label), ['Room lighting']);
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
  assert.equal((await call('/api/office/lock', {}, headers)).status, 200);
  assert.equal((await call('/api/office/actions/garage-close', { confirmed: true }, headers)).status, 403);
});

test('live mode keeps credentials and target selection on the server', async t => {
  const calls = [];
  const upstream = await start(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ path: request.url, method: request.method, auth: request.headers.authorization,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    response.setHeader('Content-Type', 'application/json');
    const data = request.url.startsWith('/api/recipes?')
      ? { items: [{ slug: 'soup', name: 'Soup' }], total_pages: 2 }
      : request.url === '/api/recipes/soup'
        ? { name: 'Soup', recipeIngredient: [{ display: 'Stock' }], recipeInstructions: [{ text: 'Simmer.' }] }
        : request.url.startsWith('/api/states/') ? { state: 'off' } : [];
    response.end(JSON.stringify(data));
  }));
  const call = client(await start(t, createApp(config, {
    HOME_CONTROL_PIN: '1234', HA_URL: upstream, HA_TOKEN: 'ha-token',
    MEALIE_URL: upstream, MEALIE_TOKEN: 'recipes-token',
  })));
  assert.equal((await call('/api/office/actions/lights-on', { entity_id: 'light.other' })).status, 200);
  assert.deepEqual(calls.shift(), {
    path: '/api/services/light/turn_on', method: 'POST', auth: 'Bearer ha-token', body: { entity_id: 'light.office' },
  });
  const state = await (await call('/api/office')).json();
  assert.equal(state.cards[0].state, 'off');
  assert.equal(calls.shift().path, '/api/states/light.office');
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
