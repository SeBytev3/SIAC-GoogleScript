'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const config = {
  ownerEmail: 'owner@example.test', spreadsheetId: 'sheet-test', evidenceFolderId: 'folder-test',
  journalId: 'journal-test',
};
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const hash = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const fingerprint = 'a'.repeat(64);
const makeInput = (n = 1, content = [37, 80, 68, 70, 45, 255]) => ({
  storageId: uuid(n),
  bytes: content,
  verifiedManifest: { sha256: hash(content), byteLength: content.length, mimeType: 'application/pdf' },
  commandFingerprint: fingerprint,
});
const manifest = input => ({ storageId: input.storageId, ...input.verifiedManifest });
const http = code => Object.assign(new Error('private provider details'), { code });
const copy = o => structuredClone(o);
const plain = o => JSON.parse(JSON.stringify(o));

function fixture({ setup = true } = {}) {
  let sheet, locked = false, ids = 0;
  const files = new Map();
  const contents = new Map();
  const acl = new Map();
  const calls = [];
  const hooks = {};
  const owner = { emailAddress: config.ownerEmail, permissionId: 'owner-id' };
  const ownerPermission = { id: 'owner-id', type: 'user', role: 'owner', emailAddress: config.ownerEmail };
  const privateFields = { ownedByMe: true, trashed: false, shared: false, owners: [owner] };
  files.set(config.evidenceFolderId, {
    id: config.evidenceFolderId, mimeType: 'application/vnd.google-apps.folder', ...copy(privateFields),
  });
  files.set(config.spreadsheetId, {
    id: config.spreadsheetId, mimeType: 'application/vnd.google-apps.spreadsheet', ...copy(privateFields),
  });

  function batchUpdate(body, id) {
    assert.equal(id, config.spreadsheetId);
    assert.ok(locked, 'all Sheets writes use script lock');
    const requests = plain(body.requests);
    calls.push(['batch', requests]);
    hooks.beforeBatch?.(requests);
    let candidate = copy(sheet);
    for (const request of requests) {
      if (request.addSheet) {
        assert.equal(candidate, undefined);
        candidate = { properties: request.addSheet.properties, rows: [], rowMetadata: [], protectedRanges: [] };
      } else if (request.addProtectedRange) {
        candidate.protectedRanges.push({ protectedRangeId: 1, ...request.addProtectedRange.protectedRange });
      } else if (request.updateCells) {
        const { start, rows, fields } = request.updateCells;
        assert.equal(fields, 'userEnteredValue');
        assert.equal(start.sheetId, candidate.properties.sheetId);
        for (const [i, row] of rows.entries()) {
          const dest = candidate.rows[start.rowIndex + i] ??= { values: [] };
          for (const [j, value] of row.values.entries()) {
            assert.equal(typeof value.userEnteredValue.stringValue, 'string');
            dest.values[start.columnIndex + j] = value;
          }
        }
      } else if (request.createDeveloperMetadata) {
        const metadata = request.createDeveloperMetadata.developerMetadata;
        assert.ok(metadata.metadataId >= 1000000);
        const { sheetId, dimension, startIndex, endIndex } = metadata.location.dimensionRange;
        assert.equal(sheetId, candidate.properties.sheetId);
        assert.equal(dimension, 'ROWS');
        assert.equal(startIndex + 1, endIndex);
        for (const row of candidate.rowMetadata.flatMap(r => r?.developerMetadata ?? [])) {
          if (row.metadataId === metadata.metadataId) throw http(400);
        }
        (candidate.rowMetadata[startIndex] ??= { developerMetadata: [] }).developerMetadata.push(metadata);
      } else assert.fail(`unexpected request ${JSON.stringify(request)}`);
    }
    sheet = candidate;
    hooks.afterBatch?.(requests);
    return { replies: requests.map(() => ({})) };
  }

  const context = vm.createContext({
    LockService: {
      getScriptLock: () => ({
        tryLock() { if (locked || hooks.busy) return false; locked = true; return true; },
        releaseLock() { locked = false; },
      }),
    },
    Sheets: { Spreadsheets: {
      get(id, options) {
        assert.equal(id, config.spreadsheetId);
        calls.push(['sheetsGet', plain(options)]);
        if (!sheet) {
          if (options.ranges) throw http(400);
          return { sheets: [{ properties: { title: 'otro', sheetId: 1 } }] };
        }
        const { properties, protectedRanges, rows, rowMetadata } = copy(sheet);
        if (!options.ranges) return { sheets: [{ properties, protectedRanges }] };
        assert.deepEqual(plain(options.ranges), ['SIAC_DRIVE_CLAIMS!A1:C' + properties.gridProperties.rowCount]);
        return { sheets: [{ properties, protectedRanges, data: [{
          rowData: rows.map(row => row && ({ values: Array.from(row.values, v => v ?? {}) })),
          rowMetadata: Array.from(rowMetadata, row => row ?? {}),
        }] }] };
      },
      batchUpdate,
    } },
    Drive: {
      Files: {
        generateIds(options) {
          assert.ok(!locked, 'ID minting must not block journal work');
          assert.equal(options.count, 1);
          assert.equal(options.space, 'drive');
          assert.equal(options.type, 'files');
          calls.push(['generate']);
          const id = `drive-id-${++ids}`;
          return hooks.generated?.(id) ?? { ids: [id], space: 'drive' };
        },
        get(id, options) {
          assert.ok(!locked, 'Drive metadata must not block journal work');
          assert.equal(options.supportsAllDrives, true);
          assert.match(options.fields, /owners/);
          calls.push(['get', id]);
          hooks.beforeGet?.(id);
          if (!files.has(id)) throw http(404);
          const file = copy(files.get(id));
          if (options.includePermissionsForView !== 'published' && file.permissions) {
            file.permissions = file.permissions.filter(permission => permission.view !== 'published');
          }
          return file;
        },
        create(resource, blob, options) {
          const { id, name, mimeType, appProperties, parents } = plain(resource);
          calls.push(['create', id]);
          assert.ok(!locked, 'Drive publication must not block journal work');
          assert.equal(options.supportsAllDrives, true);
          assert.equal(options.fields, 'id');
          assert.equal(mimeType, blob.mimeType);
          assert.equal(name, blob.name);
          assert.deepEqual(parents, [config.evidenceFolderId]);
          assert.ok(sheet.rows.some(row => row?.values[0]?.userEnteredValue.stringValue.includes(id)),
            'Drive cannot publish before the persisted reservation');
          hooks.beforeCreate?.(id);
          if (files.has(id)) throw http(409);
          files.set(id, { id, name, mimeType, appProperties, parents, size: String(blob.bytes.length), ...copy(privateFields) });
          contents.set(id, blob.bytes);
          return hooks.afterCreate?.(id) ?? { id };
        },
        list(options) {
          assert.ok(!locked, 'Drive listing must not block journal work');
          calls.push(['list', options.pageToken]);
          assert.match(options.q, /'folder-test' in parents/);
          return hooks.list?.(options) ?? { files: [...files.values()].filter(f => f.parents?.includes(config.evidenceFolderId)) };
        },
      },
      Permissions: {
        list(id, options) {
          assert.ok(!locked, 'Drive permission checks must not block journal work');
          calls.push(['acl', id, options.pageToken]);
          assert.match(options.fields, /nextPageToken/);
          assert.equal(options.supportsAllDrives, true);
          const page = copy(acl.get(id)?.[options.pageToken ?? 'first'] ?? { permissions: [ownerPermission] });
          if (options.includePermissionsForView !== 'published' && Array.isArray(page.permissions)) {
            page.permissions = page.permissions.filter(permission => permission.view !== 'published');
          }
          return page;
        },
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest(algorithm, value) {
        assert.equal(algorithm, 'SHA_256');
        if (typeof value !== 'string') assert.ok(!locked, 'binary hash must not block journal work');
        return Array.from(createHash('sha256').update(typeof value === 'string' ? value : Buffer.from(value)).digest(),
          b => (b << 24) >> 24);
      },
      newBlob(bytes, mimeType, name) {
        assert.ok(!locked, 'blob creation must not block journal work');
        return { bytes: Array.from(bytes), mimeType, name };
      },
    },
    ScriptApp: { getOAuthToken: () => 'not-a-real-token' },
    UrlFetchApp: {
      fetch(url, options) {
        assert.ok(!locked, 'media download must not block journal work');
        assert.match(url, /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/[A-Za-z0-9_-]+\?alt=media$/);
        assert.equal(options.followRedirects, false);
        assert.equal(options.muteHttpExceptions, true);
        assert.equal(options.validateHttpsCertificates, true);
        assert.equal(options.headers.Authorization, 'Bearer not-a-real-token');
        const id = /\/([^/]+)\?/.exec(url)[1];
        calls.push(['media', id]);
        return hooks.media?.(id) ?? {
          getResponseCode: () => contents.has(id) ? 200 : 404,
          getAllHeaders: () => ({ 'Content-Type': files.get(id)?.mimeType }),
          getHeaders: () => ({ 'Content-Type': files.get(id)?.mimeType }),
          getContent: () => contents.get(id),
        };
      },
    },
  });
  for (const filename of ['Validation.gs', 'DriveEvidence.gs', 'WorkspaceDriveClaims.gs', 'WorkspaceDrive.gs']) {
    const path = join(__dirname, '..', 'src', filename);
    if (existsSync(path)) new vm.Script(readFileSync(path, 'utf8'), { filename }).runInContext(context);
  }
  const initialize = (values = config) => context.siacWorkspaceDriveSetupClaims_?.(values);
  if (setup) initialize();
  return { context, initialize, open: (values = config) => context.siacWorkspaceDriveStore_?.(values),
    claims: () => sheet, files, contents, calls, hooks, acl, ownerPermission };
}

test('reserva una sola vez, usa el ID reservado y reabre la misma custodia sin exponer ID Drive', () => {
  const f = fixture();
  const input = makeInput();
  const staged = f.open()?.stage(input);
  assert.deepEqual(staged && plain(staged), manifest(input));
  assert.deepEqual(plain(f.open().stage(input)), manifest(input));
  assert.deepEqual(Buffer.from(f.open().read(staged)), Buffer.from(input.bytes));
  assert.equal(f.calls.filter(([name]) => name === 'generate').length, 1);
  assert.deepEqual(f.calls.filter(([name]) => name === 'create'), [['create', 'drive-id-1']]);
  const reservations = f.calls.filter(([event, requests]) => event === 'batch' &&
    requests.some(request => request.createDeveloperMetadata));
  assert.equal(reservations.length, 1);
  assert.ok(reservations[0][1].some(request => request.updateCells));
});

test('reutilizar la clave con otros bytes o huella falla antes de otra publicación', () => {
  const f = fixture();
  const input = makeInput();
  f.open()?.stage(input);
  assert.throws(() => f.open().stage(makeInput(1, [37, 80, 68, 70, 45, 0])), { code: 'EVIDENCE_CONFLICT' });
  assert.throws(() => f.open().stage({ ...input, commandFingerprint: 'b'.repeat(64) }), { code: 'EVIDENCE_CONFLICT' });
  assert.equal(f.calls.filter(([name]) => name === 'create').length, 1);
});

test('sin setup explícito no escribe nada; otro journal o carpeta no reutilizan la pestaña', () => {
  const f = fixture({ setup: false });
  assert.throws(() => f.open().stage(makeInput()), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.ok(!f.calls.some(([name]) => ['create', 'generate', 'batch'].includes(name)));
  f.initialize();
  f.initialize();
  assert.throws(() => f.open({ ...config, journalId: 'another-journal' }).stage(makeInput()),
    { code: 'EVIDENCE_UNAVAILABLE' });
  assert.throws(() => f.open({ ...config, evidenceFolderId: 'another-folder' }).stage(makeInput()),
    { code: 'EVIDENCE_UNAVAILABLE' });
});

test('ninguna entrada de claims lee ni escribe el libro si su ACL tiene otro lector', () => {
  const f = fixture({ setup: false });
  const input = makeInput();
  f.acl.set(config.spreadsheetId, {
    first: { permissions: [f.ownerPermission], nextPageToken: 'p2' },
    p2: { permissions: [{ id: 'otro', type: 'user', role: 'reader', emailAddress: 'otro@example.test' }] },
  });
  const store = f.open();
  for (const operation of [f.initialize, () => store.stage(input), () => store.read(manifest(input)),
    () => store.reconcile([]), store.watermark]) {
    f.calls.length = 0;
    assert.throws(() => operation(), { code: 'EVIDENCE_UNAVAILABLE' });
    assert.ok(f.calls.some(([event, id, token]) => event === 'acl' && id === config.spreadsheetId && token === 'p2'));
    assert.ok(!f.calls.some(([event]) => ['sheetsGet', 'batch', 'create'].includes(event)));
  }
});

test('el Sheet de claims debe ser nativo, no compartido y con el dueño esperado', () => {
  for (const patch of [
    { mimeType: 'application/vnd.google-apps.document' }, { driveId: 'shared' }, { ownedByMe: false },
    { owners: [{ emailAddress: 'other@example.test', permissionId: 'owner-id' }] },
  ]) {
    const f = fixture();
    Object.assign(f.files.get(config.spreadsheetId), patch);
    f.calls.length = 0;
    assert.throws(() => f.open().watermark(), { code: 'EVIDENCE_UNAVAILABLE' });
    assert.ok(!f.calls.some(([event]) => event === 'sheetsGet'));
  }
});

test('batch ambiguo tras aplicar reusa el slot confirmado; antes de aplicar nunca publica', () => {
  for (const phase of ['beforeBatch', 'afterBatch']) {
    const f = fixture();
    f.hooks[phase] = requests => {
      if (requests.some(r => r.createDeveloperMetadata)) {
        delete f.hooks[phase];
        throw new Error('lost response');
      }
    };
    const input = makeInput();
    if (phase === 'beforeBatch') {
      assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
      assert.ok(!f.calls.some(([name]) => name === 'create'));
    } else assert.deepEqual(plain(f.open().stage(input)), manifest(input));
    assert.deepEqual(plain(f.open().stage(input)), manifest(input));
    assert.equal(f.calls.filter(([name]) => name === 'create').length, 1);
    assert.equal(f.calls.filter(([name]) => name === 'generate').length, phase === 'beforeBatch' ? 2 : 1);
  }
});

test('el batch tardío de una ejecución anterior no sobrescribe el slot ganado por otra reserva', () => {
  const f = fixture();
  const first = makeInput(1);
  const second = makeInput(2);
  let delayed;
  f.hooks.beforeBatch = requests => {
    if (!requests.some(r => r.createDeveloperMetadata)) return;
    delayed = requests;
    throw new Error('timeout before provider applied');
  };
  assert.throws(() => f.open().stage(first), { code: 'EVIDENCE_UNAVAILABLE' });
  delete f.hooks.beforeBatch;
  f.hooks.afterBatch = requests => {
    if (!requests.some(r => r.createDeveloperMetadata)) return;
    delete f.hooks.afterBatch;
    // Google can process an earlier ambiguous request after the new batch.
    assert.throws(() => f.context.Sheets.Spreadsheets.batchUpdate({ requests: delayed }, config.spreadsheetId),
      { code: 400 });
  };
  assert.deepEqual(plain(f.open().stage(second)), manifest(second));
  assert.deepEqual(plain(f.open().stage(first)), manifest(first));
  assert.deepEqual(f.calls.filter(([event]) => event === 'create'), [['create', 'drive-id-2'], ['create', 'drive-id-3']]);
});

test('un create ambiguo o con 409 verifica el mismo ID; si no está observable, reapertura lo reusa', () => {
  for (const phase of ['beforeCreate', 'afterCreate']) {
    const f = fixture();
    f.hooks[phase] = () => {
      delete f.hooks[phase];
      throw phase === 'afterCreate' ? http(409) : new Error('timeout');
    };
    const input = makeInput();
    if (phase === 'beforeCreate') {
      assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
    } else assert.deepEqual(plain(f.open().stage(input)), manifest(input));
    assert.deepEqual(plain(f.open().stage(input)), manifest(input));
    assert.equal(f.calls.filter(([name]) => name === 'generate').length, 1);
    assert.ok(f.calls.filter(([name]) => name === 'create').every(([, id]) => id === 'drive-id-1'));
    assert.equal(f.files.size, 3);
  }
});

test('409 seguido de 404 conserva el ID y solo diagnostica inaccesible, sin descarga ni limpieza', () => {
  const f = fixture();
  const input = makeInput();
  f.hooks.afterCreate = () => {
    f.hooks.beforeGet = id => { if (id === 'drive-id-1') throw http(404); };
    throw http(409);
  };
  assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
  const watermark = f.open().watermark();
  const report = f.open().reconcile([manifest(input)]);
  assert.equal(report.atomic, false);
  assert.deepEqual(Array.from(report.inaccessible), [input.storageId]);
  assert.equal(report.missing.length, 0);
  assert.equal(f.open().watermark(), watermark);
  assert.ok(!f.calls.some(([event]) => event === 'media'));
  assert.ok(f.files.has('drive-id-1'));
  delete f.hooks.beforeGet;
  assert.deepEqual(plain(f.open().stage(input)), manifest(input));
  assert.equal(f.calls.filter(([event]) => event === 'generate').length, 1);
  assert.deepEqual(f.calls.filter(([event]) => event === 'create'), [['create', 'drive-id-1']]);
});

test('dos cargas concurrentes convergen en el mismo ID tras el 409 y no generan otro slot', () => {
  const f = fixture();
  const input = makeInput();
  f.hooks.beforeCreate = () => {
    delete f.hooks.beforeCreate;
    assert.deepEqual(plain(f.open().stage(input)), manifest(input));
  };
  assert.deepEqual(plain(f.open().stage(input)), manifest(input));
  assert.deepEqual(f.calls.filter(([name]) => name === 'create'), [['create', 'drive-id-1'], ['create', 'drive-id-1']]);
  assert.equal(f.calls.filter(([name]) => name === 'generate').length, 1);
  assert.equal(f.files.size, 3);
  f.hooks.generated = () => ({ ids: ['drive-id-1'], space: 'drive' });
  assert.throws(() => f.open().stage(makeInput(2)), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.equal(f.calls.filter(([name]) => name === 'create').length, 2);
});

test('si ambos generan candidatos, solo usa el ID reservado por el primer batch', () => {
  const f = fixture();
  const input = makeInput();
  f.hooks.generated = () => {
    delete f.hooks.generated;
    f.open().stage(input);
    return { ids: ['unused-candidate'], space: 'drive' };
  };
  assert.deepEqual(plain(f.open().stage(input)), manifest(input));
  assert.deepEqual(f.calls.filter(([name]) => name === 'create'), [['create', 'drive-id-2']]);
  assert.ok(!f.files.has('unused-candidate'));
});

test('rechaza ACL del padre compartida y ACL del hijo incorrecta en una página posterior', () => {
  const f = fixture();
  const input = makeInput();
  f.acl.set(config.evidenceFolderId, { first: {
    permissions: [...[f.ownerPermission], { id: 'group', role: 'reader', type: 'group' }],
  } });
  assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.ok(!f.calls.some(([name]) => name === 'create'));
  f.acl.clear();
  f.open().stage(input);
  f.acl.set('drive-id-1', {
    first: { permissions: [f.ownerPermission], nextPageToken: 'p2' },
    p2: { permissions: [{ id: 'any', role: 'reader', type: 'anyone' }] },
  });
  const before = f.calls.filter(([name]) => name === 'media').length;
  assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_CORRUPT' });
  assert.equal(f.calls.filter(([name]) => name === 'media').length, before);
  f.acl.set('drive-id-1', { first: { permissions: [f.ownerPermission], nextPageToken: 'p2' }, p2: {} });
  assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_UNAVAILABLE' });
});

test('las ayudas privadas admiten un Doc nativo, pero no otro padre ni un Shared Drive', () => {
  const f = fixture();
  const file = {
    ...f.files.get(config.evidenceFolderId), id: 'native-doc', parents: [config.evidenceFolderId],
    mimeType: 'application/vnd.google-apps.document',
  };
  f.files.set(file.id, file);
  const check = () => f.context.siacWorkspaceDrivePrivateFile_(file.id, config.evidenceFolderId, config.ownerEmail);
  assert.equal(check().mimeType, file.mimeType);
  file.parents.push('another-folder');
  assert.throws(check, { code: 'EVIDENCE_UNAVAILABLE' });
  file.parents.pop();
  f.files.get(config.evidenceFolderId).driveId = 'shared-drive';
  assert.throws(check, { code: 'EVIDENCE_UNAVAILABLE' });
});

test('un Doc con vista publicada, incluso si la ACL ordinaria parece privada, no se admite', () => {
  const f = fixture();
  const file = {
    ...f.files.get(config.evidenceFolderId), id: 'native-doc', parents: [config.evidenceFolderId],
    mimeType: 'application/vnd.google-apps.document',
  };
  f.files.set(file.id, file);
  const published = { id: 'published', type: 'anyone', role: 'publishedReader', view: 'published' };
  const check = () => f.context.siacWorkspaceDrivePrivateFile_(file.id, config.evidenceFolderId, config.ownerEmail);
  f.acl.set(file.id, {
    first: { permissions: [f.ownerPermission], nextPageToken: 'p2' },
    p2: { permissions: [published] },
  });
  assert.throws(check, { code: 'EVIDENCE_UNAVAILABLE' });
  f.acl.delete(file.id);
  file.permissions = [published];
  assert.throws(check, { code: 'EVIDENCE_UNAVAILABLE' });
});

test('si durante el create el hijo hereda un lector no verifica, entrega ni borra el archivo', () => {
  const f = fixture();
  const input = makeInput();
  f.hooks.afterCreate = id => {
    f.acl.set(id, { first: { permissions: [
      f.ownerPermission, { id: 'group', type: 'group', role: 'reader', permissionDetails: [{ inherited: true }] },
    ] } });
  };
  assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_CORRUPT' });
  assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_CORRUPT' });
  assert.ok(f.files.has('drive-id-1'));
  assert.ok(!f.calls.some(([event, requests]) => event === 'batch' &&
    requests.some(r => r.updateCells?.start.columnIndex === 2)));
  assert.ok(!f.calls.some(([event]) => event === 'media'));
});

test('si el libro se comparte durante create no toca claims de nuevo para confirmar', () => {
  const f = fixture();
  const input = makeInput();
  f.hooks.afterCreate = () => {
    f.acl.set(config.spreadsheetId, { first: {
      permissions: [f.ownerPermission, { id: 'any', type: 'anyone', role: 'reader' }],
    } });
    f.calls.length = 0;
  };
  assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.ok(!f.calls.some(([event]) => ['batch', 'sheetsGet'].includes(event)));
  assert.ok(f.files.has('drive-id-1'));
});

test('un ID ajeno, tipo, tamaño, padre, dueño o atributos mal no se usan para descargar', () => {
  for (const patch of [
    { id: 'otro' }, { mimeType: 'image/png' }, { size: '7' }, { parents: ['other'] }, { driveId: 'shared' },
    { owners: [{ emailAddress: 'other@example.test', permissionId: 'owner-id' }] },
    { appProperties: { siacStorageId: uuid(2) } },
  ]) {
    const f = fixture();
    const input = makeInput();
    f.open()?.stage(input);
    const before = f.calls.filter(([name]) => name === 'media').length;
    Object.assign(f.files.get('drive-id-1'), patch);
    assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_CORRUPT' });
    assert.equal(f.calls.filter(([name]) => name === 'media').length, before);
  }
});

test('perder o editar una celda, slot o protección de Sheets bloquea las lecturas', () => {
  for (const tamper of [
    sheet => { sheet.rows[1].values[0].userEnteredValue.stringValue = '{}'; },
    sheet => { delete sheet.rowMetadata[1]; },
    sheet => { sheet.protectedRanges[0].editors.groups = ['untrusted@example.test']; },
  ]) {
    const f = fixture();
    const input = makeInput();
    f.open().stage(input);
    tamper(f.claims());
    f.calls.length = 0;
    assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_UNAVAILABLE' });
    assert.ok(!f.calls.some(([name, id]) => name === 'media' || name === 'get' && id !== config.spreadsheetId));
  }
});

test('un 403 de metadatos no se convierte en permiso para repetir la publicación', () => {
  const f = fixture();
  const input = makeInput();
  f.open().stage(input);
  f.hooks.beforeGet = id => { if (id === 'drive-id-1') throw http(403); };
  assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.equal(f.calls.filter(([name]) => name === 'create').length, 1);
});

test('rechaza manifiesto alterado y bytes devueltos con hash, MIME o redirección incorrectos', () => {
  const f = fixture();
  const input = makeInput();
  assert.throws(() => f.open().stage({ ...input, bytes: [0] }), { code: 'EVIDENCE_MANIFEST' });
  assert.throws(() => f.open().stage({ ...input, storageId: '../ruta' }), { code: 'EVIDENCE_MANIFEST' });
  f.open().stage(input);
  assert.throws(() => f.open().read({ ...manifest(input), sha256: 'b'.repeat(64) }), { code: 'EVIDENCE_CORRUPT' });
  for (const [status, type, data, code] of [
    [302, 'application/pdf', input.bytes, 'EVIDENCE_UNAVAILABLE'],
    [404, 'application/pdf', input.bytes, 'EVIDENCE_UNAVAILABLE'],
    [200, 'text/plain', input.bytes, 'EVIDENCE_CORRUPT'],
    [200, 'application/pdf', [0, 0, 0, 0, 0, 0], 'EVIDENCE_CORRUPT'],
  ]) {
    f.hooks.media = () => ({
      getResponseCode: () => status, getAllHeaders: () => ({ 'content-type': type }),
      getHeaders: () => ({ 'content-type': type }), getContent: () => data,
    });
    assert.throws(() => f.open().read(manifest(input)), { code });
  }
});

test('nunca consume un cuerpo con Content-Type repetido aunque getHeaders lo colapse', () => {
  const f = fixture();
  const input = makeInput();
  f.open().stage(input);
  let accessed = false;
  f.hooks.media = () => ({
    getResponseCode: () => 200,
    getHeaders: () => ({ 'Content-Type': 'application/pdf' }),
    getAllHeaders: () => ({ 'Content-Type': ['application/pdf', 'text/plain'] }),
    getContent: () => { accessed = true; return input.bytes; },
  });
  assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_CORRUPT' });
  assert.equal(accessed, false);
});

test('reconcilia reservas sin intento, no observables, huérfanos, corrupción y duplicados sin abrir objetos ajenos', () => {
  const f = fixture();
  const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(n => makeInput(n));
  f.open()?.stage(a);
  f.hooks.beforeBatch = requests => {
    if (requests.some(r => r.updateCells?.start.columnIndex === 1)) throw new Error('not applied');
  };
  assert.throws(() => f.open().stage(b), { code: 'EVIDENCE_UNAVAILABLE' });
  delete f.hooks.beforeBatch;
  f.hooks.beforeCreate = () => { throw new Error('timeout'); };
  assert.throws(() => f.open().stage(c), { code: 'EVIDENCE_UNAVAILABLE' });
  delete f.hooks.beforeCreate;
  f.open().stage(d);
  f.open().stage(e);
  f.contents.set('drive-id-5', [0, 0, 0, 0, 0, 0]);
  const orphan = copy(f.files.get('drive-id-4'));
  const duplicate = { ...orphan, id: 'other-orphan' };
  f.hooks.list = ({ pageToken }) => pageToken
    ? { files: [orphan, duplicate, f.files.get('drive-id-5'), { id: 'unexpected', parents: [config.evidenceFolderId] }] }
    : { files: [f.files.get('drive-id-1')], nextPageToken: 'p2' };
  f.calls.length = 0;
  const report = f.open().reconcile([manifest(a), manifest(c), manifest(e), manifest(makeInput(9))]);
  assert.deepEqual(Object.fromEntries(Object.entries(report).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length])), {
    confirmed: 1, missing: 1, corrupt: 1, orphans: 1, staging: 1, unexpected: 1,
    inaccessible: 1, duplicates: 1, claimIssues: 1,
  });
  assert.equal(report.atomic, false);
  assert.doesNotMatch(JSON.stringify(report), /drive-id|other-orphan|folder-test/);
  assert.deepEqual(f.calls.filter(([name]) => name === 'media'), [['media', 'drive-id-1'], ['media', 'drive-id-5']]);
});

test('conciliación parcial, tokens cíclicos e inventario duplicado fallan cerrados', () => {
  const f = fixture();
  f.hooks.list = () => ({ incompleteSearch: true, files: [] });
  assert.throws(() => f.open().reconcile([]), { code: 'EVIDENCE_UNAVAILABLE' });
  f.hooks.list = () => ({ files: [], nextPageToken: 'p2' });
  assert.throws(() => f.open().reconcile([]), { code: 'EVIDENCE_UNAVAILABLE' });
  const item = manifest(makeInput());
  assert.throws(() => f.open().reconcile([item, item]), { code: 'EVIDENCE_MANIFEST' });
});

test('watermark detecta reservas a través de reapertura pero no cambia al releer un archivo intacto', () => {
  const f = fixture();
  const before = f.open()?.watermark();
  const input = makeInput();
  f.open().stage(input);
  const after = f.open().watermark();
  assert.notEqual(after, before);
  f.open().read(manifest(input));
  f.open().stage(input);
  assert.equal(f.open().watermark(), after);
});

test('conciliación descarta su diagnóstico si un reintento publica una reserva existente durante el listado', () => {
  const f = fixture();
  const input = makeInput();
  f.hooks.beforeCreate = () => { throw new Error('timeout sin publicación'); };
  assert.throws(() => f.open().stage(input), { code: 'EVIDENCE_UNAVAILABLE' });
  delete f.hooks.beforeCreate;
  const before = f.open().watermark();
  f.hooks.list = () => {
    f.open().stage(input);
    return { files: [f.files.get('drive-id-1')] };
  };
  assert.throws(() => f.open().reconcile([]), { code: 'BUSY' });
  assert.notEqual(f.open().watermark(), before);
});

test('si la ACL del hijo se abre durante la descarga, no se entregan bytes', () => {
  const f = fixture();
  const input = makeInput();
  f.open().stage(input);
  f.hooks.media = id => {
    f.acl.set(id, { first: { permissions: [{ id: 'public', type: 'anyone', role: 'reader' }] } });
    return undefined;
  };
  assert.throws(() => f.open().read(manifest(input)), { code: 'EVIDENCE_CORRUPT' });
});
