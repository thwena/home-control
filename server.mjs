import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deviceLifetime, openDevices } from './devices.mjs';

import { dirname, join } from 'node:path';
import { HttpError } from './http-client.mjs';
import { createHomeAssistant, haServices } from './home-assistant.mjs';
import { createHomeDisplay, displayCommands } from './home-display.mjs';
import { createMealie, createMealieGroceries, validShoppingList } from './mealie.mjs';
import { createRoomEditor, loadRooms } from './room-editor.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/editor', ['editor.html', 'text/html']],
  ['/editor.js', ['editor.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/confirm.js', ['confirm.js', 'text/javascript']],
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

const validPin = pin => typeof pin === 'string' && /^\d{4,12}$/.test(pin);

function loadRoomPins(value) {
  const error = 'Set HOME_CONTROL_ROOM_PINS to a JSON object mapping room IDs to 4–12 digit PIN strings.';
  let pins;
  try {
    pins = JSON.parse(value || '{}');
  } catch {
    throw Error(error);
  }
  if (!pins || typeof pins !== 'object' || Array.isArray(pins)) throw Error(error);
  const entries = Object.entries(pins);
  if (entries.some(([roomId, pin]) => !slug.test(roomId) || !validPin(pin))) throw Error(error);
  return new Map(entries);
}

function validate(rooms, modules, pinForRoom) {
  if (!Array.isArray(rooms) || !rooms.length) throw Error('Configure at least one room.');
  const roomIds = new Set();
  for (const room of rooms) {
    let protectedControls = false;
    if (typeof room?.id !== 'string' || !slug.test(room.id) || !room.name
        || roomIds.has(room.id) || !Array.isArray(room.cards)) {
      throw Error('Invalid or duplicate room.');
    }
    if (room.groceryList !== undefined && !validShoppingList(room.groceryList)) {
      throw Error('Choose a valid Mealie shopping list for ' + room.id + '.');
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
    if (protectedControls && !validPin(pinForRoom(room.id))) {
      throw Error('Set HOME_CONTROL_ROOM_PINS or HOME_CONTROL_PIN for protected controls in ' + room.id + '.');
    }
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
  const roomPins = loadRoomPins(env.HOME_CONTROL_ROOM_PINS);
  const pinForRoom = roomId => demo ? '2468' : roomPins.get(roomId) ?? env.HOME_CONTROL_PIN;
  const display = createHomeDisplay(config.displays, env, demo);
  const modules = new Map([
    ['home-assistant', createHomeAssistant(env, demo)],
    ['home-display', display],
  ]);
  const validateRooms = rooms => validate(rooms, modules, pinForRoom);
  let { rooms, imported } = loadRooms(roomsFile, config.rooms, config.room_imports, config.card_imports);
  validateRooms(rooms);
  const configuredOrigin = new URL(env.HOME_CONTROL_ORIGIN ?? 'http://localhost:8080');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(configuredOrigin.hostname);
  if ((!demo || env.HOME_CONTROL_EDITOR_PASSWORD) && configuredOrigin.protocol !== 'https:' && !(local && configuredOrigin.protocol === 'http:')) {
    throw Error('Live browser pairing and the room editor require HTTPS outside loopback.');
  }
  const origin = configuredOrigin.origin;
  const mealie = createMealie(env, demo);
  const groceries = createMealieGroceries(env, demo);
  const sessions = new Map();
  const editor = createRoomEditor({
    password: env.HOME_CONTROL_EDITOR_PASSWORD,
    path: roomsFile,
    imported,
    validate: validateRooms,
    getRooms: () => rooms,
    updateRooms: updated => {
      rooms = updated;
      sessions.clear();
    },
    readBody,
    same,
    catalog: { displays: display.targets, haServices, displayCommands },
    shoppingLists: groceries && groceries.lists,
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
      const roomPath = /^\/room\/([a-z0-9][a-z0-9_-]*)(\/.*)?$/.exec(url.pathname);
      const scope = roomPath?.[1] ?? '';
      if (scope && !rooms.some(room => room.id === scope)) throw new HttpError(404, 'Room not found.');
      const pathname = scope ? roomPath[2] || '/' : url.pathname;
      const asset = scope ? (pathname === '/' ? '/' : null) : pathname;
      if (method === 'GET' && assets.has(asset)) {
        const [body, type] = assets.get(asset);
        response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        return response.end(body);
      }
      if (method === 'GET' && url.pathname === '/healthz') return json(200, { status: 'ok' });
      if (['POST', 'DELETE'].includes(method) && request.headers.origin !== origin) throw new HttpError(403, 'Invalid origin.');
      const cookie = 'Path=' + (scope ? '/room/' + scope : '/') + '; HttpOnly; SameSite=Strict'
        + (origin.startsWith('https:') ? '; Secure' : '');
      const deviceCookie = scope ? 'hc_room_device' : 'hc_device';
      const sessionCookie = scope ? 'hc_room_session' : 'hc_session';
      const cookieToken = name => request.headers.cookie
        ?.match(new RegExp('(?:^|; *)' + name + '=([a-f0-9]{64})(?:;|$)'))?.[1];
      if (!demo && method === 'POST' && pathname === '/api/pair') {
        const data = await readBody(request);
        const paired = devices?.redeem(typeof data.code === 'string' ? data.code.trim() : null, scope);
        if (!paired) throw new HttpError(401, 'Pairing code is invalid, expired, or for a different dashboard.');
        response.setHeader('Set-Cookie', deviceCookie + '=' + paired + '; Max-Age=' + deviceLifetime + '; ' + cookie);
        return json(200, { paired: true });
      }
      const deviceToken = cookieToken(deviceCookie);
      const authenticatedDevice = () => demo ? 'demo' : devices?.authenticate(deviceToken, scope);
      const deviceId = authenticatedDevice();
      if (!deviceId && pathname.startsWith('/api/')) throw new HttpError(401, 'Pair this browser first.');
      if (!scope && pathname.startsWith('/api/editor/')) {
        if (!editor) throw new HttpError(404, 'Room editor is disabled.');
        return await editor(request, response, pathname, deviceId, cookie, json,
          () => authenticatedDevice() === deviceId);
      }
      if (method === 'GET' && pathname === '/api/rooms') {
        return json(200, {
          demo, editor: !scope && Boolean(editor), scoped: Boolean(scope),
          rooms: rooms.filter(room => !scope || scope === room.id).map(({ id, name }) => ({ id, name })),
        });
      }

      const [, prefix, roomId, route, id, ...extra] = pathname.split('/');
      const room = prefix === 'api' && !extra.length && (!scope || scope === roomId)
        && rooms.find(room => room.id === roomId);
      if (!room) throw new HttpError(404, 'Page not found.');
      const pin = pinForRoom(roomId);
      const token = cookieToken(sessionCookie);
      const now = Date.now();
      const session = sessions.get(token);
      const unlocked = session?.room === roomId && session.deviceId === deviceId && session.expires > now;

      if (method === 'POST' && route === 'unlock' && !id) {
        if (!pin) throw new HttpError(403, 'PIN access is disabled.');
        const data = await readBody(request);
        if (authenticatedDevice() !== deviceId) throw new HttpError(401, 'Pair this browser first.');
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
        response.setHeader('Set-Cookie', sessionCookie + '=' + key + '; Max-Age=300; ' + cookie);
        return json(200, { unlocked: true });
      }

      if (method === 'POST' && route === 'lock' && !id) {
        sessions.delete(token);
        response.setHeader('Set-Cookie', sessionCookie + '=; Max-Age=0; ' + cookie);
        return json(200, { unlocked: false });
      }

      if (method === 'GET' && !route) {
        const wholeHouse = url.searchParams.get('music') === 'whole-house';
        const visible = room.cards.map(card => ({
          card, module: modules.get(moduleId(card)),
          stateCard: wholeHouse && moduleId(card) === 'home-assistant' && card.wholeHouseEntity
            ? { ...card, entity: card.wholeHouseEntity } : card,
        }))
          .filter(({ card, module }) => (card.actions.length || card.entity || card.display)
            && (unlocked || !requiresCardAccess(module, card)));
        const details = await Promise.all(visible.map(async ({ card, module, stateCard }) => {
          const [state, actionDetails] = await Promise.all([
            module.state(stateCard),
            Promise.all(card.actions.map(async action => {
              if (!unlocked && privateAction(module, card, action)) return {};
              if (['color', 'white'].includes(action.input)) return { white: await module.whiteFor?.(card, action) };
              if (action.input === 'brightness') return { brightness: await module.brightnessFor?.(card, action) };
              const toggleState = await module.toggleState?.(stateCard, action);
              return {
                toggleState,
                ...(toggleState && !['playing', 'not-playing'].includes(toggleState) && card.entity && (action.target ?? card.entity) === card.entity
                  ? { showsCardState: true } : {}),
              };
            })),
          ]);
          return { state, actionDetails };
        }));
        const stillUnlocked = unlocked && sessions.get(token) === session && session.expires > Date.now();
        const cards = visible.flatMap(({ card, module, stateCard }, index) => {
          if (!stillUnlocked && requiresCardAccess(module, card)) return [];
          const { state, actionDetails } = details[index];
          const handoff = !demo && card.kind === 'music' && card.wholeHouseEntity && moduleId(card) === 'home-assistant'
            ? card.actions.find(action => ['media_player.media_play', 'media_player.media_play_pause'].includes(action.service)
                && !action.confirm && !module.sensitive(action) && (stillUnlocked || !privateAction(module, card, action)))
            : undefined;
          return [{
            label: card.label,
            kind: card.kind ?? 'device',
            state: typeof state === 'object' && state !== null ? state.state ?? 'unknown' : state,
            ...(state?.stateError ? { stateError: state.stateError } : {}),
            ...(moduleId(card) === 'home-assistant' && card.kind === 'music' && !demo
              ? { musicLibrary: room.cards.indexOf(card), musicBrowsePosition: card.musicBrowsePosition } : {}),
            ...(card.kind === 'music' && state?.media ? {
              media: Object.fromEntries(Object.entries(state.media).filter(([key]) => key !== 'group_members')),
            } : {}),
            ...(moduleId(card) === 'home-assistant' && card.wholeHouseEntity
              ? { musicOutput: stateCard === card ? 'living-room' : 'whole-house' } : {}),
            ...(handoff ? { musicHandoff: handoff.id } : {}),
            ...(state?.temperature ? { temperature: state.temperature } : {}),
            actions: card.actions.flatMap((action, i) =>
              (stillUnlocked || !privateAction(module, card, action))
              && module.actionAvailable?.(stateCard, action, state) !== false ? [{
                id: action.id, label: action.label,
                confirm: Boolean(action.confirm || module.sensitive(action)),
                ...(moduleId(card) === 'home-assistant' && action.input ? { input: action.input } : {}),
                ...(moduleId(card) === 'home-display' && ['camera.show', 'camera.hide'].includes(action.command)
                  ? { cameraPicker: true } : {}),
                ...actionDetails[i],
              }] : []),
          }];
        });
        return json(200, {
          unlocked: stillUnlocked,
          expires: stillUnlocked ? session.expires : null,
          protected: Boolean(pin && room.cards.some(card =>
            privateCard(modules.get(moduleId(card)), card) ||
            card.actions.some(action => privateAction(modules.get(moduleId(card)), card, action)))),
          recipes: Boolean(room.recipes && mealie),
          groceries: Boolean(room.groceryList && groceries),
          cards,
        });
      }

      if (method === 'POST' && route === 'music-library' && /^[0-9]+$/.test(id ?? '') && !demo) {
        const card = room.cards[Number(id)];
        if (card?.kind !== 'music' || moduleId(card) !== 'home-assistant') {
          throw new HttpError(404, 'Music card not found.');
        }
        const data = await readBody(request);
        if (authenticatedDevice() !== deviceId) throw new HttpError(401, 'Pair this browser first.');
        if (!rooms.includes(room)) throw new HttpError(409, 'Room configuration changed. Refresh the dashboard.');
        const module = modules.get('home-assistant');
        if (requiresCardAccess(module, card) && (!unlocked || sessions.get(token) !== session || session.expires <= Date.now())) {
          throw new HttpError(403, 'Unlock this room first.');
        }
        if (data.operation !== 'browse' && data.operation !== 'play') throw new HttpError(400, 'Unknown music operation.');
        const target = data.output === 'whole-house' ? card.wholeHouseEntity : card.entity;
        if (!target || !['living-room', 'whole-house'].includes(data.output)) throw new HttpError(400, 'Choose a configured playback output.');
        if (data.operation === 'play' && (typeof data.uri !== 'string' || data.uri.length > 180)) {
          throw new HttpError(400, 'Choose an item from the music library.');
        }
        const other = data.output === 'whole-house' ? card.entity : card.wholeHouseEntity;
        return json(200, await module.library(target, data, other, data.output === 'whole-house'));
      }

      if (method === 'POST' && route === 'actions' && id) {
        const card = room.cards.find(card => card.actions.some(action => action.id === id));
        if (!card) throw new HttpError(404, 'Control not found.');
        const action = card.actions.find(action => action.id === id);
        const data = await readBody(request);
        if (authenticatedDevice() !== deviceId) throw new HttpError(401, 'Pair this browser first.');
        if (!rooms.includes(room)) throw new HttpError(409, 'Room configuration changed. Refresh the dashboard.');
        const module = modules.get(moduleId(card));
        const restricted = privateAction(module, card, action);
        if (restricted && (!unlocked || sessions.get(token) !== session || session.expires <= Date.now())) {
          throw new HttpError(403, 'Unlock this room first.');
        }
        if ((action.confirm || module.sensitive(action)) && data.confirmed !== true) {
          throw new HttpError(409, 'Confirm this action first.');
        }
        if (Object.hasOwn(data, 'handoffFrom')) {
          if (demo || moduleId(card) !== 'home-assistant' || card.kind !== 'music' || !card.wholeHouseEntity
              || !['media_player.media_play', 'media_player.media_play_pause'].includes(action.service)
              || !['living-room', 'whole-house'].includes(data.handoffFrom)
              || !['living-room', 'whole-house'].includes(data.musicOutput)
              || data.handoffFrom === data.musicOutput) {
            throw new HttpError(400, 'Choose two different configured playback outputs.');
          }
          const source = data.handoffFrom === 'whole-house' ? card.wholeHouseEntity : card.entity;
          const target = data.musicOutput === 'whole-house' ? card.wholeHouseEntity : card.entity;
          return json(200, await module.handoff(source, target, data.musicOutput === 'whole-house'));
        }
        if (data.musicOutput === 'whole-house') {
          if (moduleId(card) !== 'home-assistant' || !card.wholeHouseEntity) {
            throw new HttpError(400, 'Whole house playback is unavailable on this card.');
          }
          await module.execute({ ...card, entity: card.wholeHouseEntity }, { ...action, preRoll: false }, data, card.entity);
        } else {
          await module.execute(card, action, data, card.kind === 'music' ? card.wholeHouseEntity : undefined);
        }
        return json(200, { accepted: true });
      }

      if (route === 'groceries' && room.groceryList && groceries) {
        const listId = room.groceryList;
        if (method === 'GET' && !id) return json(200, await groceries.read(listId));
        if (method === 'POST') {
          const data = await readBody(request);
          const authorize = () => {
            if (authenticatedDevice() !== deviceId) throw new HttpError(401, 'Pair this browser first.');
            if (!rooms.includes(room)) throw new HttpError(409, 'Room configuration changed. Refresh the dashboard.');
          };
          authorize();
          if (!id) await groceries.add(listId, data.note);
          else if (id === 'clear') {
            if (data.confirmed !== true) throw new HttpError(409, 'Confirm clearing the grocery list first.');
            await groceries.clear(listId, authorize);
          } else if (id === 'check') await groceries.check(listId, data.itemId, data.checked, authorize);
          else if (id === 'recipe' && room.recipes && mealie && typeof data.slug === 'string' && data.slug) {
            const recipe = await mealie(data.slug, url.searchParams);
            authorize();
            await groceries.addRecipe(listId, recipe.id);
          } else throw new HttpError(404, 'Grocery action not found.');
          return json(200, { accepted: true });
        }
      }

      if (method === 'GET' && route === 'recipes' && room.recipes && mealie) {
        return json(200, await mealie(id, url.searchParams));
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
