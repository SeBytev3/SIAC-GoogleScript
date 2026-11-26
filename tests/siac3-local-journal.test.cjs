'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

function openTestJournal(options) {
  const { openLocalJournal } = require('../scripts/local-journal.cjs');
  const directory = join(mkdtempSync(join(tmpdir(), 'siac3-journal-test-')), 'profile');
  return { directory, open: () => openLocalJournal(directory, options) };
}

test('perfil persistente reabre con el mismo secreto, orden y estado confirmado', () => {
  const { open } = openTestJournal();
  const first = open();
  const initialSecret = first.secret.toString('hex');
  try {
    const result = first.transaction((events, append) => {
      assert.deepEqual(events, []);
      append({ id: 'primer evento' });
      return 'escrito';
    });
    assert.equal(result, 'escrito');
    first.transaction((_, append) => append({ id: 'segundo evento' }));
  } finally {
    first.close();
  }
  const next = open();
  try {
    assert.match(initialSecret, /^[a-f0-9]{64}$/);
    assert.equal(next.secret.toString('hex'), initialSecret);
    assert.deepEqual(next.transaction(events => events), [{ id: 'primer evento' }, { id: 'segundo evento' }]);
  } finally {
    next.close();
  }
});

test('Windows rechaza un perfil preexistente con DACL heredada sin modificarla ni crear SQLite', {
  skip: process.platform !== 'win32'
}, t => {
  const fs = require('node:fs');
  const { directory, open } = openTestJournal();
  t.after(() => fs.rmSync(join(directory, '..'), { recursive: true, force: true }));
  fs.mkdirSync(directory);
  const before = windowsAcl(directory);
  assert.throws(() => open().close(), /ACL privada/);
  assert.equal(windowsAcl(directory), before);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('Windows crea una raíz protegida sin confiar en la DACL del padre y conserva el lock al reabrir', {
  skip: process.platform !== 'win32'
}, async t => {
  const fs = require('node:fs');
  const { verifyWindowsEvidenceRoot } = require('../scripts/evidence-windows-acl.cjs');
  const { directory, open } = openTestJournal();
  const parent = join(directory, '..');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const before = windowsAcl(parent);
  const journal = open();
  try {
    journal.transaction((_, append) => append({ id: 'confirmado' }));
    assert.throws(() => open().close(), /en uso/);
  } finally {
    journal.close();
  }
  await verifyWindowsEvidenceRoot(directory); // raíz protegida y DACL/propietario de SQLite
  assert.equal(windowsAcl(parent), before);
  const reopened = open();
  try {
    assert.deepEqual(reopened.transaction(events => events), [{ id: 'confirmado' }]);
  } finally {
    reopened.close();
  }
});

function windowsPowerShell(script, pathname) {
  const { execFileSync } = require('node:child_process');
  return execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell',
    'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${script}`,
      'utf16le').toString('base64')], {
    env: { ...process.env, SIAC_TEST_ACL_PATH: pathname }, encoding: 'utf8', windowsHide: true, timeout: 15000
  }).trim();
}

function windowsAcl(pathname) {
  return windowsPowerShell(`
    $item = Get-Item -LiteralPath $env:SIAC_TEST_ACL_PATH -Force
    $acl = $item.GetAccessControl()
    $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)
  `, pathname);
}

function createWindowsFileWithExtraAce(pathname) {
  windowsPowerShell(`
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl.SetSecurityDescriptorSddlForm('O:' + $sid + 'D:P(A;;FA;;;' + $sid + ')(A;;FR;;;WD)')
    $file = [System.IO.FileStream]::new($env:SIAC_TEST_ACL_PATH,
      [System.IO.FileMode]::CreateNew, [System.Security.AccessControl.FileSystemRights]::FullControl,
      [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::None, $acl)
    $file.Dispose()
  `, pathname);
}

test('Windows rechaza DACL adicional en SQLite o sus auxiliares existentes sin repararlos', {
  skip: process.platform !== 'win32'
}, async t => {
  const fs = require('node:fs');
  for (const filename of ['journal.sqlite', 'journal.sqlite-journal', 'journal.sqlite-wal', 'journal.sqlite-shm']) {
    await t.test(filename, sub => {
      const { directory, open } = openTestJournal();
      sub.after(() => fs.rmSync(join(directory, '..'), { recursive: true, force: true }));
      open().close();
      const target = join(directory, filename);
      const contents = filename === 'journal.sqlite' ? fs.readFileSync(target) : Buffer.alloc(0);
      if (filename === 'journal.sqlite') fs.unlinkSync(target);
      createWindowsFileWithExtraAce(target);
      if (contents.length) fs.writeFileSync(target, contents);
      const acl = windowsAcl(target);
      assert.match(acl, /\(A;;[^;]+;;;(?:WD|S-1-1-0)\)/);
      assert.throws(() => open().close(), /ACL privada/);
      assert.equal(windowsAcl(target), acl);
      assert.deepEqual(fs.readFileSync(target), contents);
    });
  }
});

test('el perfil descarta un auxiliar no regular sin que SQLite lo abra', t => {
  const fs = require('node:fs');
  const { directory, open } = openTestJournal();
  const parent = join(directory, '..');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  open().close();
  const accessory = join(directory, 'journal.sqlite-shm');
  const outside = join(parent, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, accessory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => open().close(), /integridad|ACL privada/);
  assert.equal(fs.lstatSync(accessory).isSymbolicLink(), true);
});

test('una transacción admite máximo un append y no confirma un callback asíncrono', () => {
  const journal = openTestJournal().open();
  try {
    assert.throws(() => journal.transaction((_, append) => {
      append({ id: 'uno' });
      append({ id: 'dos' });
    }), /un evento/);
    assert.throws(() => journal.transaction(async (_, append) => {
      append({ id: 'async' });
    }), /síncrona/);
    let escapedAppend;
    journal.transaction((_, append) => { escapedAppend = append; });
    assert.throws(() => escapedAppend({ id: 'escape' }), /cerrada/);
    assert.deepEqual(journal.transaction(events => events), []);
  } finally {
    journal.close();
  }
});

test('un fallo antes de confirmar revierte; uno posterior no revierte el evento confirmado', () => {
  let failAt = 'before-commit';
  const { open } = openTestJournal({ checkpoint(phase) {
    if (phase === failAt) throw new Error('interrupción de prueba');
  } });
  const journal = open();
  try {
    assert.throws(() => journal.transaction((_, append) => append({ id: 'abortado' })), /interrupción/);
    assert.deepEqual(journal.transaction(events => events), []);
    failAt = 'after-commit';
    assert.throws(() => journal.transaction((_, append) => append({ id: 'durable' })), /interrupción/);
    assert.deepEqual(journal.transaction(events => events), [{ id: 'durable' }]);
  } finally {
    journal.close();
  }
  const reopened = open();
  try {
    assert.deepEqual(reopened.transaction(events => events), [{ id: 'durable' }]);
  } finally {
    reopened.close();
  }
});

test('rechaza un prefijo incompleto si la cabeza original permanece intacta', () => {
  const { directory, open } = openTestJournal();
  const journal = open();
  journal.transaction((_, append) => append({ id: 'uno' }));
  journal.transaction((_, append) => append({ id: 'dos' }));
  journal.close();

  // Una vista sintética de lectura oculta solo la última fila sin borrar datos.
  const db = new DatabaseSync(join(directory, 'journal.sqlite'));
  try {
    db.exec(`ALTER TABLE events RENAME TO complete_events;
      CREATE VIEW events AS SELECT * FROM complete_events WHERE ordinal = 1`);
  } finally {
    db.close();
  }
  assert.throws(open, /integridad/);
});

test('rechaza una fila alterada aunque la cantidad y el ordinal no cambien', () => {
  const { directory, open } = openTestJournal();
  const journal = open();
  journal.transaction((_, append) => append({ id: 'original' }));
  journal.close();
  const db = new DatabaseSync(join(directory, 'journal.sqlite'));
  try {
    db.prepare('UPDATE events SET body = ? WHERE ordinal = 1').run('{"id":"alterado"}');
  } finally {
    db.close();
  }
  assert.throws(open, /integridad/);
});

test('el perfil debe estar fuera del repositorio y tener una ruta absoluta', () => {
  const { openLocalJournal } = require('../scripts/local-journal.cjs');
  assert.throws(() => openLocalJournal(join(__dirname, '..')), /externa/);
  assert.throws(() => openLocalJournal('relative'), /absoluta/);
});

test('el perfil excluye a otro servidor hasta soltar SQLite y la cabeza cambia solo al confirmar', () => {
  const { open } = openTestJournal();
  const first = open();
  const head = first.watermark();
  try {
    assert.throws(open, /integridad|uso/);
    first.transaction(events => events);
    assert.equal(first.watermark(), head);
    first.transaction((_, append) => append({ id: 'nuevo' }));
    assert.notEqual(first.watermark(), head);
  } finally {
    first.close();
  }
  const next = open();
  try {
    assert.equal(next.transaction(events => events[0].id), 'nuevo');
  } finally {
    next.close();
  }
});
