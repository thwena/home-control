import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const codeLifetime = 10 * 60_000;
export const deviceLifetime = 365 * 24 * 60 * 60;
const hash = (token, scope) => createHash('sha256').update(scope ? 'room:' + scope + ':' + token : token).digest('hex');

export function openDevices(path) {
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS pairing (hash TEXT PRIMARY KEY, label TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS device (
      id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);
  // Old enrollments already had master access. Preserve them during upgrade.
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['pairing', 'device']) {
      if (!db.prepare('PRAGMA table_info(' + table + ')').all().some(column => column.name === 'scope')) {
        db.exec("ALTER TABLE " + table + " ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  return {
    create(label, scope = '') {
      if (scope && !/^[a-z0-9][a-z0-9_-]*$/.test(scope)) throw Error('Provide a valid room ID.');
      if (!label?.trim() || label.length > 80) throw Error('Provide a device name, up to 80 characters.');
      const code = randomBytes(12).toString('hex');
      const now = Date.now();
      db.prepare('DELETE FROM pairing WHERE expires <= ?').run(now);
      db.prepare('INSERT INTO pairing (hash, label, expires, scope) VALUES (?, ?, ?, ?)').run(hash(code, scope), label.trim(), now + codeLifetime, scope);
      return code;
    },
    redeem(code, scope = '') {
      if (typeof code !== 'string' || !/^[a-f0-9]{24}$/i.test(code)) return null;
      const token = randomBytes(32).toString('hex');
      const id = randomBytes(8).toString('hex');
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const pair = db.prepare('DELETE FROM pairing WHERE hash = ? AND expires > ? AND scope = ? RETURNING label')
          .get(hash(code.toLowerCase(), scope), now, scope);
        if (pair) db.prepare('INSERT INTO device (id, hash, label, expires, scope) VALUES (?, ?, ?, ?, ?)').run(id, hash(token, scope), pair.label, now + deviceLifetime * 1000, scope);
        db.exec('COMMIT');
        return pair ? token : null;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    authenticate(token, scope = '') {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
      return db.prepare('SELECT id FROM device WHERE hash = ? AND expires > ? AND scope = ?').get(hash(token, scope), Date.now(), scope)?.id;
    },
    list() {
      return db.prepare('SELECT id, label, scope, expires FROM device WHERE expires > ? ORDER BY label, id').all(Date.now());
    },
    revoke(id) {
      return db.prepare('DELETE FROM device WHERE id = ?').run(id).changes === 1;
    },
    close() {
      db.close();
    },
  };
}

if (import.meta.main) {
  try {
    const [command, argument, option, room, ...extra] = process.argv.slice(2);
    const devices = openDevices(process.env.HOME_CONTROL_DEVICE_DB ?? 'devices.sqlite');
    try {
      switch (command) {
        case 'pair':
          if (extra.length || (option !== undefined && (option !== '--room' || !room))) {
            throw Error('Usage: node devices.mjs pair "Device name" [--room ROOM_ID]');
          }
          console.log(devices.create(argument, room ?? ''));
          break;
        case 'list': console.table(devices.list().map(device => ({
          ...device, scope: device.scope ? '/room/' + device.scope : 'master', expires: new Date(device.expires).toISOString(),
        }))); break;
        case 'revoke':
          if (!devices.revoke(argument ?? '')) throw Error('Unknown device ID.');
          console.log('Device revoked.');
          break;
        default: throw Error('Usage: node devices.mjs pair "Device name" [--room ROOM_ID] | list | revoke DEVICE_ID');
      }
    } finally {
      devices.close();
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
