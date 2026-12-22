import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deviceLifetime, openDevices } from './devices.mjs';

import { dirname, join } from 'node:path';
import { HttpError, upstream } from './http-client.mjs';
import { createHomeAssistant, haServices } from './home-assistant.mjs';
import { createHomeDisplay, displayCommands } from './home-display.mjs';
import { createRoomEditor, loadRooms } from './room-editor.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/editor', ['editor.html', 'text/html']],
  ['/editor.js', ['editor.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
].map(([path, [file, type]]) => [path, [readFileSync(new URL('public/' + file, import.meta.url)), type]]));

const slug = /^[a-z0-9][a-z0-9_-]*$/;
const sessionDuration = 5 * 60_000;

function moduleId(card) {
  return card.module ?? 'home-assistant';
}

function privateCard(module, card) {
  return card.private || module.privateCard(card);
}

function privateAction(module, card, action) {
  return privateCard(module, card) || action.private || module.sensitive(action);
}

function requiresCardAccess(module, card) {
  return privateCard(module, card) || (card.actions.length > 0 &&
    card.actions.every(action => privateAction(module, card, action)));
}

function validate(rooms, modules, pin, demo) {
  if (!Array.isArray(rooms) || !rooms.length) throw Error('Configure at least one room.');
  const roomIds = new Set();
  let protectedControls = false;
  for (const room of rooms) {
    if (typeof room?.id !== 'string' || !slug.test(room.id) || !room.name
        || roomIds.has(room.id) || !Array.isArray(room.cards)) {
      throw Error('Invalid or duplicate room.');
    }
    roomIds.add(room.id);
    const actionIds = new Set();
    for (const card of room.cards) {
      const module = card && modules.get(moduleId(card));
      if (!module || !card.label || !Array.isArray(card.actions) || !module.validCard(card)) {
        throw Error('Invalid card in ' + room.id + ': ' + (card?.label ?? '(unnamed)'));
      }
      protectedControls ||= Boolean(privateCard(module, card));
      for (const action of card.actions) {
        if (typeof action?.id !== 'string' || !slug.test(action.id) || !action.label
            || actionIds.has(action.id) || !module.validAction(card, action)) {
          throw Error('Invalid or duplicate action in ' + room.id + ': ' + (action?.id ?? '(unnamed)'));
        }
        actionIds.add(action.id);
        protectedControls ||= Boolean(privateAction(module, card, action));
      }
    }
  }
  if (protectedControls && !demo && !/^\d{4,12}$/.test(pin ?? '')) {
    throw Error('Set HOME_CONTROL_PIN for protected controls.');
  }
}

export function roomStoragePath(env = process.env) {
  const directory = dirname(env.HOME_CONTROL_DEVICE_DB ?? 'devices.sqlite');
  return join(directory, env.HOME_CONTROL_DEMO === '1' ? 'rooms.demo.json' : 'rooms.json');
}

async function readBody(request, limit = 4096) {
  if (request.headers['content-type'] !== 'application/json') throw new HttpError(415, 'Expected JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
    return data;
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

function same(a, b) {
  return typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b)
    && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createApp(config, env = process.env, devices, { roomsFile } = {}) {
  const demo = env.HOME_CONTROL_DEMO === '1';
  const pin = demo ? '2468' : env.HOME_CONTROL_PIN;
  const display = createHomeDisplay(config.displays, env, demo);
  const modules = new Map([
    ['home-assistant', createHomeAssistant(env, demo)],
    ['home-display', display],
  ]);
  const validateRooms = rooms => validate(rooms, modules, pin, demo);
  let rooms = loadRooms(roomsFile, config.rooms);
  validateRooms(rooms);
  const configuredOrigin = new URL(env.HOME_CONTROL_ORIGIN ?? 'http://localhost:8080');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(configuredOrigin.hostname);
  if ((!demo || env.HOME_CONTROL_EDITOR_PASSWORD) && configuredOrigin.protocol !== 'https:' && !(local && configuredOrigin.protocol === 'http:')) {
    throw Error('Live browser pairing and the room editor require HTTPS outside loopback.');
  }
  const origin = configuredOrigin.origin;
  const mealie = demo ? null : upstream(env.MEALIE_URL, env.MEALIE_TOKEN && 'Bearer ' + env.MEALIE_TOKEN, 'Mealie');
  const sessions = new Map();
  const editor = createRoomEditor({
    password: env.HOME_CONTROL_EDITOR_PASSWORD,
    path: roomsFile,
    validate: validateRooms,
    getRooms: () => rooms,
    updateRooms: updated => {
      rooms = updated;
      sessions.clear();
    },
    readBody,
    same,
    catalog: { displays: display.targets, haServices, displayCommands },
  });
  let failures = 0;
  let retryAfter = 0;

  return createServer({ requestTimeout: 15_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const json = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(data));
    };

    try {
      const url = new URL(request.url, origin);
      const method = request.method;
      if (method === 'GET' && assets.has(url.pathname)) {
        const [body, type] = assets.get(url.pathname);
        response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        return response.end(body);
      }
      if (method === 'GET' && url.pathname === '/healthz') return json(200, { status: 'ok' });
      if (['POST', 'DELETE'].includes(method) && request.headers.origin !== origin) throw new HttpError(403, 'Invalid origin.');
      const cookie = 'Path=/; HttpOnly; SameSite=Strict' + (origin.startsWith('https:') ? '; Secure' : '');
      if (!demo && method === 'POST' && url.pathname === '/api/pair') {
        const data = await readBody(request);
        const paired = devices?.redeem(typeof data.code === 'string' ? data.code.trim() : null);
        if (!paired) throw new HttpError(401, 'Pairing code is invalid or expired.');
        response.setHeader('Set-Cookie', 'hc_device=' + paired + '; Max-Age=' + deviceLifetime + '; ' + cookie);
        return json(200, { paired: true });
      }
      const deviceToken = request.headers.cookie?.match(/(?:^|; *)hc_device=([a-f0-9]{64})(?:;|$)/)?.[1];
      const deviceId = demo ? 'demo' : devices?.authenticate(deviceToken);
      if (!deviceId && url.pathname.startsWith('/api/')) throw new HttpError(401, 'Pair this browser first.');
      if (url.pathname.startsWith('/api/editor/')) {
        if (!editor) throw new HttpError(404, 'Room editor is disabled.');
        return await editor(request, response, url.pathname, deviceId, cookie, json,
          () => demo || devices?.authenticate(deviceToken) === deviceId);
      }
      if (method === 'GET' && url.pathname === '/api/rooms') {
        return json(200, { demo, editor: Boolean(editor), rooms: rooms.map(({ id, name }) => ({ id, name })) });
      }

      const [, prefix, roomId, route, id, ...extra] = url.pathname.split('/');
      const room = prefix === 'api' && !extra.length && rooms.find(room => room.id === roomId);
      if (!room) throw new HttpError(404, 'Page not found.');
      const token = request.headers.cookie?.match(/(?:^|; *)hc_session=([a-f0-9]{64})(?:;|$)/)?.[1];
      const now = Date.now();
      const session = sessions.get(token);
      const unlocked = session?.room === roomId && session.deviceId === deviceId && session.expires > now;

      if (method === 'POST' && route === 'unlock' && !id) {
        if (!pin) throw new HttpError(403, 'PIN access is disabled.');
        const data = await readBody(request);
        if (retryAfter > now) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
        if (!same(data.pin, pin)) {
          if (++failures >= 5) {
            failures = 0;
            retryAfter = now + 60_000;
          }
          throw new HttpError(401, 'Incorrect PIN.');
        }
        failures = 0;
        sessions.delete(token);
        for (const [key, value] of sessions) if (value.expires <= now) sessions.delete(key);
        if (sessions.size >= 256) throw new HttpError(503, 'Too many active sessions.');
        const key = randomBytes(32).toString('hex');
        sessions.set(key, { room: roomId, deviceId, expires: now + sessionDuration });
        response.setHeader('Set-Cookie', 'hc_session=' + key + '; Max-Age=300; ' + cookie);
        return json(200, { unlocked: true });
      }

      if (method === 'POST' && route === 'lock' && !id) {
        sessions.delete(token);
        response.setHeader('Set-Cookie', 'hc_session=; Max-Age=0; ' + cookie);
        return json(200, { unlocked: false });
      }

      if (method === 'GET' && !route) {
        const visible = room.cards.map(card => ({ card, module: modules.get(moduleId(card)) }))
          .filter(({ card, module }) => unlocked || !requiresCardAccess(module, card));
        const states = await Promise.all(visible.map(({ card, module }) => module.state(card)));
        const stillUnlocked = unlocked && sessions.get(token) === session && session.expires > Date.now();
        const cards = visible.flatMap(({ card, module }, index) => {
          if (!stillUnlocked && requiresCardAccess(module, card)) return [];
          return [{
            label: card.label,
            kind: card.kind ?? 'device',
            state: states[index],
            actions: card.actions.filter(action => stillUnlocked || !privateAction(module, card, action))
              .map(action => ({
                id: action.id, label: action.label,
                confirm: Boolean(action.confirm || module.sensitive(action)),
              })),
          }];
        });
        return json(200, {
          unlocked: stillUnlocked,
          expires: stillUnlocked ? session.expires : null,
          protected: Boolean(pin && room.cards.some(card =>
            privateCard(modules.get(moduleId(card)), card) ||
            card.actions.some(action => privateAction(modules.get(moduleId(card)), card, action)))),
          recipes: Boolean(room.recipes && (mealie || demo)),
          cards,
        });
      }

      if (method === 'POST' && route === 'actions' && id) {
        const card = room.cards.find(card => card.actions.some(action => action.id === id));
        if (!card) throw new HttpError(404, 'Control not found.');
        const action = card.actions.find(action => action.id === id);
        const data = await readBody(request);
        if (!demo && !devices.authenticate(deviceToken)) throw new HttpError(401, 'Pair this browser first.');
        if (!rooms.includes(room)) throw new HttpError(409, 'Room configuration changed. Refresh the dashboard.');
        const module = modules.get(moduleId(card));
        const restricted = privateAction(module, card, action);
        if (restricted && (!unlocked || sessions.get(token) !== session || session.expires <= Date.now())) {
          throw new HttpError(403, 'Unlock this room first.');
        }
        if ((action.confirm || module.sensitive(action)) && data.confirmed !== true) {
          throw new HttpError(409, 'Confirm this action first.');
        }
        await module.execute(card, action);
        return json(200, { accepted: true });
      }

      if (method === 'GET' && route === 'recipes' && room.recipes && (demo || mealie)) {
        if (!id) {
          const page = Number(url.searchParams.get('page') ?? 1);
          if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new HttpError(400, 'Invalid page.');
          const query = (url.searchParams.get('q') ?? '').slice(0, 100);
          const params = new URLSearchParams({ page: String(page), perPage: '20', search: query });
          const data = demo
            ? { items: 'tomato toast'.includes(query.toLowerCase()) ? [{ slug: 'tomato-toast', name: 'Tomato Toast' }] : [], total_pages: 1 }
            : await mealie('/api/recipes?' + params);
          return json(200, {
            items: (data.items ?? []).filter(recipe => slug.test(recipe.slug))
              .map(({ slug, name }) => ({ slug, name })),
            more: page < data.total_pages,
          });
        }
        if (!slug.test(id)) throw new HttpError(404, 'Recipe not found.');
        if (demo && id !== 'tomato-toast') throw new HttpError(404, 'Recipe not found.');
        const recipe = demo ? {
          name: 'Tomato Toast',
          description: 'A quick lunch.',
          recipeIngredient: [{ display: 'Bread, tomatoes, olive oil and salt' }],
          recipeInstructions: [{ text: 'Toast the bread. Add sliced tomato, oil and salt.' }],
        } : await mealie('/api/recipes/' + id);
        return json(200, {
          name: recipe.name, description: recipe.description,
          ingredients: (recipe.recipeIngredient ?? []).map(item => item.display || item.note).filter(Boolean),
          steps: (recipe.recipeInstructions ?? []).map(item => item.text).filter(Boolean),
        });
      }

      throw new HttpError(404, 'Page not found.');
    } catch (error) {
      if (!error.status) console.error(error);
      if (!response.headersSent) json(error.status ?? 500, { error: error.status ? error.message : 'Server error.' });
    }
  });
}

if (process.argv[1] && new URL('file:', import.meta.url).protocol === 'file:' && import.meta.main) {
  const demo = process.env.HOME_CONTROL_DEMO === '1';
  const path = process.env.HOME_CONTROL_CONFIG ?? (demo ? new URL('config.example.json', import.meta.url) : 'config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const devices = demo ? null : openDevices(process.env.HOME_CONTROL_DEVICE_DB ?? 'devices.sqlite');
  createApp(config, process.env, devices, { roomsFile: roomStoragePath() }).listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? '127.0.0.1', () => {
    console.log('Home Control listening on port ' + (process.env.PORT ?? 8080));
  });
}
