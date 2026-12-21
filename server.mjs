import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deviceLifetime, openDevices } from './devices.mjs';

const demos = new Map([
  ['light.office', 'off'], ['light.kitchen', 'on'], ['media_player.kitchen', 'paused'],
  ['cover.garage', 'closed'], ['lock.front_door', 'locked'],
]);
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
].map(([path, [file, type]]) => [path, [readFileSync(new URL('public/' + file, import.meta.url)), type]]));

const slug = /^[a-z0-9][a-z0-9_-]*$/;
const entity = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const services = new Set([
  'light.turn_on', 'light.turn_off', 'switch.turn_on', 'switch.turn_off',
  'media_player.media_play', 'media_player.media_pause',
  'media_player.volume_up', 'media_player.volume_down',
  'cover.open_cover', 'cover.close_cover', 'lock.lock', 'lock.unlock',
  'script.turn_on',
]);
const sensitive = /^(cover|lock|script)\./;
const sessionDuration = 5 * 60_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validate(config, pin, demo) {
  if (!Array.isArray(config.rooms) || !config.rooms.length) throw Error('Configure at least one room.');
  const roomIds = new Set();
  for (const room of config.rooms) {
    if (!slug.test(room.id) || !room.name || roomIds.has(room.id) || !Array.isArray(room.cards)) {
      throw Error('Invalid or duplicate room.');
    }
    roomIds.add(room.id);
    const actionIds = new Set();
    for (const card of room.cards) {
      if (!card.label || (card.entity && !entity.test(card.entity)) || !Array.isArray(card.actions)) {
        throw Error('Invalid card in ' + room.id);
      }
      if ((card.private || sensitive.test(card.entity ?? '')) && !demo && !/^\d{4,12}$/.test(pin ?? '')) {
        throw Error('Set HOME_CONTROL_PIN for protected controls.');
      }
      for (const action of card.actions) {
        if (!slug.test(action.id) || !action.label || actionIds.has(action.id)
           || !services.has(action.service) || !entity.test(action.target ?? card.entity ?? '')
           || !(action.target ?? card.entity).startsWith(action.service.split('.')[0] + '.')) {
          throw Error('Invalid or duplicate action in ' + room.id);
        }
        actionIds.add(action.id);
        if ((action.private || sensitive.test(action.service)) && !demo && !/^\d{4,12}$/.test(pin ?? '')) {
          throw Error('Set HOME_CONTROL_PIN for protected controls.');
        }
      }
    }
  }
}

function upstream(base, token, label, credentialHeader = 'Authorization') {
  if (!base || !token) return null;
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('Invalid ' + label + ' URL');
  }
  return async (path, body) => {
    try {
      const response = await fetch(url.href.replace(/\/$/, '') + path, {
        method: body ? 'POST' : 'GET',
        headers: { [credentialHeader]: token, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 403 && credentialHeader === 'X-Home-Control-Token') {
          throw new HttpError(403, 'Home Control Permissions does not allow this entity or action.');
        }
        throw Error(String(response.status));
      }
      return await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.warn(label + ' request failed:', error.message);
      throw new HttpError(502, label + ' is unavailable.');
    }
  };
}

async function readBody(request) {
  if (request.headers['content-type'] !== 'application/json') throw new HttpError(415, 'Expected JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) throw new HttpError(413, 'Request too large.');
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

function privateCard(card) {
  return card.private || sensitive.test(card.entity ?? '');
}

function privateAction(card, action) {
  return privateCard(card) || action.private || sensitive.test(action.service);
}

export function createApp(config, env = process.env, devices) {
  const demo = env.HOME_CONTROL_DEMO === '1';
  const pin = demo ? '2468' : env.HOME_CONTROL_PIN;
  validate(config, pin, demo);
  const configuredOrigin = new URL(env.HOME_CONTROL_ORIGIN ?? 'http://localhost:8080');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(configuredOrigin.hostname);
  if (!demo && configuredOrigin.protocol !== 'https:' && !(local && configuredOrigin.protocol === 'http:')) {
    throw Error('Live browser pairing requires HTTPS outside loopback.');
  }
  const origin = configuredOrigin.origin;
  const ha = demo ? null : upstream(env.HA_URL, env.HOME_CONTROL_HA_INTEGRATION_TOKEN, 'Home Control Permissions', 'X-Home-Control-Token');
  const mealie = demo ? null : upstream(env.MEALIE_URL, env.MEALIE_TOKEN && 'Bearer ' + env.MEALIE_TOKEN, 'Mealie');
  const sessions = new Map();
  const demoStates = new Map(demos);
  const stateRequests = new Map();
  let failures = 0;
  let retryAfter = 0;

  async function state(id) {
    if (demo) return demoStates.get(id) ?? 'ready';
    if (!ha) return 'unavailable';
    const cached = stateRequests.get(id);
    if (cached && Date.now() < cached.expires) return cached.result;
    const result = ha('/api/home_control/v1/state/' + id).then(data => data.state ?? 'unknown').catch(() => 'unavailable');
    stateRequests.set(id, { expires: Date.now() + 2000, result });
    return result;
  }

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
      if (method === 'POST' && request.headers.origin !== origin) throw new HttpError(403, 'Invalid origin.');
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
      if (method === 'GET' && url.pathname === '/api/rooms') {
        return json(200, { demo, rooms: config.rooms.map(({ id, name }) => ({ id, name })) });
      }

      const [, prefix, roomId, route, id, ...extra] = url.pathname.split('/');
      const room = prefix === 'api' && !extra.length && config.rooms.find(room => room.id === roomId);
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
        const cards = await Promise.all(room.cards
          .filter(card => unlocked === Boolean(privateCard(card)) ||
            (unlocked && card.actions.some(action => privateAction(card, action))))
          .map(async card => ({
            label: card.label,
            kind: card.kind ?? 'device',
            state: card.entity ? await state(card.entity) : null,
            actions: card.actions.filter(action => unlocked === Boolean(privateAction(card, action)))
              .map(action => ({
                id: action.id, label: action.label,
                confirm: Boolean(action.confirm || sensitive.test(action.service)),
              })),
          })));
        const stillUnlocked = unlocked && sessions.get(token) === session && session.expires > Date.now();
        return json(200, {
          unlocked: stillUnlocked,
          expires: stillUnlocked ? session.expires : null,
          protected: Boolean(pin && room.cards.some(card =>
            privateCard(card) || card.actions.some(action => privateAction(card, action)))),
          recipes: Boolean(!unlocked && room.recipes && (mealie || demo)),
          cards: unlocked && !stillUnlocked ? [] : cards,
        });
      }

      if (method === 'POST' && route === 'actions' && id) {
        const card = room.cards.find(card => card.actions.some(action => action.id === id));
        if (!card) throw new HttpError(404, 'Control not found.');
        const action = card.actions.find(action => action.id === id);
        const data = await readBody(request);
        if (!demo && !devices.authenticate(deviceToken)) throw new HttpError(401, 'Pair this browser first.');
        const restricted = privateAction(card, action);
        if (restricted && (!unlocked || sessions.get(token) !== session || session.expires <= Date.now())) {
          throw new HttpError(403, 'Unlock this room first.');
        }
        if ((action.confirm || sensitive.test(action.service)) && data.confirmed !== true) {
          throw new HttpError(409, 'Confirm this action first.');
        }
        const target = action.target ?? card.entity;
        const [domain, service] = action.service.split('.');
        if (demo && action.demoState) demoStates.set(target, action.demoState);
        if (!demo) {
          if (!ha) throw new HttpError(503, 'Home Control Permissions is not configured.');
          await ha('/api/home_control/v1/action/' + domain + '/' + service + '/' + target, {});
          stateRequests.delete(target);
          if (card.entity) stateRequests.delete(card.entity);
        }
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
  createApp(config, process.env, devices).listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? '127.0.0.1', () => {
    console.log('Home Control listening on port ' + (process.env.PORT ?? 8080));
  });
}
