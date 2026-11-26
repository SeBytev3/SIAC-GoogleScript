'use strict';

const { createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyWindowsProfileRoot } = require('./evidence-windows-acl.cjs');

const PROJECT = path.resolve(__dirname, '..');
const DB_NAME = 'journal.sqlite';
const SQLITE_FILES = [DB_NAME, `${DB_NAME}-journal`, `${DB_NAME}-wal`, `${DB_NAME}-shm`];
const HEX = /^[a-f0-9]{64}$/;
const WINDOWS = process.platform === 'win32';

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function checkExternal(directory) {
  const project = fs.realpathSync(PROJECT);
  if (inside(project, directory) || inside(directory, project)) {
    throw new Error('El perfil local requiere una ruta privada y externa al proyecto.');
  }
}

function privatePosixOwner(stat) {
  return (stat.mode & 0o077) === 0 && stat.uid === process.getuid();
}

function openProfile(configured) {
  if (typeof configured !== 'string' || !path.isAbsolute(configured)) {
    throw new Error('El perfil local requiere una ruta absoluta.');
  }
  const resolved = path.resolve(configured);
  checkExternal(resolved);
  const directory = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
  checkExternal(directory);
  function canonical(stat) {
    return stat?.isDirectory() && path.relative(directory, fs.realpathSync(directory)) === '';
  }
  const invalid = () => new Error('El perfil local requiere un directorio privado y canónico.');
  if (WINDOWS) {
    const before = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (before && !canonical(before)) throw invalid();
    try {
      // Creation uses a protected, inheritable DACL, not mkdir's parent ACL.
      // The same verifier checks the existing DB (which contains the secret)
      // and any rollback/WAL files before SQLite can open or recover them.
      verifyWindowsProfileRoot(directory, { create: !before, files: SQLITE_FILES });
    } catch {
      throw new Error('El perfil local requiere una ACL privada de Windows.');
    }
    const stat = fs.lstatSync(directory);
    if (!canonical(stat) || (before && (stat.dev !== before.dev || stat.ino !== before.ino))) throw invalid();
  } else {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(directory);
    if (!canonical(stat) || !privatePosixOwner(stat)) throw invalid();
  }
  return directory;
}

function sign(secret, ordinal, previous, body) {
  return createHmac('sha256', secret).update(JSON.stringify(['siac3-journal-1', ordinal, previous, body])).digest('hex');
}

function damaged() {
  return new Error('No se pudo verificar la integridad del diario local.');
}

function sqliteFile(filename) {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || (!WINDOWS && !privatePosixOwner(stat)))) throw damaged();
  return stat;
}

// Let domain work stage at most one event. Append does not mutate the journal
// before the entire synchronous callback has completed successfully.
function collect(work, events) {
  let closed = false;
  let repeated = false;
  let body;
  try {
    const result = work(events, event => {
      if (closed) throw new Error('Transacción local cerrada.');
      if (body !== undefined) {
        repeated = true;
        throw new Error('Solo se permite un evento por transacción local.');
      }
      body = JSON.stringify(event);
      if (typeof body !== 'string' || !JSON.parse(body) || body[0] !== '{') throw damaged();
    });
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new Error('La transacción local debe ser síncrona.');
    }
    if (repeated) throw new Error('Solo se permite un evento por transacción local.');
    return { result, body };
  } finally {
    closed = true;
  }
}

function createMemoryJournal() {
  const bodies = [];
  return {
    secret: randomBytes(32),
    watermark: () => bodies.length,
    transaction(work) {
      const { result, body } = collect(work, bodies.map(text => JSON.parse(text)));
      if (body !== undefined) bodies.push(body);
      return result;
    },
    close() {}
  };
}

function openLocalJournal(dataDirectory, { checkpoint } = {}) {
  const directory = openProfile(dataDirectory);
  // node:sqlite is needed only for the opt-in persistent profile.
  const { DatabaseSync } = require('node:sqlite');
  const filename = path.join(directory, DB_NAME);
  const [existing] = SQLITE_FILES.map(name => sqliteFile(path.join(directory, name)));
  const created = !existing;
  if (created) {
    // Missing journal with prior custody (or remnants) is not a fresh profile.
    if (fs.readdirSync(directory).length) throw damaged();
    fs.closeSync(fs.openSync(filename, 'wx', 0o600));
    if (!sqliteFile(filename)) throw damaged();
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA busy_timeout = 250; PRAGMA trusted_schema = OFF; PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA; BEGIN EXCLUSIVE;`);
    if (created) {
      db.exec(`CREATE TABLE events (ordinal INTEGER PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
        CREATE TABLE head (slot INTEGER PRIMARY KEY CHECK (slot = 1), ordinal INTEGER NOT NULL,
          digest TEXT NOT NULL, secret TEXT NOT NULL) STRICT;`);
      const secret = randomBytes(32);
      db.prepare('INSERT INTO head VALUES (1, 0, ?, ?)').run(sign(secret, 0, '', ''), secret.toString('hex'));
    }
    const loadHead = db.prepare('SELECT ordinal, digest, secret FROM head WHERE slot = 1');
    const read = db.prepare('SELECT ordinal, body, digest FROM events ORDER BY ordinal');
    function snapshot() {
      const head = loadHead.get();
      if (!head || !HEX.test(head.secret) || !HEX.test(head.digest) || !Number.isSafeInteger(head.ordinal) ||
          head.ordinal < 0) throw damaged();
      const secret = Buffer.from(head.secret, 'hex');
      let digest = sign(secret, 0, '', '');
      const events = [];
      for (const row of read.iterate()) {
        const ordinal = events.length + 1;
        if (row.ordinal !== ordinal || typeof row.body !== 'string' || row.body[0] !== '{') throw damaged();
        digest = sign(secret, ordinal, digest, row.body);
        if (row.digest !== digest) throw damaged();
        events.push(JSON.parse(row.body));
      }
      if (head.ordinal !== events.length || head.digest !== digest) throw damaged();
      return { events, head, secret };
    }

    const { secret } = snapshot();
    db.exec('COMMIT'); // exclusive locking retains the profile lock until close
    function checkedSnapshot() {
      const fresh = snapshot();
      if (!secret.equals(fresh.secret)) throw damaged();
      return fresh;
    }
    let closed = false;
    function transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      let committed = false;
      try {
        const { head, events } = checkedSnapshot();
        const { result, body } = collect(work, events);
        if (body !== undefined) {
          const ordinal = head.ordinal + 1;
          const digest = sign(secret, ordinal, head.digest, body);
          db.prepare('INSERT INTO events VALUES (?, ?, ?)').run(ordinal, body, digest);
          db.prepare('UPDATE head SET ordinal = ?, digest = ? WHERE slot = 1').run(ordinal, digest);
          checkpoint?.('before-commit');
        }
        db.exec('COMMIT');
        committed = true;
        if (body !== undefined) checkpoint?.('after-commit');
        return result;
      } finally {
        if (!committed) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // SQLite may already have rolled back a failed commit.
          }
        }
      }
    }

    return {
      directory,
      get secret() { return Buffer.from(secret); },
      watermark: () => checkedSnapshot().head.digest,
      transaction,
      close() {
        if (!closed) {
          db.close();
          closed = true;
        }
      }
    };
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) throw new Error('El perfil local ya está en uso.');
    throw damaged();
  }
}

module.exports = { openLocalJournal, createMemoryJournal };
