import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { HttpError } from './http-client.mjs';

const lifetime = 15 * 60_000;
const revision = rooms => createHash('sha256').update(JSON.stringify(rooms)).digest('hex');

export function loadRooms(path, fallback, imports = [], cardImports = []) {
  let saved;
  if (path) {
    try {
      saved = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const imported = new Set(saved?.imported ?? []);
  const rooms = saved ? saved.rooms : fallback;
  for (const id of imports) {
    if (imported.has(id)) continue;
    const source = fallback.find(room => room.id === id);
    if (!source) throw Error('Room import does not exist in inventory: ' + id);
    if (saved) {
      const room = rooms.find(room => room.id === id);
      if (!room) rooms.push(source);
      else {
        if (source.recipes) room.recipes = true;
        for (const card of source.cards) {
          const existing = room.cards.find(entry => card.entity && entry.entity === card.entity &&
            (entry.module ?? 'home-assistant') === (card.module ?? 'home-assistant'));
          if (!existing) room.cards.push(card);
          else for (const action of card.actions) {
            if (!existing.actions.some(entry => entry.id === action.id ||
                (entry.service === action.service && entry.input === action.input &&
                  (entry.target ?? existing.entity) === (action.target ?? card.entity)))) existing.actions.push(action);
          }
        }
      }
    }
    imported.add(id);
  }
  for (const { id, room: roomId, action: actionId, replace_commands: replaceCommands } of cardImports) {
    if (typeof id !== 'string' || !id || typeof roomId !== 'string' || typeof actionId !== 'string') {
      throw Error('Card imports require an ID, room, and action.');
    }
    const marker = 'card:' + id;
    if (imported.has(marker)) continue;
    const source = fallback.find(room => room.id === roomId)?.cards.find(card =>
      card.actions.some(action => action.id === actionId));
    if (!source) throw Error('Card import does not exist in inventory: ' + id);
    const room = rooms.find(room => room.id === roomId);
    if (!room) continue;
    let existing;
    if (replaceCommands !== undefined) {
      if (!Array.isArray(replaceCommands) || !replaceCommands.length ||
          replaceCommands.some(command => typeof command !== 'string' || !command)) {
        throw Error('Card import replacement requires commands.');
      }
      existing = room.cards.find(card => card.kind === source.kind && card.display === source.display &&
        (card.label === source.label || card.actions.some(action => action.id === actionId)));
      if (existing && existing !== source) {
        existing.actions = existing.actions.filter(action => !replaceCommands.includes(action.command));
      }
    }
    const existingIds = new Set(room.cards.flatMap(card => card.actions.map(action => action.id)));
    const additions = source.actions.filter(action => !existingIds.has(action.id) &&
      !existing?.actions.some(entry => entry.command === action.command && entry.widget === action.widget));
    if (existing) existing.actions.push(...additions);
    else if (additions.length) room.cards.push({ ...source, actions: additions });
    imported.add(marker);
  }
  return { rooms, imported: [...imported] };
}

function saveRooms(path, rooms, imported) {
  const temp = path + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify({ rooms, imported }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function createRoomEditor({ password, path, imported, validate, getRooms, updateRooms, readBody, same, catalog, shoppingLists }) {
  if (!password) return null;
  if (password.length < 16) throw Error('Set an editor password of at least 16 characters.');
  const sessions = new Map();
  let failures = 0;
  let retryAfter = 0;
  return async (request, response, pathname, deviceId, cookie, json, deviceValid) => {
    const now = Date.now();
    const token = request.headers.cookie?.match(/(?:^|; *)hc_editor=([a-f0-9]{64})(?:;|$)/)?.[1];
    const session = sessions.get(token);
    const active = () => session?.deviceId === deviceId && session.expires > Date.now() && sessions.get(token) === session && deviceValid();
    if (pathname === '/api/editor/session' && request.method === 'POST') {
      const data = await readBody(request);
      if (!deviceValid()) throw new HttpError(401, 'Pair this browser first.');
      if (retryAfter > now) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
      if (!same(data.password, password)) {
        if (++failures >= 5) {
          failures = 0;
          retryAfter = now + 60_000;
        }
        throw new HttpError(401, 'Incorrect editor password.');
      }
      failures = 0;
      sessions.delete(token);
      for (const [key, value] of sessions) if (value.expires <= now) sessions.delete(key);
      if (sessions.size >= 128) throw new HttpError(503, 'Too many active editor sessions.');
      const key = randomBytes(32).toString('hex');
      sessions.set(key, { deviceId, expires: now + lifetime });
      response.setHeader('Set-Cookie', 'hc_editor=' + key + '; Max-Age=900; ' + cookie);
      return json(200, { authorized: true });
    }

    if (pathname === '/api/editor/session' && request.method === 'DELETE') {
      if (session?.deviceId === deviceId) sessions.delete(token);
      response.setHeader('Set-Cookie', 'hc_editor=; Max-Age=0; ' + cookie);
      return json(200, { authorized: false });
    }

    if (!active()) throw new HttpError(401, 'Sign in to the room editor.');
    if (pathname !== '/api/editor/rooms') throw new HttpError(404, 'Page not found.');
    if (request.method === 'GET') {
      let lists = [];
      let groceryError = shoppingLists ? null : 'Configure the Mealie grocery credential to choose a list.';
      if (shoppingLists) {
        try {
          lists = await shoppingLists();
          if (!lists.length) groceryError = 'No Mealie shopping lists are available.';
        } catch (error) {
          groceryError = error.status ? error.message : 'Mealie shopping lists are unavailable.';
        }
      }
      if (!active()) throw new HttpError(401, 'Sign in to the room editor.');
      const rooms = getRooms();
      return json(200, { rooms, revision: revision(rooms), catalog: { ...catalog, shoppingLists: lists, groceryError } });
    }
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const data = await readBody(request, 128 * 1024);
    if (!active()) throw new HttpError(401, 'Sign in to the room editor.');
    if (data.revision !== revision(getRooms())) throw new HttpError(409, 'Rooms changed. Reload the editor before saving.');
    try {
      validate(data.rooms);
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    if (!path) throw new HttpError(503, 'Room storage is not configured.');
    saveRooms(path, data.rooms, imported);
    updateRooms(data.rooms);
    return json(200, { revision: revision(data.rooms) });
  };
}
