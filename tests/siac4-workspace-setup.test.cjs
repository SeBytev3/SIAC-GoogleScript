'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const owner = 'custodian@example.edu';
const spreadsheet = 'application/vnd.google-apps.spreadsheet';
const folder = 'application/vnd.google-apps.folder';
const publishedReader = { id: 'published-permission', role: 'reader', type: 'anyone', view: 'published' };
const sheetKey = 'SIAC_SPREADSHEET_ID';
const evidenceKey = 'SIAC_WORKSPACE_EVIDENCE_FOLDER_ID';
const docsKey = 'SIAC_WORKSPACE_DOCS_FOLDER_ID';
const journalKey = 'SIAC_WORKSPACE_JOURNAL_ID';
const sheetIntent = 'SIAC_WORKSPACE_SETUP_SHEET_INTENT_ID';
const sheetRecovery = 'SIAC_WORKSPACE_SETUP_SHEET_RECOVERY_ID';
const resourceKeys = [sheetKey, evidenceKey, docsKey];
const providerDetail = 'provider-error-with-private-id-or-secret';
const plain = value => JSON.parse(JSON.stringify(value));

function harness({ realJournal = false, realClaims = false } = {}) {
  const props = new Map(Object.entries({
    SIAC_WORKSPACE_SETUP_ENABLED: 'true',
    SIAC_WORKSPACE_DOMAIN: 'example.edu',
    SIAC_WORKSPACE_OWNER_EMAIL: owner,
    [journalKey]: 'logical-journal-123456789',
  }));
  const calls = [];
  const files = new Map();
  const books = new Map();
  const claimsTabs = new Map();
  const state = { active: owner, effective: owner, locked: false, busy: false };
  let serial = 0;
  let intentSerial = 0;

  function existing(mimeType, options = {}) {
    const id = `native-resource-${++serial}-example`;
    files.set(id, {
      id, mimeType, ownedByMe: true, shared: false, trashed: false,
      owners: [{ emailAddress: owner, permissionId: 'owner-permission' }],
      ...options,
    });
    if (mimeType === spreadsheet) books.set(id, new Map([['Default', []]]));
    return id;
  }

  function tabProperties(book, title) {
    assert.ok(book.has(title), `pestaña inexistente: ${title}`);
    return { title, sheetType: 'GRID', sheetId: [...book.keys()].indexOf(title),
      gridProperties: { rowCount: 1000, columnCount: 26 } };
  }

  const context = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => props.get(key) ?? null,
        setProperty(key, value) {
          calls.push(['property', key, value]);
          state.beforeProperty?.(key, value);
          props.set(key, value);
        },
      }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.active }),
      getEffectiveUser: () => ({ getEmail: () => state.effective }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' }, Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest()),
      getUuid() {
        calls.push(['uuid']);
        return `10000000-0000-4000-8000-${String(++intentSerial).padStart(12, '0')}`;
      },
    },
    LockService: {
      getScriptLock() {
        calls.push(['lock']);
        return {
          tryLock() {
            assert.equal(state.locked, false, 'setup no debe anidar el lock de servidor');
            state.onTryLock?.();
            return (state.locked = !state.busy);
          },
          releaseLock() {
            assert.equal(state.locked, true);
            state.locked = false;
          },
        };
      },
    },
    Drive: {
      Files: {
        create(raw, media, options) {
          const resource = plain(raw);
          calls.push(['create', resource, media, plain(options)]);
          assert.equal(state.locked, true);
          assert.ok([...props].some(([key, value]) => key.endsWith('_INTENT_ID') &&
            resource.appProperties?.siacSetupIntent === value), 'intención durable antes de create');
          state.beforeCreate?.(resource);
          const id = existing(resource.mimeType, { name: resource.name, appProperties: resource.appProperties });
          state.afterCreate?.(files.get(id));
          return state.createReply ? state.createReply(id) : { id };
        },
        get(id, options) {
          calls.push(['get', id, plain(options)]);
          if (!files.has(id)) throw new Error(providerDetail);
          const { publishedPermissions, metadataPermissions, ...file } = files.get(id);
          if (options?.includePermissionsForView === 'published' && options.fields.includes('permissions(') &&
              metadataPermissions) file.permissions = metadataPermissions;
          return plain(file);
        },
      },
      Permissions: {
        list(id, options) {
          calls.push(['acl', id, plain(options)]);
          state.onAcl?.(id, options);
          const file = files.get(id);
          const permissions = file.permissions ?? [{
            id: 'owner-permission', emailAddress: owner, role: 'owner', type: 'user',
          }];
          const published = options?.includePermissionsForView === 'published' ? file.publishedPermissions ?? [] : [];
          return { permissions: [...permissions, ...published] };
        },
      },
    },
    Sheets: {
      Spreadsheets: {
        get(id, options) {
          const book = books.get(id);
          calls.push(['tabs', id, plain(options)]);
          state.onTabs?.(options);
          const titles = options.ranges?.map(range => range.split('!')[0]) ?? [...book.keys()];
          return { sheets: titles.map(title => title === 'SIAC_DRIVE_CLAIMS' && claimsTabs.has(id)
            ? plain(claimsTabs.get(id)) : { properties: tabProperties(book, title) }) };
        },
        batchUpdate(raw, id) {
          const request = plain(raw);
          const title = request.requests.find(change => change.addSheet)?.addSheet.properties.title;
          if (title !== 'SIAC_EVENTS') {
            assert.equal(state.locked, true);
            calls.push(['adapterBatch', title]);
            if (title === 'SIAC_DRIVE_CLAIMS') {
              const [add, write, protect] = request.requests;
              books.get(id).set(title, []);
              claimsTabs.set(id, {
                properties: add.addSheet.properties,
                protectedRanges: [protect.addProtectedRange.protectedRange],
                data: [{ rowData: write.updateCells.rows }],
              });
            }
            return state.onAdapterBatch?.(title, request);
          }
          calls.push(['batch', id, request]);
          assert.deepEqual(request, { requests: [{ addSheet: { properties: { title: 'SIAC_EVENTS' } } }] });
          assert.equal(books.get(id).has('SIAC_EVENTS'), false);
          books.get(id).set('SIAC_EVENTS', []);
          state.afterAdd?.();
        },
      },
    },
    SpreadsheetApp: {
      openById(id) {
        calls.push(['open', id]);
        return {
          getSheetByName(title) {
            const book = books.get(id);
            const rows = book.get(title);
            return rows && {
              getLastRow: () => rows.length,
              getLastColumn: () => Math.max(0, ...rows.map(row => row.length)),
              getSheetId: () => tabProperties(book, title).sheetId,
            };
          },
        };
      },
    },
  });

  for (const file of ['Validation.gs', 'Sheets.gs', 'Code.gs', 'DriveEvidence.gs',
    'Workspace.gs', 'WorkspaceDrive.gs', 'WorkspaceSetup.gs',
    ...(realJournal ? ['Journal.gs', 'WorkspaceSheets.gs'] : []),
    ...(realClaims ? ['WorkspaceDriveClaims.gs'] : [])]) {
    const path = join(__dirname, '../src', file);
    if (file !== 'WorkspaceSetup.gs' || existsSync(path)) {
      vm.runInContext(readFileSync(path, 'utf8'), context, { filename: file });
    }
  }
  if (!realJournal) Object.assign(context, {
    siacWorkspaceInitializeJournal_(config) {
      assert.equal(state.locked, false);
      calls.push(['journal', plain(config)]);
      assert.ok(books.get(config.spreadsheetId).has('SIAC_EVENTS'));
      state.onJournal?.();
      return { journalId: config.journalId, headDigest: providerDetail };
    },
  });
  if (!realClaims) Object.assign(context, {
    siacWorkspaceDriveSetupClaims_(config) {
      assert.equal(state.locked, false);
      calls.push(['claims', plain(config)]);
      state.onClaims?.();
    },
  });

  const run = name => {
    const fn = context[`siacWorkspace${name}FromEditor_`];
    assert.equal(typeof fn, 'function', `falta la entrada privada de editor ${name}`);
    return plain(fn());
  };
  function configureExisting() {
    for (const [key, mime] of [[sheetKey, spreadsheet], [evidenceKey, folder], [docsKey, folder]]) {
      props.set(key, existing(mime));
    }
    return books.get(props.get(sheetKey));
  }
  return {
    props, state, calls, files, books, context, existing, configureExisting,
    provision: () => run('Provision'), initialize: () => run('Initialize'),
    kinds: () => calls.map(([kind]) => kind),
  };
}

test('ambas entradas deniegan sin tocar Drive, Sheets, Lock ni propiedades de escritura', () => {
  for (const configure of [
    h => h.props.delete('SIAC_WORKSPACE_SETUP_ENABLED'),
    h => h.props.set('SIAC_WORKSPACE_SETUP_ENABLED', 'TRUE'),
    h => h.props.set('SIAC_WORKSPACE_V4_ENABLED', 'true'),
    h => h.state.active = '',
    h => h.state.active = 'coordinator@example.edu',
    h => h.state.active = owner.toUpperCase(),
    h => h.state.effective = 'another@example.edu',
    h => h.props.set('SIAC_WORKSPACE_OWNER_EMAIL', `${owner} `),
    h => h.props.set('SIAC_WORKSPACE_DOMAIN', 'sub.example.edu'),
    h => {
      h.props.set('SIAC_WORKSPACE_DOMAIN', 'example.test');
      h.props.set('SIAC_WORKSPACE_OWNER_EMAIL', 'coordinator@example.test');
      h.state.active = h.state.effective = 'coordinator@example.test';
    },
  ]) {
    const h = harness();
    configure(h);
    assert.throws(h.provision, { code: 'WORKSPACE_SETUP_DENIED' });
    assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_DENIED' });
    assert.deepEqual(h.calls, []);
  }
});

test('revalida la guarda después de adquirir el lock y no tolera un diario sin identidad', () => {
  const h = harness();
  h.state.onTryLock = () => h.props.set('SIAC_WORKSPACE_V4_ENABLED', 'true');
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_DENIED' });
  assert.deepEqual(h.kinds(), ['lock']);
  assert.equal(h.state.locked, false);
  h.state.onTryLock = null;
  h.props.delete('SIAC_WORKSPACE_V4_ENABLED');
  h.props.delete(journalKey);
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_CONFIG' });
  assert.equal(h.files.size, 0);
});

test('crea tres recursos nativos en la raíz por defecto, verifica privacidad antes de publicar y no repite', () => {
  const h = harness();
  const response = h.provision();
  assert.deepEqual(response, { status: 'provisioned' });
  const creates = h.calls.filter(([kind]) => kind === 'create');
  assert.deepEqual(creates.map(([, resource]) => resource.mimeType), [spreadsheet, folder, folder]);
  assert.equal(new Set(creates.map(([, resource]) => resource.appProperties.siacSetupIntent)).size, 3);
  creates.forEach(([, resource, media, options], index) => {
    assert.equal(resource.id, undefined, 'no usa IDs de archivo preasignados para Google Sheets nativo');
    assert.equal(resource.parents, undefined, 'Drive crea en raíz de My Drive por defecto');
    assert.equal(resource.name.includes(resource.appProperties.siacSetupIntent), true);
    assert.equal(media, null);
    assert.deepEqual(options, { fields: 'id', supportsAllDrives: false });
    const key = resourceKeys[index];
    const acl = h.calls.findIndex(([kind, id]) => kind === 'acl' && id === h.props.get(key));
    const publish = h.calls.findIndex(([kind, name]) => kind === 'property' && name === key);
    assert.ok(acl > h.calls.indexOf(creates[index]) && publish > acl);
    if (creates[index + 1]) assert.ok(publish < h.calls.indexOf(creates[index + 1]));
  });
  assert.equal(h.props.has('SIAC_WORKSPACE_V4_ENABLED'), false);
  assert.equal(h.calls.some(([kind]) => ['tabs', 'batch', 'journal', 'claims'].includes(kind)), false);
  h.calls.length = 0;
  assert.deepEqual(h.provision(), response);
  assert.equal(h.files.size, 3);
  assert.equal(h.calls.some(([kind]) => ['property', 'uuid', 'create'].includes(kind)), false);
});

test('si falla la privacidad de un recurso nuevo, no publica el ID ni pasa al siguiente', () => {
  const h = harness();
  h.state.afterCreate = file => {
    file.permissions = [{ id: 'unknown-permission', type: 'anyone', role: 'reader' }];
  };
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_RECONCILE' });
  assert.equal(h.props.has(sheetKey), false);
  assert.ok(h.props.has(sheetIntent));
  assert.equal(h.files.size, 1);
  assert.equal(h.kinds().filter(kind => kind === 'create').length, 1);
});

test('no registra el ID de una hoja con vista publicada invisible en la ACL ordinaria', () => {
  for (const surface of ['publishedPermissions', 'metadataPermissions']) {
    const h = harness();
    h.state.afterCreate = file => { file[surface] = [publishedReader]; };
    assert.throws(h.provision, { code: 'WORKSPACE_SETUP_RECONCILE' });
    assert.equal(h.props.has(sheetKey), false);
    assert.ok(h.props.has(sheetIntent), 'conserva la intención privada de la creación');
    assert.equal(h.kinds().filter(kind => kind === 'create').length, 1);
    assert.equal(h.calls.some(([kind, , options]) =>
      kind === (surface === 'publishedPermissions' ? 'acl' : 'get') &&
      options?.includePermissionsForView === 'published'), true);
  }
});

test('rechaza una hoja publicada antes de consultar o añadir SIAC_EVENTS', () => {
  for (const fresh of [false, true]) {
    const h = harness();
    if (fresh) h.provision();
    else h.configureExisting();
    h.files.get(h.props.get(sheetKey)).publishedPermissions = [publishedReader];
    h.calls.length = 0;
    assert.throws(h.initialize, { code: fresh ? 'WORKSPACE_SETUP_RECONCILE' : 'WORKSPACE_SETUP_RESOURCE' });
    assert.equal(h.kinds().some(kind => ['tabs', 'open', 'batch', 'journal', 'claims'].includes(kind)), false);
  }
});

test('un fallo simulado al consultar ACL publicada no revela detalles del proveedor ni abre el libro', () => {
  const h = harness();
  h.configureExisting();
  h.state.onAcl = (id, options) => {
    if (id === h.props.get(sheetKey) && options.includePermissionsForView === 'published') throw new Error(providerDetail);
  };
  assert.throws(h.initialize, error => error.code === 'WORKSPACE_SETUP_RESOURCE' && !String(error).includes(providerDetail));
  assert.equal(h.kinds().includes('tabs'), false);
});

test('tras timeout no repite create y solo admite un candidato exacto, privado y marcado para la intención', () => {
  const h = harness();
  h.state.afterCreate = () => { throw new Error(providerDetail); };
  const safeError = error => error.code === 'WORKSPACE_SETUP_RECONCILE' && !error.message.includes(providerDetail);
  assert.throws(h.provision, safeError);
  h.state.afterCreate = null;
  const [actual] = h.files.keys();
  assert.throws(h.provision, safeError);
  const foreign = h.existing(spreadsheet, { name: h.files.get(actual).name });
  h.props.set(sheetRecovery, foreign);
  assert.throws(h.provision, safeError);
  assert.equal(h.props.has(sheetKey), false);
  assert.equal(h.kinds().filter(kind => kind === 'create').length, 1);
  h.props.set(sheetRecovery, actual);
  assert.deepEqual(h.provision(), { status: 'provisioned' });
  assert.equal(h.props.get(sheetKey), actual);
  assert.equal(h.files.size, 4, 'el candidato ajeno nunca se sobrescribe ni se borra');
});

test('un fallo previo al alta, una respuesta sin ID y una caída antes de publicar no provocan otro create', () => {
  for (const [count, inject] of [
    [0, h => h.state.beforeCreate = () => { throw new Error(providerDetail); }],
    [1, h => h.state.createReply = () => ({})],
    [1, h => h.state.beforeProperty = key => { if (key === sheetKey) throw new Error(providerDetail); }],
  ]) {
    const h = harness();
    inject(h);
    assert.throws(h.provision, { code: 'WORKSPACE_SETUP_RECONCILE' });
    assert.equal(h.files.size, count);
    assert.equal(h.props.has(sheetKey), false);
    assert.ok(h.props.has(sheetIntent));
    assert.throws(h.provision, { code: 'WORKSPACE_SETUP_RECONCILE' });
    assert.equal(h.kinds().filter(kind => kind === 'create').length, 1);
  }
});

test('recupera una carpeta interrumpida sin reemplazar la hoja ni la otra carpeta ya publicada', () => {
  const h = harness();
  let pendingDocs;
  h.state.afterCreate = file => {
    if (file.name.startsWith('SIAC — originales')) {
      pendingDocs = file.id;
      throw new Error(providerDetail);
    }
  };
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_RECONCILE' });
  const journalBook = h.props.get(sheetKey);
  const evidenceFolder = h.props.get(evidenceKey);
  assert.ok(journalBook && evidenceFolder && pendingDocs);
  assert.equal(h.props.has(docsKey), false);
  h.props.set('SIAC_WORKSPACE_SETUP_DOCS_RECOVERY_ID', pendingDocs);
  assert.deepEqual(h.provision(), { status: 'provisioned' });
  assert.equal(h.props.get(sheetKey), journalBook);
  assert.equal(h.props.get(evidenceKey), evidenceFolder);
  assert.equal(h.props.get(docsKey), pendingDocs);
  assert.equal(h.kinds().filter(kind => kind === 'create').length, 3);
});

test('no sobrescribe un ID que apareció durante create', () => {
  const h = harness();
  const separateBook = h.existing(spreadsheet);
  h.state.afterCreate = () => h.props.set(sheetKey, separateBook);
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_CONFIG' });
  assert.equal(h.props.get(sheetKey), separateBook);
  assert.equal(h.kinds().filter(kind => kind === 'create').length, 1);
  assert.equal(h.calls.some(([kind, key]) => kind === 'property' && key === sheetKey), false);
});

test('valida todos los IDs ya configurados sin reemplazarlos y rechaza duplicados antes de crear', () => {
  const h = harness();
  const existingEvidence = h.existing(folder, { shared: true });
  h.props.set(evidenceKey, existingEvidence);
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_RESOURCE' });
  assert.equal(h.props.get(evidenceKey), existingEvidence);
  assert.equal(h.files.size, 1);
  h.props.set(docsKey, existingEvidence);
  h.calls.length = 0;
  assert.throws(h.provision, { code: 'WORKSPACE_SETUP_CONFIG' });
  assert.deepEqual(h.kinds(), ['lock']);
});

test('inicializa nuevas hojas con pestaña SIAC_EVENTS vacía sin borrar la predeterminada', () => {
  const h = harness();
  h.provision();
  assert.deepEqual(h.initialize(), { status: 'initialized' });
  const id = h.props.get(sheetKey);
  assert.deepEqual([...h.books.get(id).entries()], [['Default', []], ['SIAC_EVENTS', []]]);
  assert.deepEqual(h.calls.filter(([kind]) => ['journal', 'claims'].includes(kind)), ['journal', 'claims'].map(kind => [kind, {
    spreadsheetId: id, ownerEmail: owner, journalId: h.props.get(journalKey),
    evidenceFolderId: h.props.get(evidenceKey), docsFolderId: h.props.get(docsKey),
  }]));
  assert.deepEqual(h.initialize(), { status: 'initialized' });
  assert.equal(h.kinds().filter(kind => kind === 'batch').length, 1);
  assert.equal(h.props.has('SIAC_WORKSPACE_V4_ENABLED'), false);
});

test('ante una respuesta perdida al crear SIAC_EVENTS, relee la pestaña sin crear otra', () => {
  const h = harness();
  h.provision();
  h.state.afterAdd = () => { throw new Error(providerDetail); };
  assert.deepEqual(h.initialize(), { status: 'initialized' });
  assert.equal(h.kinds().filter(kind => kind === 'batch').length, 1);
  assert.equal(h.kinds().filter(kind => kind === 'tabs').length, 2);
});

test('si se retira la habilitación durante el descubrimiento no añade la pestaña', () => {
  const h = harness();
  h.provision();
  h.state.onTabs = () => h.props.delete('SIAC_WORKSPACE_SETUP_ENABLED');
  assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_DENIED' });
  assert.equal(h.kinds().includes('batch'), false);
  assert.equal(h.kinds().includes('journal'), false);
});

test('el inicializador real de diario revalida setup tras leer el prefijo y antes del lote', () => {
  for (const [mutate, code] of [
    [h => h.props.delete('SIAC_WORKSPACE_SETUP_ENABLED'), 'WORKSPACE_SETUP_DENIED'],
    [h => { h.state.effective = 'another@example.edu'; }, 'WORKSPACE_SETUP_DENIED'],
    [h => h.props.set(journalKey, 'replacement-journal-12345'), 'WORKSPACE_SETUP_CONFIG'],
  ]) {
    const h = harness({ realJournal: true });
    h.configureExisting().set('SIAC_EVENTS', []);
    let checked = false;
    h.state.onTabs = options => {
      if (!options.ranges) return;
      assert.equal(h.state.locked, true);
      checked = true;
      mutate(h);
    };
    assert.throws(h.initialize, { code });
    assert.equal(checked, true);
    assert.equal(h.kinds().some(kind => ['adapterBatch', 'claims'].includes(kind)), false);
    assert.equal(h.state.locked, false);
  }
});

test('no intenta deshacer un lote de diario ya en vuelo cuando cambia el guard', () => {
  const h = harness({ realJournal: true });
  h.configureExisting().set('SIAC_EVENTS', []);
  h.state.onAdapterBatch = title => {
    assert.equal(title, 'SIAC_EVENTS_V4');
    h.props.set('SIAC_WORKSPACE_V4_ENABLED', 'true');
  };
  assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_DENIED' });
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'adapterBatch'), [['adapterBatch', 'SIAC_EVENTS_V4']]);
  assert.equal(h.kinds().includes('claims'), false);
});

test('el inicializador real de claims revalida setup tras descubrir pestañas y antes del lote', () => {
  for (const [mutate, code] of [
    [h => h.props.set('SIAC_WORKSPACE_V4_ENABLED', 'true'), 'WORKSPACE_SETUP_DENIED'],
    [h => { h.state.active = 'another@example.edu'; }, 'WORKSPACE_SETUP_DENIED'],
    [h => h.props.set(docsKey, 'replacement-folder-12345'), 'WORKSPACE_SETUP_CONFIG'],
  ]) {
    const h = harness({ realClaims: true });
    h.configureExisting().set('SIAC_EVENTS', []);
    let checked = false;
    h.state.onTabs = options => {
      if (options.fields !== 'sheets(properties(sheetId,title))') return;
      assert.equal(h.state.locked, true);
      checked = true;
      mutate(h);
    };
    assert.throws(h.initialize, { code });
    assert.equal(checked, true);
    assert.equal(h.kinds().includes('adapterBatch'), false);
    assert.equal(h.state.locked, false);
  }
});

test('claims verifica el lote ya aplicado si el proveedor simulado pierde el acuse después de retirar setup', () => {
  const h = harness({ realClaims: true });
  const book = h.configureExisting();
  book.set('SIAC_EVENTS', []);
  h.state.onAdapterBatch = title => {
    assert.equal(title, 'SIAC_DRIVE_CLAIMS');
    h.props.delete('SIAC_WORKSPACE_SETUP_ENABLED');
    throw new Error(providerDetail);
  };
  assert.deepEqual(h.initialize(), { status: 'initialized' });
  assert.ok(book.has('SIAC_DRIVE_CLAIMS'));
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'adapterBatch'), [['adapterBatch', 'SIAC_DRIVE_CLAIMS']]);
  assert.equal(h.props.has('SIAC_WORKSPACE_V4_ENABLED'), false);
  assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_DENIED' });
});

test('para hoja preexistente exige SIAC_EVENTS y conserva su prefijo sin reescribirlo', () => {
  const h = harness();
  const book = h.configureExisting();
  assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_LEGACY_TAB' });
  assert.equal(h.kinds().includes('journal'), false);
  const legacy = [['existing events are not edited']];
  book.set('SIAC_EVENTS', legacy);
  assert.deepEqual(h.initialize(), { status: 'initialized' });
  assert.equal(h.kinds().includes('batch'), false);
  assert.deepEqual(book.get('SIAC_EVENTS'), [['existing events are not edited']]);
});

test('no inicializa parcialmente cuando falla privacidad o la guarda cambia entre adaptadores', () => {
  const h = harness();
  const book = h.configureExisting();
  book.set('SIAC_EVENTS', []);
  const docs = h.files.get(h.props.get(docsKey));
  docs.driveId = 'foreign-shared-drive';
  assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_RESOURCE' });
  assert.equal(h.kinds().includes('journal'), false);
  delete docs.driveId;
  h.state.onJournal = () => h.props.set('SIAC_WORKSPACE_V4_ENABLED', 'true');
  assert.throws(h.initialize, { code: 'WORKSPACE_SETUP_DENIED' });
  assert.equal(h.kinds().includes('claims'), false);
});

test('las entradas privadas no aparecen en la superficie RPC', () => {
  const h = harness();
  h.configureExisting();
  h.props.delete(journalKey);
  h.props.set('SIAC_ACTORS_JSON', JSON.stringify({ [owner]: 'coordinator' }));
  for (const action of ['siacWorkspaceProvisionFromEditor_', 'siacWorkspaceInitializeFromEditor_']) {
    assert.equal(h.context.rpc(action, {}).error.code, 'INVALID_ACTION');
  }
  assert.deepEqual(h.calls, []);
});
