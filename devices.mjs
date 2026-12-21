import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const codeLifetime = 10 * 60_000;
export const deviceLifetime = 365 * 24 * 60 * 60;
const hash = token => createHash('sha256').update(token).digest('hex');

export function openDevices(path) {
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS pairing (hash TEXT PRIMARY KEY, label TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS device (
      id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);
  return {
    create(label) {
      if (!label?.trim() || label.length > 80) throw Error('Provide a device name, up to 80 characters.');
      const code = randomBytes(12).toString('hex');
      const now = Date.now();
      db.prepare('DELETE FROM pairing WHERE expires <= ?').run(now);
      db.prepare('INSERT INTO pairing VALUES (?, ?, ?)').run(hash(code), label.trim(), now + codeLifetime);
      return code;
    },
    redeem(code) {
      if (typeof code !== 'string' || !/^[a-f0-9]{24}$/i.test(code)) return null;
      const token = randomBytes(32).toString('hex');
      const id = randomBytes(8).toString('hex');
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const pair = db.prepare('DELETE FROM pairing WHERE hash = ? AND expires > ? RETURNING label')
          .get(hash(code.toLowerCase()), now);
        if (pair) db.prepare('INSERT INTO device VALUES (?, ?, ?, ?)').run(id, hash(token), pair.label, now + deviceLifetime * 1000);
        db.exec('COMMIT');
        return pair ? token : null;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    authenticate(token) {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
      return db.prepare('SELECT id FROM device WHERE hash = ? AND expires > ?').get(hash(token), Date.now())?.id;
    },
    list() {
      return db.prepare('SELECT id, label, expires FROM device WHERE expires > ? ORDER BY label, id').all(Date.now());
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
    const [command, argument] = process.argv.slice(2);
    const devices = openDevices(process.env.HOME_CONTROL_DEVICE_DB ?? 'devices.sqlite');
    try {
      switch (command) {
        case 'pair': console.log(devices.create(argument)); break;
        case 'list': console.table(devices.list().map(device => ({
          ...device, expires: new Date(device.expires).toISOString(),
        }))); break;
        case 'revoke':
          if (!devices.revoke(argument ?? '')) throw Error('Unknown device ID.');
          console.log('Device revoked.');
          break;
        default: throw Error('Usage: node devices.mjs pair "Device name" | list | revoke DEVICE_ID');
      }
    } finally {
      devices.close();
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
