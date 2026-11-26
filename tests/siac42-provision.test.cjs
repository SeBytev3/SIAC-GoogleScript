const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const stage42 = require('../scripts/stage-siac42-gmail.cjs');
const provisionGsPath = path.join(root, 'profiles', 'gmail42', 'provision', 'GmailProvision.gs');
const setupEditorGsPath = path.join(root, 'profiles', 'gmail42', 'provision', 'GmailSetupEditor.gs');
const provisionCliPath = path.join(root, 'scripts', 'provision-siac42-google.cjs');

const OWNER = 'pilot.custodian@gmail.com';
const OTHER_EMAIL = 'intruder@gmail.com';
const MY_DRIVE_ROOT = '0A0000000000000000001ROOT';
const OTHER_FOLDER = '0A0000000000000000002OTHER';
const JOURNAL_ID = 'journal_logical_id_000000000001';

const plain = value => JSON.parse(JSON.stringify(value));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function scratch(t, prefix = 'siac42-prov-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createGasHarness(overrides = {}) {
  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_DOCS_EXPORT_ENABLED: 'false',
    SIAC_GMAIL_PROVISION_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: OWNER,
    SIAC_GMAIL_JOURNAL_ID: JOURNAL_ID,
    ...overrides.props,
  }));

  const state = {
    activeEmail: OWNER,
    effectiveEmail: OWNER,
    locked: false,
    lockBusy: false,
    serial: 0,
    uuidSerial: 0,
    files: new Map(), // id -> { id, name, mimeType, parents, ownedByMe, shared, trashed, driveId, owners, permissions, acl, appProperties }
    sheetsData: new Map(), // id -> { sheets: [{ properties: { sheetId, title, sheetType }, rows: [], lastRow, lastColumn }], developerMetadata: [] }
    driveCreateCalls: 0,
    createResources: [],
    driveListCalls: 0,
    propWrites: 0,
    failNextCreate: null,
    failNextGet: null,
    failNextPermList: null,
    failNextList: null,
    failNextSheetsGet: null,
    failNextOpenById: null,
    onAfterCreate: null,
    onLockAcquired: null,
    ...overrides.state,
  };

  function makeError(spec) {
    if (spec instanceof Error) return spec;
    const err = new Error(spec.message || 'Provider error secret_leak_token_ya29.abc123');
    if (spec.code !== undefined) err.code = spec.code;
    if (spec.status !== undefined) err.status = spec.status;
    return err;
  }

  function nextFailure(slot) {
    const val = state[slot];
    if (!val) return null;
    if (typeof val === 'function') return val();
    state[slot] = null;
    return makeError(val);
  }

  const properties = {
    getProperty: key => (props.has(key) ? props.get(key) : null),
    getProperties: () => Object.fromEntries(props),
    setProperty: (key, value) => {
      assert.equal(state.locked, true, 'ScriptProperties write must hold ScriptLock');
      state.propWrites++;
      props.set(key, String(value));
    },
    deleteProperty: key => {
      assert.equal(state.locked, true, 'ScriptProperties delete must hold ScriptLock');
      state.propWrites++;
      props.delete(key);
    },
  };

  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => properties },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (state.lockBusy) return false;
          assert.equal(state.locked, false, 'nested lock');
          state.locked = true;
          state.onLockAcquired?.(props, state);
          return true;
        },
        releaseLock: () => {
          if (state.locked) state.locked = false;
        },
      }),
    },
    Session: {
      getActiveUser: () => state.activeEmail === undefined ? undefined : ({ getEmail: () => state.activeEmail }),
      getEffectiveUser: () => state.effectiveEmail === undefined ? undefined : ({ getEmail: () => state.effectiveEmail }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest()),
      getUuid: () => `11111111-2222-4333-8444-${String(++state.uuidSerial).padStart(12, '0')}`,
    },
    Drive: {
      Files: {
        create(resource, media, options) {
          state.driveCreateCalls++;
          assert.equal(options?.supportsAllDrives, false);
          assert.equal(options?.fields, 'id');
          assert.equal(media, null);
          if (resource.parents !== undefined) {
            assert.ok(Array.isArray(resource.parents) && resource.parents.length === 1 && typeof resource.parents[0] === 'string');
          }
          state.createResources.push(plain(resource));
          const fail = nextFailure('failNextCreate');
          if (fail) {
            if (fail.applyBeforeThrow) fail.applyBeforeThrow(resource);
            throw fail;
          }
          const id = `drive_asset_${String(++state.serial).padStart(12, '0')}`;
          const file = {
            id,
            name: resource.name,
            mimeType: resource.mimeType,
            parents: resource.parents ? [...resource.parents] : [MY_DRIVE_ROOT],
            ownedByMe: true,
            shared: false,
            trashed: false,
            driveId: undefined,
            owners: [{ emailAddress: OWNER, permissionId: 'owner-perm-1' }],
            acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner' }],
            appProperties: resource.appProperties ? { ...resource.appProperties } : undefined,
          };
          state.files.set(id, file);
          if (resource.mimeType === 'application/vnd.google-apps.spreadsheet') {
            state.sheetsData.set(id, {
              sheets: [{ properties: { sheetId: 0, title: 'Hoja 1', sheetType: 'GRID' }, lastRow: 0, lastColumn: 0 }],
              developerMetadata: [],
            });
          }
          state.onAfterCreate?.(file, state.driveCreateCalls);
          if (fail?.afterCreate) throw fail;
          return { id };
        },
        get(id) {
          const fail = nextFailure('failNextGet');
          if (fail) throw fail;
          const file = state.files.get(id);
          if (!file) {
            const err = new Error(`API call to drive.files.get failed with error: File not found: ${id}`);
            err.code = 404;
            throw err;
          }
          return plain({
            id: file.id,
            parents: file.parents,
            mimeType: file.mimeType,
            appProperties: file.appProperties,
            driveId: file.driveId,
            owners: file.owners,
            ownedByMe: file.ownedByMe,
            trashed: file.trashed,
            shared: file.shared,
            permissions: file.permissions,
          });
        },
        list(params) {
          state.driveListCalls++;
          assert.equal(params.corpora, 'user');
          assert.equal(params.spaces, 'drive');
          assert.equal(params.supportsAllDrives, false);
          assert.equal(params.includeItemsFromAllDrives, false);
          const fail = nextFailure('failNextList');
          if (fail) throw fail;
          if (state.customListResult) return plain(state.customListResult);
          const match = /key='siacProvisionIntent'\s+and\s+value='([^']+)'/.exec(params.q || '');
          assert.ok(match, `unexpected list query: ${params.q}`);
          const intent = match[1];
          const matched = [];
          for (const file of state.files.values()) {
            if (!file.trashed && file.appProperties?.siacProvisionIntent === intent) {
              matched.push({
                id: file.id,
                parents: file.parents,
                mimeType: file.mimeType,
                appProperties: file.appProperties,
              });
            }
          }
          return plain({ incompleteSearch: false, files: matched });
        },
      },
      Permissions: {
        list(id, options) {
          assert.equal(options?.includePermissionsForView, 'published');
          const fail = nextFailure('failNextPermList');
          if (fail) throw fail;
          const file = state.files.get(id);
          if (!file) throw Object.assign(new Error('File not found'), { code: 404 });
          return plain({ permissions: file.acl });
        },
      },
    },
    Sheets: {
      Spreadsheets: {
        get(id) {
          const fail = nextFailure('failNextSheetsGet');
          if (fail) throw fail;
          const book = state.sheetsData.get(id);
          if (!book) throw Object.assign(new Error('Spreadsheet not found'), { code: 404 });
          return plain({
            spreadsheetId: id,
            sheets: book.sheets.map(s => ({ properties: s.properties })),
            developerMetadata: book.developerMetadata || [],
          });
        },
      },
    },
    SpreadsheetApp: {
      openById(id) {
        const fail = nextFailure('failNextOpenById');
        if (fail) throw fail;
        const book = state.sheetsData.get(id);
        if (!book) throw Object.assign(new Error('Open failed'), { code: 404 });
        return {
          getId: () => id,
          getSheets: () => book.sheets.map(s => ({
            getName: () => s.properties.title,
            getSheetId: () => s.properties.sheetId,
            getLastRow: () => s.lastRow ?? 0,
            getLastColumn: () => s.lastColumn ?? 0,
          })),
        };
      },
    },
  });

  // Load the 41-file staged package .gs files + GmailProvision.gs
  const pkg = stage42.buildPackage();
  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), context, { filename: name });
  }
  vm.runInContext(fs.readFileSync(provisionGsPath, 'utf8'), context, { filename: 'GmailProvision.gs' });

  const seedAsset = (id, role, extra = {}) => {
    const mimeType = role === 'SHEET'
      ? 'application/vnd.google-apps.spreadsheet'
      : 'application/vnd.google-apps.folder';
    const file = {
      id,
      name: `existing-${role}`,
      mimeType,
      parents: [MY_DRIVE_ROOT],
      ownedByMe: true,
      shared: false,
      trashed: false,
      driveId: undefined,
      owners: [{ emailAddress: OWNER, permissionId: 'owner-perm-1' }],
      acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner' }],
      ...extra,
    };
    state.files.set(id, file);
    if (mimeType === 'application/vnd.google-apps.spreadsheet' && !state.sheetsData.has(id)) {
      state.sheetsData.set(id, {
        sheets: [{ properties: { sheetId: 0, title: 'Hoja 1', sheetType: 'GRID' }, lastRow: 0, lastColumn: 0 }],
        developerMetadata: [],
        ...extra.sheetData,
      });
    }
    return file;
  };

  return { context, props, state, seedAsset };
}

function createExecuteHarness(overrides = {}) {
  return createGasHarness({
    ...overrides,
    props: {
      SIAC_GMAIL_PROVISION_MODE: 'execute',
      ...overrides.props,
    },
  });
}

function assertNoLeak(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.doesNotMatch(text, /secret_leak|ya29\.|Bearer\s|SIAC_GMAIL_SECRET|OAUTH_CLIENT_SECRET/i);
  assert.doesNotMatch(text, new RegExp(OWNER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
}

// --- F1: Packaging, scopes, privacy & dry-run ---

test('staging de 41 archivos excluye totalmente GmailProvision.gs y siacGmailProvision, sin ampliar scopes', t => {
  const pkg = stage42.buildPackage();
  assert.equal(pkg.length, 41);
  assert.equal(pkg.some(f => f.name === 'GmailProvision.gs'), false);
  for (const file of pkg) {
    assert.doesNotMatch(file.bytes.toString('utf8'), /siacGmailProvision/, `Leak in ${file.name}`);
  }
  const manifest = JSON.parse(pkg.find(f => f.name === 'appsscript.json').bytes.toString('utf8'));
  assert.deepEqual(manifest.oauthScopes.slice().sort(), [
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/script.external_request',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/userinfo.email',
  ]);
  const dir = scratch(t);
  const out = path.join(dir, 'staged-41');
  assert.equal(stage42.stage(out), 41);
  assert.equal(fs.existsSync(path.join(out, 'GmailProvision.gs')), false);
});

test('paquete operativo conserva exactamente 5 funciones públicas, GmailProvision.gs agrega 5 wrappers y GmailSetupEditor.gs agrega 8 wrappers', () => {
  // 1) Paquete operativo de 41 archivos (stage-siac42-gmail.cjs)
  const opCtx = vm.createContext({});
  for (const { name, bytes } of stage42.buildPackage()) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), opCtx, { filename: name });
  }
  const opPublicFns = Object.keys(opCtx).filter(k => typeof opCtx[k] === 'function' && !k.endsWith('_')).sort();
  assert.deepEqual(opPublicFns, ['authBegin', 'authLogout', 'authRedeem', 'doGet', 'rpc']);

  // 2) Con GmailProvision.gs: únicamente los 5 wrappers siacGmailProvision*FromEditor adicionales (nunca siacGmailProvisionFromEditor)
  const h = createGasHarness();
  const provPublicFns = Object.keys(h.context).filter(k => typeof h.context[k] === 'function' && !k.endsWith('_')).sort();
  assert.deepEqual(provPublicFns, [
    'authBegin',
    'authLogout',
    'authRedeem',
    'doGet',
    'rpc',
    'siacGmailProvisionDryRunFromEditor',
    'siacGmailProvisionExecuteFromEditor',
    'siacGmailProvisionReconcileFromEditor',
    'siacGmailProvisionResetPendingFromEditor',
    'siacGmailProvisionVerifyFromEditor',
  ]);
  assert.equal(typeof h.context.siacGmailProvisionFromEditor, 'undefined');

  // 3) Con GmailSetupEditor.gs: únicamente los 8 wrappers siacGmailSetup*FromEditor adicionales
  const setupCtx = vm.createContext({});
  for (const { name, bytes } of stage42.buildPackage()) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), setupCtx, { filename: name });
  }
  vm.runInContext(fs.readFileSync(setupEditorGsPath, 'utf8'), setupCtx, { filename: 'GmailSetupEditor.gs' });
  const setupPublicFns = Object.keys(setupCtx).filter(k => typeof setupCtx[k] === 'function' && !k.endsWith('_')).sort();
  assert.deepEqual(setupPublicFns, [
    'authBegin',
    'authLogout',
    'authRedeem',
    'doGet',
    'rpc',
    'siacGmailSetupBootstrapBindFromEditor',
    'siacGmailSetupBootstrapBindReceiptFromEditor',
    'siacGmailSetupBootstrapCancelFromEditor',
    'siacGmailSetupBootstrapCandidateFromEditor',
    'siacGmailSetupBootstrapInviteFromEditor',
    'siacGmailSetupInitializeFromEditor',
    'siacGmailSetupReconcileFromEditor',
    'siacGmailSetupRecoverAdminAdmissionFromEditor',
  ]);

  const res = plain(h.context.siacGmailProvisionFromEditor_());
  assert.equal(res.dryRun, true);
  assert.equal(res.ownerVerified, true);
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.state.propWrites, 0);
  assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID') ?? null, null);
  assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID') ?? null, null);
  assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID') ?? null, null);
  assert.equal(h.props.get('SIAC_GMAIL_PROVISION_STATE') ?? null, null);
  assertNoLeak(res);
});

test('dry-run verifica IDs ya vinculados en modo solo lectura sin mutar propiedades ni crear', () => {
  const sheetId = 'existing_sheet_id_00000001';
  const evId = 'existing_evidence_id_00001';
  const docsId = 'existing_docs_id_000000001';
  const h = createGasHarness({
    props: {
      SIAC_GMAIL_SPREADSHEET_ID: sheetId,
      SIAC_GMAIL_EVIDENCE_FOLDER_ID: evId,
      SIAC_GMAIL_DOCS_FOLDER_ID: docsId,
    },
  });
  h.seedAsset(sheetId, 'SHEET');
  h.seedAsset(evId, 'EVIDENCE');
  h.seedAsset(docsId, 'DOCS');

  const res = plain(h.context.siacGmailProvisionDryRunFromEditor_());
  assert.equal(res.dryRun, true);
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.state.propWrites, 0);
  assertNoLeak(res);
});

// --- F1 & F2: 1a ejecución, 2a idempotente, reutilización de IDs ---

test('1a ejecución simulada aprovisiona los 3 activos, los verifica y promueve propiedades + recibo redactado', () => {
  const h = createExecuteHarness();
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
  assert.equal(receipt.version, 1);
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.status, 'provisioned');
  assert.equal(receipt.ownerVerified, true);
  assert.ok(receipt.operationId);
  assert.equal(h.state.driveCreateCalls, 3);

  const sheetId = h.props.get('SIAC_GMAIL_SPREADSHEET_ID');
  const evId = h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID');
  const docsId = h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID');
  assert.equal(new Set([sheetId, evId, docsId, JOURNAL_ID]).size, 4);

  const provState = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
  assert.equal(provState.version, 1);
  assert.equal(provState.operationId, receipt.operationId);
  assert.equal(provState.ownerEmail, OWNER);
  for (const role of ['SHEET', 'EVIDENCE', 'DOCS']) {
    assert.equal(provState.roles[role].status, 'verified');
    assert.equal(provState.roles[role].parentId, MY_DRIVE_ROOT);
    assert.ok(provState.roles[role].intentId);
  }
  assertNoLeak(receipt);

  // 2a ejecución idempotente: no vuelve a llamar Drive.Files.create
  const second = plain(h.context.siacGmailProvisionExecuteFromEditor_());
  assert.equal(second.status, 'provisioned');
  assert.equal(second.operationId, receipt.operationId);
  assert.equal(h.state.driveCreateCalls, 3);
  assertNoLeak(second);

  // Verify endpoint confirma en modo solo lectura
  const writesBefore = h.state.propWrites;
  const verified = plain(h.context.siacGmailProvisionVerifyFromEditor_());
  assert.equal(verified.ownerVerified, true);
  assert.equal(h.state.propWrites, writesBefore);
  assertNoLeak(verified);
});

test('siacGmailProvisionFromEditor_ ejecuta sólo cuando SIAC_GMAIL_PROVISION_MODE === "execute"', () => {
  const h = createGasHarness({ props: { SIAC_GMAIL_PROVISION_MODE: 'execute' } });
  const receipt = plain(h.context.siacGmailProvisionFromEditor_());
  assert.equal(receipt.status, 'provisioned');
  assert.equal(h.state.driveCreateCalls, 3);
});

test('reutilización de IDs válidos existentes sin duplicar creación en Drive', () => {
  const sheetId = 'existing_sheet_id_00000001';
  const evId = 'existing_evidence_id_00001';
  const docsId = 'existing_docs_id_000000001';
  const h = createExecuteHarness({
    props: {
      SIAC_GMAIL_SPREADSHEET_ID: sheetId,
      SIAC_GMAIL_EVIDENCE_FOLDER_ID: evId,
      SIAC_GMAIL_DOCS_FOLDER_ID: docsId,
    },
  });
  h.seedAsset(sheetId, 'SHEET');
  h.seedAsset(evId, 'EVIDENCE');
  h.seedAsset(docsId, 'DOCS');

  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
  assert.equal(receipt.status, 'provisioned');
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID'), sheetId);
  assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID'), evId);
  assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID'), docsId);
  assertNoLeak(receipt);
});

// --- F2: Rechazos de validación, propiedad, ACL, ubicación y contenido ---

test('rechaza ID inexistente, tipo MIME incorrecto, propietario incorrecto, parents distintos, shared drive y ACL inesperada', () => {
  const sId = 'existing_sheet_id_00000001';
  const eId = 'existing_evidence_id_00001';
  const dId = 'existing_docs_id_000000001';
  const baseProps = {
    SIAC_GMAIL_SPREADSHEET_ID: sId,
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: eId,
    SIAC_GMAIL_DOCS_FOLDER_ID: dId,
  };

  // 1) ID inexistente
  {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET');
    h.seedAsset(eId, 'EVIDENCE');
    // dId missing
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
  }

  // 2) Tipo MIME incorrecto
  {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET', { mimeType: 'application/vnd.google-apps.document' });
    h.seedAsset(eId, 'EVIDENCE');
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }

  // 3) Propietario incorrecto
  {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET');
    h.seedAsset(eId, 'EVIDENCE', {
      ownedByMe: false,
      owners: [{ emailAddress: OTHER_EMAIL, permissionId: 'other-perm' }],
      acl: [{ id: 'other-perm', emailAddress: OTHER_EMAIL, type: 'user', role: 'owner' }],
    });
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_DENIED');
  }

  // 4) Carpeta fuera de ubicación (parents distintos)
  {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET');
    h.seedAsset(eId, 'EVIDENCE');
    h.seedAsset(dId, 'DOCS', { parents: [OTHER_FOLDER] });
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }

  // 5) Shared Drive (driveId presente)
  {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET');
    h.seedAsset(eId, 'EVIDENCE', { driveId: '0ASharedDrive123456' });
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }

  // 6) ACL pública / compartida / published inesperada
  for (const badAcl of [
    { shared: true, acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner' }] },
    { acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner' }, { id: 'pub', type: 'anyone', role: 'reader', view: 'published' }] },
    { acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner' }, { id: 'extra', emailAddress: OTHER_EMAIL, type: 'user', role: 'reader' }] },
    { permissions: [{ id: 'owner-perm-1', view: 'published' }] },
  ]) {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET');
    h.seedAsset(eId, 'EVIDENCE', badAcl);
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_DENIED');
  }
});

test('rechaza libro no vacío, pestañas SIAC preexistentes, metadata reservada, flags inválidos e instalación previa', () => {
  const sId = 'existing_sheet_id_00000001';
  const eId = 'existing_evidence_id_00001';
  const dId = 'existing_docs_id_000000001';
  const baseProps = { SIAC_GMAIL_SPREADSHEET_ID: sId, SIAC_GMAIL_EVIDENCE_FOLDER_ID: eId, SIAC_GMAIL_DOCS_FOLDER_ID: dId };

  // Libro con datos previos
  {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET', { sheetData: { sheets: [{ properties: { sheetId: 0, title: 'Hoja 1', sheetType: 'GRID' }, lastRow: 1, lastColumn: 1 }] } });
    h.seedAsset(eId, 'EVIDENCE');
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }

  // Pestaña SIAC reservada
  for (const tab of ['SIAC_EVENTS', 'SIAC_EVENTS_V4', 'SIAC_V4_HEAD', 'SIAC_DRIVE_CLAIMS', 'SIAC_GMAIL_REGISTRY']) {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET', { sheetData: { sheets: [{ properties: { sheetId: 0, title: tab, sheetType: 'GRID' }, lastRow: 0, lastColumn: 0 }] } });
    h.seedAsset(eId, 'EVIDENCE');
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }

  // Metadata reservada
  for (const metadataKey of ['sgreg', 'siac4', 'siac.drive.slot']) {
    const h = createGasHarness({ props: baseProps });
    h.seedAsset(sId, 'SHEET', { sheetData: { developerMetadata: [{ metadataId: 1, metadataKey }] } });
    h.seedAsset(eId, 'EVIDENCE');
    h.seedAsset(dId, 'DOCS');
    assert.throws(() => h.context.siacGmailProvisionVerifyFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }

  // Banderas estrictas
  for (const [k, v] of [
    ['SIAC_GMAIL_ENABLED', 'true'],
    ['SIAC_GMAIL_SETUP_ENABLED', 'false'],
    ['SIAC_GMAIL_DOCS_EXPORT_ENABLED', 'true'],
    ['SIAC_GMAIL_PROVISION_ENABLED', 'false'],
    ['SIAC_GMAIL_OWNER_EMAIL', 'Owner.Alias+1@gmail.com'],
    ['SIAC_GMAIL_JOURNAL_ID', 'short'],
  ]) {
    const h = createExecuteHarness({ props: { [k]: v } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
  }

  // Instalación previa
  for (const marker of ['SIAC_GMAIL_READY', 'SIAC_GMAIL_INSTALL_MANIFEST', 'SIAC_GMAIL_REGISTRY_ANCHOR', 'SIAC_GMAIL_WRITE_FENCE']) {
    const h = createExecuteHarness({ props: { [marker]: 'sealed' } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }
});

// --- F2: Interrupciones y Reconciliación ---

test('interrupción tras 1er activo (en 2o create) bloquea execute y reconcilia/reanuda sin duplicar', () => {
  let calls = 0;
  const h = createExecuteHarness({
    state: {
      failNextCreate: () => {
        calls++;
        if (calls === 2) {
          // Simulate timeout AFTER Drive actually created the 2nd asset remotely!
          return {
            code: 504,
            message: 'Timeout secret_leak',
            applyBeforeThrow: resource => {
              h.state.files.set('remote_created_2nd_00001', {
                id: 'remote_created_2nd_00001',
                name: resource.name,
                mimeType: resource.mimeType,
                parents: [MY_DRIVE_ROOT],
                ownedByMe: true,
                shared: false,
                trashed: false,
                driveId: undefined,
                owners: [{ emailAddress: OWNER, permissionId: 'owner-perm-1' }],
                acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner' }],
                appProperties: { ...resource.appProperties },
              });
            },
          };
        }
        return null;
      },
    },
  });

  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
  assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID') ?? null, null);
  assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID') ?? null, null);

  // Reintentar execute debe fallar cerrado con PROVISION_RECONCILE_REQUIRED y NO llamar Drive.Files.create
  const createsBefore = h.state.driveCreateCalls;
  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_RECONCILE_REQUIRED');
  assert.equal(h.state.driveCreateCalls, createsBefore);

  // Reconciliación encuentra exactamente 1 coincidencia por siacProvisionIntent, verifica y promueve rol 2
  const rec = plain(h.context.siacGmailProvisionReconcileFromEditor_());
  assert.equal(rec.status, 'reconciled');
  assert.equal(h.state.driveListCalls, 1);

  // Reanudar execute crea sólo el 3er activo y promueve los 3 IDs
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
  assert.equal(receipt.status, 'provisioned');
  assert.equal(h.state.driveCreateCalls, 3);
  assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID'), 'remote_created_2nd_00001');
  assertNoLeak(receipt);
});

test('interrupción tras 2o activo (id guardado antes de verificar 3o) + reconciliación concluye sin recrear', () => {
  let creates = 0;
  const h = createExecuteHarness({
    state: {
      onAfterCreate: (_file, count) => {
        creates = count;
        if (count === 3) {
          h.state.failNextGet = { code: 503, message: 'Backend error ya29.secret' };
        }
      },
    },
  });

  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
  assert.equal(creates, 3);
  const prov = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
  assert.equal(prov.roles.SHEET.status, 'verified');
  assert.equal(prov.roles.EVIDENCE.status, 'verified');
  assert.equal(prov.roles.DOCS.status, 'pending');
  assert.ok(prov.roles.DOCS.id);
  assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID') ?? null, null);

  // Execute blocked until reconcile
  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_RECONCILE_REQUIRED');

  // Reconcile verifies saved ID directly without list and finishes promotion since all 3 are now verified
  const rec = plain(h.context.siacGmailProvisionReconcileFromEditor_());
  assert.equal(rec.status, 'provisioned');
  assert.equal(h.state.driveListCalls, 0);
  assert.equal(h.state.driveCreateCalls, 3);
  assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID'), prov.roles.DOCS.id);
  assertNoLeak(rec);
});

test('reconciliación falla cerrado ante incompleteSearch, 0 coincidencias o >1 coincidencia sin borrar ni recrear', () => {
  for (const listRes of [
    { incompleteSearch: true, files: [] },
    { incompleteSearch: false, files: [] },
    { incompleteSearch: false, files: [{ id: 'a1' }, { id: 'a2' }] },
  ]) {
    const h = createExecuteHarness({
      state: { failNextCreate: { code: 504, message: 'timeout' }, customListResult: listRes },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    const createsBefore = h.state.driveCreateCalls;
    assert.throws(() => h.context.siacGmailProvisionReconcileFromEditor_(), err =>
      listRes.files.length > 1 ? err.code === 'PROVISION_CONFLICT' :
      listRes.incompleteSearch ? err.code === 'PROVISION_UNAVAILABLE' : err.code === 'PROVISION_RECONCILE_REQUIRED');
    assert.equal(h.state.driveCreateCalls, createsBefore);
    const prov = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
    assert.equal(prov.roles.SHEET.status, 'pending');
  }
});

// --- F2: Concurrencia, errores de proveedor, sesión y credenciales ---

test('operación concurrente (tryLock ocupado) falla cerrado con PROVISION_BUSY', () => {
  const h = createExecuteHarness({ state: { lockBusy: true } });
  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_BUSY');
  assert.throws(() => h.context.siacGmailProvisionDryRunFromEditor_(), err => err.code === 'PROVISION_BUSY');
  assert.equal(h.state.driveCreateCalls, 0);
});

test('errores de proveedor (401, 403, 429, 5xx, timeout, respuesta incompleta) capturados sin filtrar secretos', () => {
  const cases = [
    { failNextCreate: { code: 401, message: '401 Unauthorized ya29.secret' }, expected: 'PROVISION_DENIED' },
    { failNextCreate: { code: 403, message: '403 Forbidden SIAC_GMAIL_SECRET' }, expected: 'PROVISION_DENIED' },
    { failNextCreate: { code: 429, message: '429 Rate Limit' }, expected: 'PROVISION_UNAVAILABLE' },
    { failNextCreate: { code: 502, message: '502 Bad Gateway' }, expected: 'PROVISION_UNAVAILABLE' },
    { failNextCreate: { message: 'Socket timeout exceeded' }, expected: 'PROVISION_UNAVAILABLE' },
    { failNextGet: { code: 401, message: 'Invalid token' }, expected: 'PROVISION_DENIED' },
    { failNextGet: { code: 500, message: 'Internal Error' }, expected: 'PROVISION_UNAVAILABLE' },
  ];
  for (const tc of cases) {
    const h = createExecuteHarness({ state: tc });
    let caught;
    try {
      h.context.siacGmailProvisionExecuteFromEditor_();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected error');
    assert.equal(caught.code, tc.expected);
    assertNoLeak(caught.message);
  }

  // Respuesta incompleta de Drive.Files.create (sin id)
  {
    const h = createExecuteHarness();
    h.context.Drive.Files.create = () => ({});
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
  }
});

test('token inválido / sesión ausente / ausencia de credenciales fallan cerrado', () => {
  // Sesión ausente (activeUser undefined)
  {
    const h = createExecuteHarness({ state: { activeEmail: undefined } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_DENIED');
  }
  // Effective user distinto
  {
    const h = createExecuteHarness({ state: { effectiveEmail: OTHER_EMAIL } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_DENIED');
  }
  // Ausencia de credenciales/configuración (sin OWNER_EMAIL)
  {
    const h = createExecuteHarness({ props: { SIAC_GMAIL_OWNER_EMAIL: '' } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
  }
});

// --- F3: Orquestador Node CLI + manifiesto + verificación de recibo ---

test('provision-siac42-google.cjs dry-run por defecto no escribe archivos, ni usa clasp ni red', t => {
  const res = spawnSync(process.execPath, [provisionCliPath], { encoding: 'utf8', cwd: root });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.dryRun, true);
  assert.equal(out.a3FileCount, 42);
  assert.equal(out.a4FileCount, 41);
  assertNoLeak(res.stdout);
});

test('provision-siac42-google.cjs --stage-temp genera a3 (42 MYSELF + helper), a4 (41 sin helper) y provision-manifest.json completo', t => {
  const base = scratch(t);
  const outDir = path.join(base, 'prov-stage');
  const res = spawnSync(process.execPath, [
    provisionCliPath, '--stage-temp', outDir, '--access', 'ANYONE', '--owner-email', OWNER,
  ], { encoding: 'utf8', cwd: root });
  assert.equal(res.status, 0, res.stderr);

  const a3 = path.join(outDir, 'a3-provision-payload');
  const a4 = path.join(outDir, 'a4-operational-payload');
  const manifestPath = path.join(outDir, 'provision-manifest.json');

  const a3Files = fs.readdirSync(a3).sort();
  const a4Files = fs.readdirSync(a4).sort();
  assert.equal(a3Files.length, 42);
  assert.equal(a4Files.length, 41);
  assert.ok(a3Files.includes('GmailProvision.gs'));
  assert.equal(a4Files.includes('GmailProvision.gs'), false);
  assert.equal(fs.existsSync(path.join(a3, '.clasp.json')), false);
  assert.equal(fs.existsSync(path.join(a4, '.clasp.json')), false);

  const a3Manifest = JSON.parse(fs.readFileSync(path.join(a3, 'appsscript.json'), 'utf8'));
  const a4Manifest = JSON.parse(fs.readFileSync(path.join(a4, 'appsscript.json'), 'utf8'));
  assert.equal(a3Manifest.webapp.access, 'MYSELF');
  assert.equal(a4Manifest.webapp.access, 'ANYONE');

  for (const name of a4Files) {
    assert.doesNotMatch(fs.readFileSync(path.join(a4, name), 'utf8'), /siacGmailProvision/);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.lastOperationResult);
  assert.equal(manifest.packages.a4OperationalPayload.fileCount, 41);
  assert.equal(manifest.packages.a4OperationalPayload.includesProvisionHelper, false);
  for (const role of ['SHEET', 'EVIDENCE', 'DOCS']) {
    const entry = manifest.assets[role];
    assert.equal(entry.logicalId, role);
    assert.ok(entry.expectedMimeType);
    assert.ok('remoteId' in entry);
    assert.ok('expectedOwner' in entry);
    assert.ok(entry.verificationStatus);
    assert.ok('verifiedAt' in entry);
    assert.ok(entry.aclResult);
    assert.ok(entry.initializationStatus);
  }
});

test('provision-siac42-google.cjs rechaza rutas dentro del repo, symlinks al repo y --verify-receipt detecta manifiesto perdido/corrupto o hash alterado', t => {
  const cli = require(provisionCliPath);
  const base = scratch(t);
  const alias = path.join(base, 'repo-alias');
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => cli.stageTemp(path.join(root, '.forbidden-prov')));
  assert.throws(() => cli.stageTemp(path.join(alias, '.forbidden-prov')));

  const outDir = path.join(base, 'prov-ok');
  cli.stageTemp(outDir, { access: 'MYSELF' });
  const a4 = path.join(outDir, 'a4-operational-payload');
  const manifestPath = path.join(outDir, 'provision-manifest.json');

  // Generate real redacted receipt from the GAS double
  const h = createExecuteHarness();
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
  const receiptPath = path.join(base, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });

  // Valid verify-receipt passes
  const ver = spawnSync(process.execPath, [
    provisionCliPath, '--verify-receipt', receiptPath, '--manifest', manifestPath, '--final-dir', a4,
  ], { encoding: 'utf8', cwd: root });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(JSON.parse(ver.stdout).status, 'verified');

  // Manifiesto corrupto -> falla cerrado pidiendo reconciliación
  const corruptManifest = path.join(base, 'corrupt-manifest.json');
  fs.writeFileSync(corruptManifest, '{corrupt json', { mode: 0o600 });
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath: corruptManifest, finalDir: a4 }),
    err => err.code === 'MANIFEST_RECONCILE_REQUIRED'
  );

  // Manifiesto perdido -> falla cerrado pidiendo reconciliación
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath: path.join(base, 'missing-manifest.json'), finalDir: a4 }),
    err => err.code === 'MANIFEST_RECONCILE_REQUIRED'
  );

  // Hash alterado en finalDir -> falla cerrado
  const tamperedDir = path.join(base, 'tampered-41');
  fs.cpSync(a4, tamperedDir, { recursive: true });
  fs.appendFileSync(path.join(tamperedDir, 'Domain.gs'), '\n// tampered\n');
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath, finalDir: tamperedDir }),
    err => err.code === 'VERIFY_FAILED'
  );

  // GmailProvision.gs colado en finalDir -> falla cerrado
  const leakedDir = path.join(base, 'leaked-41');
  fs.cpSync(a4, leakedDir, { recursive: true });
  fs.writeFileSync(path.join(leakedDir, 'GmailProvision.gs'), '// leaked');
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath, finalDir: leakedDir }),
    err => err.code === 'VERIFY_FAILED'
  );

  // .clasp.json o credenciales en finalDir -> falla cerrado
  const claspDir = path.join(base, 'clasp-41');
  fs.cpSync(a4, claspDir, { recursive: true });
  fs.writeFileSync(path.join(claspDir, '.clasp.json'), '{"scriptId":"x"}');
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath, finalDir: claspDir }),
    err => err.code === 'VERIFY_FAILED'
  );

  // Token/secreto en recibo -> falla cerrado por seguridad
  const leakyReceipt = path.join(base, 'leaky-receipt.json');
  fs.writeFileSync(leakyReceipt, JSON.stringify({ ...receipt, leak: 'ya29.token_value' }));
  assert.throws(
    () => cli.verifyReceipt({ receiptPath: leakyReceipt, manifestPath, finalDir: a4 }),
    err => err.code === 'SECURITY_VIOLATION'
  );

  // --factor9-title personalizado funciona en --stage-temp + --verify-receipt
  const customDir = path.join(base, 'prov-custom');
  cli.stageTemp(customDir, { access: 'ANYONE', factor9Title: 'Factor 9 — Título Piloto' });
  const customVerify = cli.verifyReceipt({
    receiptPath,
    manifestPath: path.join(customDir, 'provision-manifest.json'),
    finalDir: path.join(customDir, 'a4-operational-payload'),
  });
  assert.equal(customVerify.status, 'verified');
});

test('SIAC_GMAIL_PROVISION_STATE corrupto, propietario distinto o conflicto con JOURNAL_ID fallan cerrado', () => {
  {
    const h = createExecuteHarness({ props: { SIAC_GMAIL_PROVISION_STATE: '{corrupt' } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
  }
  {
    const h = createExecuteHarness({
      props: {
        SIAC_GMAIL_PROVISION_STATE: JSON.stringify({
          version: 1,
          operationId: '11111111-2222-4333-8444-000000000001',
          ownerEmail: OTHER_EMAIL,
          roles: {
            SHEET: { key: 'SIAC_GMAIL_SPREADSHEET_ID', mimeType: 'application/vnd.google-apps.spreadsheet', intentId: null, status: 'planned', id: null, parentId: null },
            EVIDENCE: { key: 'SIAC_GMAIL_EVIDENCE_FOLDER_ID', mimeType: 'application/vnd.google-apps.folder', intentId: null, status: 'planned', id: null, parentId: null },
            DOCS: { key: 'SIAC_GMAIL_DOCS_FOLDER_ID', mimeType: 'application/vnd.google-apps.folder', intentId: null, status: 'planned', id: null, parentId: null },
          },
        }),
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }
  {
    const h = createGasHarness({ props: { SIAC_GMAIL_SPREADSHEET_ID: JOURNAL_ID } });
    assert.throws(() => h.context.siacGmailProvisionDryRunFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
  }
});

test('MEDIO-3: siacGmailProvisionResetPendingFromEditor_ revierte pending sólo sin archivos en Drive ni role.id', () => {
  // 1) Sin bandera SIAC_GMAIL_PROVISION_RESET_PENDING === 'true' falla cerrado con PROVISION_CONFIG
  {
    const h = createExecuteHarness({ state: { failNextCreate: { code: 504, message: 'timeout' } } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    assert.throws(() => h.context.siacGmailProvisionResetPendingFromEditor_(), err => err.code === 'PROVISION_CONFIG');
  }

  // 2) Con 0 archivos en Drive y role.id === null -> revierte pending a planned y execute concluye
  {
    const h = createExecuteHarness({ state: { failNextCreate: { code: 504, message: 'timeout' } } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    h.props.set('SIAC_GMAIL_PROVISION_RESET_PENDING', 'true');
    const reset = plain(h.context.siacGmailProvisionResetPendingFromEditor_());
    assert.equal(reset.status, 'reset');
    assert.deepEqual(reset.resetRoles, ['SHEET']);
    const prov = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
    assert.equal(prov.roles.SHEET.status, 'planned');
    assert.equal(prov.roles.SHEET.intentId, null);
    const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
    assert.equal(receipt.status, 'provisioned');
  }

  // 3) Si Drive.Files.list encuentra >=1 archivo o role.id !== null -> PROVISION_RECONCILE_REQUIRED
  {
    let calls = 0;
    const h = createExecuteHarness({
      state: {
        failNextCreate: () => (++calls === 2 ? {
          code: 504, message: 'timeout',
          applyBeforeThrow: res => { h.seedAsset('orphan_created_000000001', 'EVIDENCE', { appProperties: { ...res.appProperties } }); },
        } : null),
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    h.props.set('SIAC_GMAIL_PROVISION_RESET_PENDING', 'true');
    assert.throws(() => h.context.siacGmailProvisionResetPendingFromEditor_(), err => err.code === 'PROVISION_RECONCILE_REQUIRED');
  }
  {
    const h = createExecuteHarness({
      state: {
        onAfterCreate: (_file, count) => { if (count === 1) h.state.failNextGet = { code: 503, message: 'Backend error' }; },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    h.props.set('SIAC_GMAIL_PROVISION_RESET_PENDING', 'true');
    assert.throws(() => h.context.siacGmailProvisionResetPendingFromEditor_(), err => err.code === 'PROVISION_RECONCILE_REQUIRED');
  }

  // 4) incompleteSearch === true falla cerrado con PROVISION_UNAVAILABLE sin revertir
  {
    const h = createExecuteHarness({
      state: { failNextCreate: { code: 504, message: 'timeout' }, customListResult: { incompleteSearch: true, files: [] } },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    h.props.set('SIAC_GMAIL_PROVISION_RESET_PENDING', 'true');
    assert.throws(() => h.context.siacGmailProvisionResetPendingFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    assert.equal(JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE')).roles.SHEET.status, 'pending');
  }
});

test('BAJO-1: create hereda parents de roles verificados y valida consistencia previa antes de crear', () => {
  // Preexistente en subcarpeta OTHER_FOLDER -> EVIDENCE y DOCS se crean con parents: [OTHER_FOLDER]
  {
    const sId = 'existing_sheet_sub_00001';
    const h = createExecuteHarness({ props: { SIAC_GMAIL_SPREADSHEET_ID: sId } });
    h.seedAsset(sId, 'SHEET', { parents: [OTHER_FOLDER] });
    const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
    assert.equal(receipt.status, 'provisioned');
    assert.equal(h.state.driveCreateCalls, 2);
    assert.deepEqual(h.state.createResources[0].parents, [OTHER_FOLDER]);
    assert.deepEqual(h.state.createResources[1].parents, [OTHER_FOLDER]);
  }

  // Preexistentes con parents distintos -> falla ANTES de crear el faltante
  {
    const sId = 'existing_sheet_id_00000001';
    const dId = 'existing_docs_id_000000001';
    const h = createExecuteHarness({
      props: { SIAC_GMAIL_SPREADSHEET_ID: sId, SIAC_GMAIL_DOCS_FOLDER_ID: dId },
    });
    h.seedAsset(sId, 'SHEET', { parents: [MY_DRIVE_ROOT] });
    h.seedAsset(dId, 'DOCS', { parents: [OTHER_FOLDER] });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFLICT');
    assert.equal(h.state.driveCreateCalls, 0);
  }
});

test('BAJO-2 y BAJO-4: validateReceipt rechaza campos extra y validateExistingOutsideRepo tolera unidad win32 minúscula', t => {
  const cli = require(provisionCliPath);
  const base = scratch(t);
  const outDir = path.join(base, 'prov-bajo');
  cli.stageTemp(outDir, { access: 'MYSELF' });
  const a4 = path.join(outDir, 'a4-operational-payload');
  const manifestPath = path.join(outDir, 'provision-manifest.json');
  const h = createExecuteHarness();
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());

  assert.throws(() => cli.validateReceipt({ ...receipt, spreadsheetId: 'unredacted' }), err => err.code === 'VERIFY_FAILED');
  assert.throws(() => cli.validateReceipt({ ...receipt, assets: { ...receipt.assets, EXTRA: {} } }), err => err.code === 'VERIFY_FAILED');
  assert.throws(() => cli.validateReceipt({
    ...receipt,
    assets: { ...receipt.assets, SHEET: { ...receipt.assets.SHEET, id: 'unredacted' } },
  }), err => err.code === 'VERIFY_FAILED');

  if (process.platform === 'win32') {
    const receiptPath = path.join(base, 'receipt.json');
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
    const lowerDrive = p => p.replace(/^[A-Z]:/, d => d.toLowerCase());
    const verified = cli.verifyReceipt({
      receiptPath: lowerDrive(receiptPath),
      manifestPath: lowerDrive(manifestPath),
      finalDir: lowerDrive(a4),
    });
    assert.equal(verified.status, 'verified');
  }
});

// --- Fase D (7.2): Guard de modo en siacGmailProvisionExecuteFromEditor_ ---

test('Fase D 7.2 (1): siacGmailProvisionFromEditor_ con MODE ausente ejecuta dry-run con 0 creaciones/escrituras', () => {
  const h = createGasHarness();
  assert.equal(h.props.has('SIAC_GMAIL_PROVISION_MODE'), false);
  const res = plain(h.context.siacGmailProvisionFromEditor_());
  assert.equal(res.dryRun, true);
  assert.equal(res.status, 'planned');
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.state.propWrites, 0);
  assertNoLeak(res);
});

test('Fase D 7.2 (2): siacGmailProvisionFromEditor_ con MODE="dry-run" ejecuta dry-run con 0 creaciones/escrituras', () => {
  const h = createGasHarness({ props: { SIAC_GMAIL_PROVISION_MODE: 'dry-run' } });
  const res = plain(h.context.siacGmailProvisionFromEditor_());
  assert.equal(res.dryRun, true);
  assert.equal(res.status, 'planned');
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.state.propWrites, 0);
  assertNoLeak(res);
});

test('Fase D 7.2 (3): siacGmailProvisionFromEditor_ con MODE inválido falla cerrado con PROVISION_CONFIG y 0 creaciones/escrituras', () => {
  for (const invalidMode of ['EXECUTE', '', 'prod']) {
    const h = createGasHarness({ props: { SIAC_GMAIL_PROVISION_MODE: invalidMode } });
    assert.throws(() => h.context.siacGmailProvisionFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 0);
    assert.equal(h.state.propWrites, 0);
  }
});

test('Fase D 7.2 (4): siacGmailProvisionExecuteFromEditor_ directo con MODE ausente -> PROVISION_CONFIG, 0 creaciones/escrituras', () => {
  const h = createGasHarness();
  assert.equal(h.props.has('SIAC_GMAIL_PROVISION_MODE'), false);
  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.state.propWrites, 0);
});

test('Fase D 7.2 (5): siacGmailProvisionExecuteFromEditor_ directo con MODE="dry-run" -> PROVISION_CONFIG, 0 creaciones/escrituras', () => {
  const h = createGasHarness({ props: { SIAC_GMAIL_PROVISION_MODE: 'dry-run' } });
  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
  assert.equal(h.state.driveCreateCalls, 0);
  assert.equal(h.state.propWrites, 0);
});

test('Fase D 7.2 (6): siacGmailProvisionExecuteFromEditor_ directo con MODE inválido -> PROVISION_CONFIG, 0 creaciones/escrituras', () => {
  for (const invalidMode of ['EXECUTE', '', 'prod', 'true']) {
    const h = createGasHarness({ props: { SIAC_GMAIL_PROVISION_MODE: invalidMode } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 0);
    assert.equal(h.state.propWrites, 0);
  }
});

test('Fase D 7.2 (7): siacGmailProvisionExecuteFromEditor_ con MODE="execute" aprovisiona con éxito', () => {
  const h = createExecuteHarness();
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor_());
  assert.equal(receipt.status, 'provisioned');
  assert.equal(receipt.ownerVerified, true);
  assert.equal(h.state.driveCreateCalls, 3);
  assert.ok(h.props.get('SIAC_GMAIL_SPREADSHEET_ID'));
  assert.ok(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID'));
  assert.ok(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID'));
  assertNoLeak(receipt);
});

test('Fase D 7.2 (8): siacGmailProvisionFromEditor_ con MODE="execute" aprovisiona con éxito', () => {
  const h = createExecuteHarness();
  const receipt = plain(h.context.siacGmailProvisionFromEditor_());
  assert.equal(receipt.status, 'provisioned');
  assert.equal(receipt.ownerVerified, true);
  assert.equal(h.state.driveCreateCalls, 3);
  assert.ok(h.props.get('SIAC_GMAIL_SPREADSHEET_ID'));
  assert.ok(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID'));
  assert.ok(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID'));
  assertNoLeak(receipt);
});

test('Fase D 7.2 (9): MODE alterado entre entrada y ScriptLock (TOCTOU) -> PROVISION_CONFIG, 0 creaciones/escrituras', () => {
  for (const mutatedMode of [null, 'dry-run', 'EXECUTE']) {
    const h = createExecuteHarness({
      state: {
        onLockAcquired: props => {
          if (mutatedMode === null) props.delete('SIAC_GMAIL_PROVISION_MODE');
          else props.set('SIAC_GMAIL_PROVISION_MODE', mutatedMode);
        },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 0);
    assert.equal(h.state.propWrites, 0);
    assert.equal(h.props.get('SIAC_GMAIL_PROVISION_STATE') ?? null, null);
  }
});

test('Fase D 7.2 (10): MODE alterado a mitad de ejecución (antes del 2o/3er create o antes de promover) -> PROVISION_CONFIG sin crear siguiente activo ni promover IDs parciales', () => {
  // a) Alterado después del 1er create (antes del 2o create)
  {
    const h = createExecuteHarness({
      state: {
        onAfterCreate: (_file, count) => {
          if (count === 1) h.props.set('SIAC_GMAIL_PROVISION_MODE', 'dry-run');
        },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 1);
    assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID') ?? null, null);
    assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID') ?? null, null);
    assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID') ?? null, null);
    const prov = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
    assert.equal(prov.roles.SHEET.status, 'verified');
    assert.equal(prov.roles.EVIDENCE.status, 'planned');
    assert.equal(prov.roles.DOCS.status, 'planned');
  }

  // b) Alterado después del 2o create (antes del 3er create)
  {
    const h = createExecuteHarness({
      state: {
        onAfterCreate: (_file, count) => {
          if (count === 2) h.props.delete('SIAC_GMAIL_PROVISION_MODE');
        },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 2);
    assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID') ?? null, null);
    assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID') ?? null, null);
    assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID') ?? null, null);
    const prov = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
    assert.equal(prov.roles.SHEET.status, 'verified');
    assert.equal(prov.roles.EVIDENCE.status, 'verified');
    assert.equal(prov.roles.DOCS.status, 'planned');
  }

  // c) Alterado después del 3er create (antes de promover)
  {
    const h = createExecuteHarness({
      state: {
        onAfterCreate: (_file, count) => {
          if (count === 3) h.props.set('SIAC_GMAIL_PROVISION_MODE', 'dry-run');
        },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 3);
    assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID') ?? null, null);
    assert.equal(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID') ?? null, null);
    assert.equal(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID') ?? null, null);
  }
});

test('Fase D 7.2 (11): Execute con MODE="execute" pero banderas inválidas o identidad incorrecta -> denegado sin creaciones', () => {
  for (const [k, v] of [
    ['SIAC_GMAIL_ENABLED', 'true'],
    ['SIAC_GMAIL_SETUP_ENABLED', 'false'],
    ['SIAC_GMAIL_DOCS_EXPORT_ENABLED', 'true'],
    ['SIAC_GMAIL_PROVISION_ENABLED', 'false'],
  ]) {
    const h = createExecuteHarness({ props: { [k]: v } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(h.state.driveCreateCalls, 0);
    assert.equal(h.state.propWrites, 0);
  }

  for (const stateOverride of [
    { activeEmail: OTHER_EMAIL },
    { effectiveEmail: OTHER_EMAIL },
    { activeEmail: undefined },
  ]) {
    const h = createExecuteHarness({ state: stateOverride });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_DENIED');
    assert.equal(h.state.driveCreateCalls, 0);
    assert.equal(h.state.propWrites, 0);
  }
});

test('Fase D 7.2 (12): ReconcileFromEditor_ y ResetPendingFromEditor_ exitosos con MODE en null o "dry-run"', () => {
  // Reconcile (incluyendo promoción final cuando todos los roles quedan verificados) con MODE null y 'dry-run'
  for (const modeAfter of [null, 'dry-run']) {
    const h = createExecuteHarness({
      state: {
        onAfterCreate: (_file, count) => {
          if (count === 3) h.state.failNextGet = { code: 503, message: 'Backend error' };
        },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    if (modeAfter === null) h.props.delete('SIAC_GMAIL_PROVISION_MODE');
    else h.props.set('SIAC_GMAIL_PROVISION_MODE', modeAfter);

    const rec = plain(h.context.siacGmailProvisionReconcileFromEditor_());
    assert.equal(rec.status, 'provisioned');
    assert.equal(h.state.driveCreateCalls, 3);
    assert.ok(h.props.get('SIAC_GMAIL_SPREADSHEET_ID'));
    assert.ok(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID'));
    assert.ok(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID'));
    assertNoLeak(rec);
  }

  // ResetPending exitoso con MODE null y 'dry-run'
  for (const modeAfter of [null, 'dry-run']) {
    const h = createExecuteHarness({ state: { failNextCreate: { code: 504, message: 'timeout' } } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor_(), err => err.code === 'PROVISION_UNAVAILABLE');
    if (modeAfter === null) h.props.delete('SIAC_GMAIL_PROVISION_MODE');
    else h.props.set('SIAC_GMAIL_PROVISION_MODE', modeAfter);
    h.props.set('SIAC_GMAIL_PROVISION_RESET_PENDING', 'true');

    const reset = plain(h.context.siacGmailProvisionResetPendingFromEditor_());
    assert.equal(reset.status, 'reset');
    assert.deepEqual(reset.resetRoles, ['SHEET']);
    assertNoLeak(reset);
  }
});

test('Fase D 7.2 (13): DryRunFromEditor_ y VerifyFromEditor_ en solo lectura incluso con MODE="execute" / null / "dry-run" (0 creaciones/escrituras)', () => {
  const sId = 'existing_sheet_id_00000001';
  const eId = 'existing_evidence_id_00001';
  const dId = 'existing_docs_id_000000001';

  for (const mode of ['execute', null, 'dry-run']) {
    // DryRunFromEditor_ sin IDs previos
    {
      const extraProps = mode === null ? {} : { SIAC_GMAIL_PROVISION_MODE: mode };
      const h = createGasHarness({ props: extraProps });
      const res = plain(h.context.siacGmailProvisionDryRunFromEditor_());
      assert.equal(res.dryRun, true);
      assert.equal(res.status, 'planned');
      assert.equal(h.state.driveCreateCalls, 0);
      assert.equal(h.state.propWrites, 0);
      assertNoLeak(res);
    }

    // VerifyFromEditor_ con IDs existentes verificables
    {
      const extraProps = mode === null ? {} : { SIAC_GMAIL_PROVISION_MODE: mode };
      const h = createGasHarness({
        props: {
          ...extraProps,
          SIAC_GMAIL_SPREADSHEET_ID: sId,
          SIAC_GMAIL_EVIDENCE_FOLDER_ID: eId,
          SIAC_GMAIL_DOCS_FOLDER_ID: dId,
        },
      });
      h.seedAsset(sId, 'SHEET');
      h.seedAsset(eId, 'EVIDENCE');
      h.seedAsset(dId, 'DOCS');
      const res = plain(h.context.siacGmailProvisionVerifyFromEditor_());
      assert.equal(res.status, 'verified');
      assert.equal(res.ownerVerified, true);
      assert.equal(h.state.driveCreateCalls, 0);
      assert.equal(h.state.propWrites, 0);
      assertNoLeak(res);
    }
  }
});

// --- Alternativa B: Wrappers públicos de editor E6, E8 y E10 ---

test('Alternativa B (E6): los 5 wrappers públicos de GmailProvision.gs funcionan con 0 args, rechazan argumentos y fallan cerrado', () => {
  // 1) DryRun wrapper: éxito con 0 args y rechazo con argumentos
  {
    const h = createGasHarness();
    const res = plain(h.context.siacGmailProvisionDryRunFromEditor());
    assert.equal(res.dryRun, true);
    assert.equal(res.status, 'planned');
    assert.equal(h.state.driveCreateCalls, 0);
    assert.equal(h.state.propWrites, 0);

    assert.throws(() => h.context.siacGmailProvisionDryRunFromEditor('extra'), err => err.code === 'PROVISION_DENIED');
    assert.throws(() => h.context.siacGmailProvisionDryRunFromEditor(undefined), err => err.code === 'PROVISION_DENIED');
  }

  // 2) Execute wrapper: falla cerrado sin MODE=execute, con argumentos o identidad inválida; éxito con MODE=execute
  {
    const hNoExec = createGasHarness();
    assert.throws(() => hNoExec.context.siacGmailProvisionExecuteFromEditor(), err => err.code === 'PROVISION_CONFIG');
    assert.equal(hNoExec.state.driveCreateCalls, 0);

    const hBadUser = createExecuteHarness({ state: { activeEmail: OTHER_EMAIL } });
    assert.throws(() => hBadUser.context.siacGmailProvisionExecuteFromEditor(), err => err.code === 'PROVISION_DENIED');
    assert.equal(hBadUser.state.driveCreateCalls, 0);

    const hOk = createExecuteHarness();
    assert.throws(() => hOk.context.siacGmailProvisionExecuteFromEditor('arg'), err => err.code === 'PROVISION_DENIED');
    assert.equal(hOk.state.driveCreateCalls, 0);

    const receipt = plain(hOk.context.siacGmailProvisionExecuteFromEditor());
    assert.equal(receipt.status, 'provisioned');
    assert.equal(hOk.state.driveCreateCalls, 3);
    assertNoLeak(receipt);
  }

  // 3) Verify wrapper: éxito con IDs válidos, fallo cerrado sin IDs y rechazo con argumentos
  {
    const hMissing = createGasHarness();
    assert.throws(() => hMissing.context.siacGmailProvisionVerifyFromEditor(), err => err.code === 'PROVISION_CONFIG');

    const sId = 'existing_sheet_id_00000001';
    const eId = 'existing_evidence_id_00001';
    const dId = 'existing_docs_id_000000001';
    const hOk = createGasHarness({
      props: {
        SIAC_GMAIL_SPREADSHEET_ID: sId,
        SIAC_GMAIL_EVIDENCE_FOLDER_ID: eId,
        SIAC_GMAIL_DOCS_FOLDER_ID: dId,
      },
    });
    hOk.seedAsset(sId, 'SHEET');
    hOk.seedAsset(eId, 'EVIDENCE');
    hOk.seedAsset(dId, 'DOCS');
    assert.throws(() => hOk.context.siacGmailProvisionVerifyFromEditor(null), err => err.code === 'PROVISION_DENIED');
    const verified = plain(hOk.context.siacGmailProvisionVerifyFromEditor());
    assert.equal(verified.status, 'verified');
    assert.equal(verified.ownerVerified, true);
  }

  // 4) Reconcile wrapper: falla cerrado sin estado, rechaza argumentos, éxito cuando reconcilia pendiente
  {
    const hEmpty = createGasHarness();
    assert.throws(() => hEmpty.context.siacGmailProvisionReconcileFromEditor(), err => err.code === 'PROVISION_CONFIG');

    const h = createExecuteHarness({
      state: {
        onAfterCreate: (_file, count) => {
          if (count === 3) h.state.failNextGet = { code: 503, message: 'Backend error' };
        },
      },
    });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor(), err => err.code === 'PROVISION_UNAVAILABLE');
    h.props.set('SIAC_GMAIL_PROVISION_MODE', 'dry-run');
    assert.throws(() => h.context.siacGmailProvisionReconcileFromEditor('arg'), err => err.code === 'PROVISION_DENIED');
    const rec = plain(h.context.siacGmailProvisionReconcileFromEditor());
    assert.equal(rec.status, 'provisioned');
  }

  // 5) ResetPending wrapper: falla cerrado sin bandera RESET_PENDING, rechaza argumentos, éxito al resetear pendiente sin recurso
  {
    const h = createExecuteHarness({ state: { failNextCreate: { code: 504, message: 'timeout' } } });
    assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor(), err => err.code === 'PROVISION_UNAVAILABLE');
    h.props.delete('SIAC_GMAIL_PROVISION_MODE');
    assert.throws(() => h.context.siacGmailProvisionResetPendingFromEditor(), err => err.code === 'PROVISION_CONFIG');
    assert.throws(() => h.context.siacGmailProvisionResetPendingFromEditor(123), err => err.code === 'PROVISION_DENIED');
    h.props.set('SIAC_GMAIL_PROVISION_RESET_PENDING', 'true');
    const reset = plain(h.context.siacGmailProvisionResetPendingFromEditor());
    assert.equal(reset.status, 'reset');
    assert.deepEqual(reset.resetRoles, ['SHEET']);
  }
});

let cachedOperationalGs = null;
function getOperationalGs() {
  if (!cachedOperationalGs) {
    cachedOperationalGs = stage42.buildPackage()
      .filter(f => f.name.endsWith('.gs'))
      .map(f => ({ name: f.name, source: f.bytes.toString('utf8') }));
  }
  return cachedOperationalGs;
}

function createSetupEditorGuardHarness(overrides = {}) {
  const props = new Map(Object.entries({
    SIAC_GMAIL_OWNER_EMAIL: OWNER,
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_DOCS_EXPORT_ENABLED: 'false',
    ...overrides.props,
  }));
  for (const [k, v] of [...props.entries()]) {
    if (v === null) props.delete(k);
  }
  const state = {
    activeEmail: OWNER,
    effectiveEmail: OWNER,
    calls: [],
    ...overrides.state,
  };
  const properties = {
    getProperty: key => (props.has(key) ? props.get(key) : null),
  };
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => properties },
    Session: {
      getActiveUser: () => (state.activeEmail === undefined ? undefined : { getEmail: () => state.activeEmail }),
      getEffectiveUser: () => (state.effectiveEmail === undefined ? undefined : { getEmail: () => state.effectiveEmail }),
    },
  });
  for (const { name, source } of getOperationalGs()) {
    vm.runInContext(source, context, { filename: name });
  }
  vm.runInContext(fs.readFileSync(setupEditorGsPath, 'utf8'), context, { filename: 'GmailSetupEditor.gs' });

  const privateNames = [
    'siacGmailInitializeFromEditor_',
    'siacGmailReconcileFromEditor_',
    'siacGmailBootstrapInviteFromEditor_',
    'siacGmailBootstrapCandidateFromEditor_',
    'siacGmailBootstrapBindFromEditor_',
    'siacGmailBootstrapCancelFromEditor_',
    'siacGmailBootstrapBindReceiptFromEditor_',
    'siacGmailRecoverAdminAdmissionFromEditor_',
  ];
  for (const fn of privateNames) {
    context[fn] = function spy() {
      state.calls.push({ fn, args: arguments.length });
      return { ok: true, fn };
    };
  }
  return { context, props, state };
}

test('Alternativa B (E8/E10): GmailSetupEditor.gs valida guard estricto para los 8 wrappers y no usa Drive.Files.create ni logs', () => {
  const setupSource = fs.readFileSync(setupEditorGsPath, 'utf8');
  assert.doesNotMatch(setupSource, /Drive\.Files\.create/);
  assert.doesNotMatch(setupSource, /Logger\.log|console\.log/);

  const wrappers = [
    { name: 'siacGmailSetupInitializeFromEditor', target: 'siacGmailInitializeFromEditor_', mode: 'paused' },
    { name: 'siacGmailSetupReconcileFromEditor', target: 'siacGmailReconcileFromEditor_', mode: 'paused' },
    { name: 'siacGmailSetupBootstrapInviteFromEditor', target: 'siacGmailBootstrapInviteFromEditor_', mode: 'any-setup' },
    { name: 'siacGmailSetupBootstrapCandidateFromEditor', target: 'siacGmailBootstrapCandidateFromEditor_', mode: 'enabled' },
    { name: 'siacGmailSetupBootstrapBindFromEditor', target: 'siacGmailBootstrapBindFromEditor_', mode: 'enabled' },
    { name: 'siacGmailSetupBootstrapCancelFromEditor', target: 'siacGmailBootstrapCancelFromEditor_', mode: 'any-setup' },
    { name: 'siacGmailSetupBootstrapBindReceiptFromEditor', target: 'siacGmailBootstrapBindReceiptFromEditor_', mode: 'any-setup' },
    { name: 'siacGmailSetupRecoverAdminAdmissionFromEditor', target: 'siacGmailRecoverAdminAdmissionFromEditor_', mode: 'any-setup' },
  ];

  for (const w of wrappers) {
    // 1) Éxito según modo permitido (y con PROVISION_ENABLED null/'false', PROVISION_MODE null/'dry-run')
    const allowedEnabledValues = w.mode === 'paused' ? ['false'] : w.mode === 'enabled' ? ['true'] : ['false', 'true'];
    for (const enabledVal of allowedEnabledValues) {
      for (const [provEn, provMode] of [[null, null], ['false', 'dry-run']]) {
        const h = createSetupEditorGuardHarness({
          props: {
            SIAC_GMAIL_ENABLED: enabledVal,
            SIAC_GMAIL_PROVISION_ENABLED: provEn,
            SIAC_GMAIL_PROVISION_MODE: provMode,
          },
        });
        const res = plain(h.context[w.name]());
        assert.deepEqual(res, { ok: true, fn: w.target });
        assert.deepEqual(h.state.calls, [{ fn: w.target, args: 0 }]);
      }
    }

    // 2) Rechazo si se pasan argumentos
    {
      const validEnabled = w.mode === 'enabled' ? 'true' : 'false';
      const h = createSetupEditorGuardHarness({ props: { SIAC_GMAIL_ENABLED: validEnabled } });
      assert.throws(() => h.context[w.name]('unexpected'), /GMAIL_AUTH_DENIED/);
      assert.throws(() => h.context[w.name](undefined), /GMAIL_AUTH_DENIED/);
      assert.equal(h.state.calls.length, 0);
    }

    // 3) Rechazo por modo incompatible de SIAC_GMAIL_ENABLED
    const disallowedEnabled = w.mode === 'paused' ? ['true', null, 'yes']
      : w.mode === 'enabled' ? ['false', null, 'yes']
        : [null, 'yes', ''];
    for (const badEnabled of disallowedEnabled) {
      const h = createSetupEditorGuardHarness({ props: { SIAC_GMAIL_ENABLED: badEnabled } });
      assert.throws(() => h.context[w.name](), /GMAIL_AUTH_DENIED/);
      assert.equal(h.state.calls.length, 0);
    }

    // 4) Rechazo por identidad activa/efectiva, OWNER_EMAIL, SETUP_ENABLED, DOCS_EXPORT_ENABLED o aprovisionamiento armado
    const baseValid = { SIAC_GMAIL_ENABLED: w.mode === 'enabled' ? 'true' : 'false' };
    for (const stateOverride of [
      { activeEmail: OTHER_EMAIL },
      { effectiveEmail: OTHER_EMAIL },
      { activeEmail: undefined },
      { effectiveEmail: undefined },
      { activeEmail: 'Pilot.Custodian@gmail.com' },
    ]) {
      const h = createSetupEditorGuardHarness({ props: baseValid, state: stateOverride });
      assert.throws(() => h.context[w.name](), /GMAIL_AUTH_DENIED/);
      assert.equal(h.state.calls.length, 0);
    }

    for (const badProps of [
      { SIAC_GMAIL_OWNER_EMAIL: null },
      { SIAC_GMAIL_OWNER_EMAIL: '' },
      { SIAC_GMAIL_OWNER_EMAIL: 'Pilot.Custodian@gmail.com' },
      { SIAC_GMAIL_OWNER_EMAIL: 'custodian@ucc.edu.co' },
      { SIAC_GMAIL_SETUP_ENABLED: 'false' },
      { SIAC_GMAIL_SETUP_ENABLED: null },
      { SIAC_GMAIL_DOCS_EXPORT_ENABLED: 'true' },
      { SIAC_GMAIL_DOCS_EXPORT_ENABLED: null },
      { SIAC_GMAIL_PROVISION_ENABLED: 'true' },
      { SIAC_GMAIL_PROVISION_ENABLED: 'invalid' },
      { SIAC_GMAIL_PROVISION_MODE: 'execute' },
      { SIAC_GMAIL_PROVISION_MODE: 'other' },
    ]) {
      const h = createSetupEditorGuardHarness({ props: { ...baseValid, ...badProps } });
      assert.throws(() => h.context[w.name](), /GMAIL_AUTH_DENIED/);
      assert.equal(h.state.calls.length, 0);
    }
  }
});

test('Alternativa B (E8/E10): flujo real integrado de inicialización y bootstrap usando los wrappers de GmailSetupEditor.gs', () => {
  const { createHmac } = require('node:crypto');
  const spreadsheetId = 'privateWorkbook_00000001';
  const evidenceFolderId = 'privateEvidence_00000001';
  const docsFolderId = 'privateDocs_00000000001';
  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_DOCS_EXPORT_ENABLED: 'false',
    SIAC_GMAIL_PROVISION_ENABLED: 'false',
    SIAC_GMAIL_PROVISION_MODE: 'dry-run',
    SIAC_GMAIL_OWNER_EMAIL: OWNER,
    SIAC_GMAIL_SPREADSHEET_ID: spreadsheetId,
    SIAC_GMAIL_JOURNAL_ID: JOURNAL_ID,
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: evidenceFolderId,
    SIAC_GMAIL_DOCS_FOLDER_ID: docsFolderId,
    SIAC_GMAIL_SECRET: '15'.repeat(32),
    SIAC_GMAIL_OAUTH_CLIENT_ID: 'sample.apps.googleusercontent.com',
    SIAC_GMAIL_OAUTH_CLIENT_SECRET: 'only-a-test-secret',
    SIAC_GMAIL_OAUTH_REDIRECT_URI: 'https://script.google.com/macros/s/sample/exec',
    SIAC_GMAIL_POLICY_JSON: '{"separateDuties":true,"allowCoassignment":false,"requiredSectionIds":[]}',
  }));
  const state = { locked: false, sheets: [], metadata: [], serial: 0, now: Date.now() };
  const properties = {
    getProperty: key => (props.has(key) ? props.get(key) : null),
    getProperties: () => Object.fromEntries(props),
    setProperty: (key, value) => { assert.equal(state.locked, true); props.set(key, String(value)); },
    deleteProperty: key => { assert.equal(state.locked, true); props.delete(key); },
  };
  function write(batch) {
    const sheets = plain(state.sheets);
    const metadata = plain(state.metadata);
    for (const r of batch) {
      if (r.addSheet) {
        const sp = r.addSheet.properties;
        sheets.push({ properties: { sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 }, ...sp }, data: [{ rowData: [] }] });
      } else if (r.createDeveloperMetadata) {
        metadata.push(r.createDeveloperMetadata.developerMetadata);
      } else if (r.updateCells) {
        const { start, rows } = r.updateCells;
        const grid = sheets.find(s => s.properties.sheetId === start.sheetId).data[0].rowData;
        for (let i = 0; i < rows.length; i++) {
          while (grid.length <= start.rowIndex + i) grid.push({ values: [] });
          grid[start.rowIndex + i].values.splice(start.columnIndex, rows[i].values.length, ...rows[i].values);
        }
      } else if (r.addProtectedRange) {
        const protection = r.addProtectedRange.protectedRange;
        sheets.find(s => s.properties.sheetId === protection.range.sheetId).protectedRanges = [protection];
      }
    }
    state.sheets = sheets;
    state.metadata = metadata;
  }
  const gas = vm.createContext({
    Date: class extends Date { static now() { return state.now; } },
    PropertiesService: { getScriptProperties: () => properties },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { assert.equal(state.locked, false); state.locked = true; return true; },
        releaseLock: () => { assert.equal(state.locked, true); state.locked = false; },
      }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => OWNER }),
      getEffectiveUser: () => ({ getEmail: () => OWNER }),
    },
    Drive: {
      Files: {
        get: id => ({
          id,
          mimeType: id === spreadsheetId ? 'application/vnd.google-apps.spreadsheet' : 'application/vnd.google-apps.folder',
          ownedByMe: true,
          shared: false,
          trashed: false,
          owners: [{ emailAddress: OWNER, permissionId: 'owner-perm-1' }],
        }),
      },
      Permissions: {
        list: () => ({ permissions: [{ id: 'owner-perm-1', emailAddress: OWNER, role: 'owner', type: 'user' }] }),
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest()),
      computeHmacSha256Signature: (bytes, key) => Array.from(createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest()),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url'),
      newBlob: value => ({ getBytes: () => Array.from(Buffer.from(value)) }),
      getUuid: () => `00000000-0000-4000-8000-${String(++state.serial).padStart(12, '0')}`,
    },
    Sheets: {
      Spreadsheets: {
        get: (id, { ranges } = {}) => {
          assert.equal(id, spreadsheetId);
          return plain({
            sheets: ranges
              ? ranges.map(r => state.sheets.find(s => s.properties.title === r.split('!')[0])).filter(Boolean)
              : state.sheets.map(s => ({ properties: s.properties })),
            developerMetadata: state.metadata,
          });
        },
        batchUpdate: ({ requests }, id) => {
          assert.equal(id, spreadsheetId);
          write(plain(requests));
          return { replies: requests.map(() => ({})) };
        },
      },
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: title => {
          const sheet = state.sheets.find(s => s.properties.title === title);
          return sheet && {
            getSheetId: () => sheet.properties.sheetId,
            getLastRow: () => sheet.data[0].rowData.length,
            getLastColumn: () => Math.max(0, ...sheet.data[0].rowData.map(row => row.values.length)),
          };
        },
      }),
    },
  });
  for (const { name, bytes } of stage42.buildPackage()) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  vm.runInContext(fs.readFileSync(setupEditorGsPath, 'utf8'), gas, { filename: 'GmailSetupEditor.gs' });

  // E8: Initialize + Reconcile en pausa
  const initRes = plain(gas.siacGmailSetupInitializeFromEditor());
  assert.equal(initRes.status, 'initialized');
  const recRes = plain(gas.siacGmailSetupReconcileFromEditor());
  assert.equal(recRes.status, 'clear');

  // E10: Invite en pausa, Cancel en pausa, re-Invite con nuevo candidato en pausa, Candidate + Bind en enabled, Receipt y RecoverAdminAdmission
  props.set('SIAC_GMAIL_BOOTSTRAP_INVITE_JSON', JSON.stringify({ requestId: 'inv-cancel-1', email: 'p1.cancelled@gmail.com' }));
  const firstInvite = plain(gas.siacGmailSetupBootstrapInviteFromEditor());
  assert.ok(firstInvite.principalId);

  props.set('SIAC_GMAIL_BOOTSTRAP_CANCEL_JSON', JSON.stringify({ requestId: 'cancel-1', principalId: firstInvite.principalId }));
  const cancelled = plain(gas.siacGmailSetupBootstrapCancelFromEditor());
  assert.equal(cancelled.action, 'bootstrapCancel');

  props.set('SIAC_GMAIL_BOOTSTRAP_INVITE_JSON', JSON.stringify({ requestId: 'inv-2', email: 'p1.admin@gmail.com' }));
  const invite = plain(gas.siacGmailSetupBootstrapInviteFromEditor());
  assert.ok(invite.principalId);

  // Candidate/Bind bloqueados mientras está pausado
  assert.throws(() => gas.siacGmailSetupBootstrapCandidateFromEditor(), /GMAIL_AUTH_DENIED/);
  assert.throws(() => gas.siacGmailSetupBootstrapBindFromEditor(), /GMAIL_AUTH_DENIED/);

  // Abrir ventana E10 (ENABLED='true')
  props.set('SIAC_GMAIL_ENABLED', 'true');
  const rt = gas.siacGmailRuntime_();
  rt.transaction(store => rt.registry.observe(store, {
    issuer: 'https://accounts.google.com', email: 'p1.admin@gmail.com', sub: 'p1-sub-123',
  }));

  const candidate = plain(gas.siacGmailSetupBootstrapCandidateFromEditor());
  assert.equal(candidate.principalId, invite.principalId);
  assert.equal(candidate.observation.sub, 'p1-sub-123');

  props.set('SIAC_GMAIL_BOOTSTRAP_BIND_JSON', JSON.stringify({
    requestId: 'bind-2', principalId: invite.principalId, sub: 'p1-sub-123',
  }));
  const bound = plain(gas.siacGmailSetupBootstrapBindFromEditor());
  assert.equal(bound.action, 'bootstrapBind');

  const receipt = plain(gas.siacGmailSetupBootstrapBindReceiptFromEditor());
  assert.equal(receipt.action, 'bootstrapBind');
  assert.equal(receipt.replayed, true);

  state.now += 25 * 60 * 60 * 1000;
  props.set('SIAC_GMAIL_RECOVER_ADMIN_ADMISSION_JSON', JSON.stringify({
    requestId: 'recover-1', principalId: invite.principalId, sub: 'p1-sub-123',
  }));
  const recovered = plain(gas.siacGmailSetupRecoverAdminAdmissionFromEditor());
  assert.equal(recovered.action, 'recoverAdminAdmission');
  assert.ok(recovered.admissionCode);
});

test('Alternativa B (CLI): dry-run, --stage-temp, manifest y verifyReceipt validan editor-setup-payload y rechazan fugas de GmailSetupEditor.gs', t => {
  const cli = require(provisionCliPath);

  // 1) dry-run reporta los campos de setupEditor
  const dry = cli.dryRun({ access: 'ANYONE' });
  assert.equal(dry.setupEditorFileCount, 42);
  assert.equal(dry.setupEditorAccess, 'MYSELF');
  assert.match(dry.setupEditorBundleSha256, /^[a-f0-9]{64}$/);
  assert.equal(dry.setupHelpersExcludedFromA4, true);

  // 2) --stage-temp escribe editor-setup-payload/ (42 MYSELF) y lo registra en provision-manifest.json
  const base = scratch(t);
  const outDir = path.join(base, 'prov-altb');
  const staged = cli.stageTemp(outDir, { access: 'ANYONE', ownerEmail: OWNER });
  assert.equal(staged.setupEditorFileCount, 42);
  assert.equal(staged.setupEditorAccess, 'MYSELF');
  assert.match(staged.setupEditorBundleSha256, /^[a-f0-9]{64}$/);
  assert.equal(staged.setupHelpersExcludedFromA4, true);

  const setupDir = path.join(outDir, 'editor-setup-payload');
  const a3Dir = path.join(outDir, 'a3-provision-payload');
  const a4Dir = path.join(outDir, 'a4-operational-payload');
  const setupFiles = fs.readdirSync(setupDir).sort();
  const a3Files = fs.readdirSync(a3Dir).sort();
  const a4Files = fs.readdirSync(a4Dir).sort();

  assert.equal(setupFiles.length, 42);
  assert.ok(setupFiles.includes('GmailSetupEditor.gs'));
  assert.equal(setupFiles.includes('GmailProvision.gs'), false);
  assert.equal(a3Files.includes('GmailSetupEditor.gs'), false);
  assert.equal(a4Files.includes('GmailSetupEditor.gs'), false);
  for (const name of a4Files) {
    assert.doesNotMatch(fs.readFileSync(path.join(a4Dir, name), 'utf8'), /siacGmailSetup/);
  }
  const setupManifest = JSON.parse(fs.readFileSync(path.join(setupDir, 'appsscript.json'), 'utf8'));
  assert.equal(setupManifest.webapp.access, 'MYSELF');

  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'provision-manifest.json'), 'utf8'));
  assert.equal(manifest.packages.editorSetupPayload.fileCount, 42);
  assert.equal(manifest.packages.editorSetupPayload.access, 'MYSELF');
  assert.equal(manifest.packages.editorSetupPayload.includesSetupHelper, true);
  assert.equal(manifest.packages.editorSetupPayload.bundleSha256, staged.setupEditorBundleSha256);

  // 3) verifyReceipt rechaza finalDir con GmailSetupEditor.gs o referencia a siacGmailSetup
  const h = createExecuteHarness();
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor());
  const receiptPath = path.join(base, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  const manifestPath = path.join(outDir, 'provision-manifest.json');

  const okVerify = cli.verifyReceipt({ receiptPath, manifestPath, finalDir: a4Dir });
  assert.equal(okVerify.status, 'verified');

  const leakedSetupFileDir = path.join(base, 'leaked-setup-file');
  fs.cpSync(a4Dir, leakedSetupFileDir, { recursive: true });
  fs.writeFileSync(path.join(leakedSetupFileDir, 'GmailSetupEditor.gs'), '// leaked');
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath, finalDir: leakedSetupFileDir }),
    err => err.code === 'VERIFY_FAILED'
  );

  const leakedSetupRefDir = path.join(base, 'leaked-setup-ref');
  fs.cpSync(a4Dir, leakedSetupRefDir, { recursive: true });
  fs.appendFileSync(path.join(leakedSetupRefDir, 'Domain.gs'), '\n// siacGmailSetupLeak\n');
  assert.throws(
    () => cli.verifyReceipt({ receiptPath, manifestPath, finalDir: leakedSetupRefDir }),
    err => err.code === 'VERIFY_FAILED'
  );
});

test('E6 permissionDetails: WorkspaceDrive staged acepta inherited:true solo para propietario privado en Mi unidad', () => {
  const cli = require(provisionCliPath);
  const { assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');
  const pkgs = cli.buildPackages({ access: 'MYSELF' });
  const stagedWs = stage42.buildPackage().find(f => f.name === 'WorkspaceDrive.gs').bytes.toString('utf8');
  for (const bundle of [pkgs.a3Files, pkgs.setupEditorFiles, pkgs.a4Files]) {
    const wsFile = bundle.find(f => f.name === 'WorkspaceDrive.gs');
    assert.ok(wsFile);
    assert.equal(wsFile.bytes.toString('utf8'), stagedWs);
    assert.equal(assertGasCompatibility(bundle).ok, true);
  }

  for (const permissionDetails of [
    [{ inherited: true }, { inherited: false }],
    [{ inherited: true }],
  ]) {
    const h = createGasHarness();
    const sheetId = 'private_sheet_perm_00001';
    const folderId = 'private_folder_perm_0001';
    const ownerPerm = {
      id: 'owner-perm-1',
      emailAddress: OWNER,
      type: 'user',
      role: 'owner',
      permissionDetails,
    };
    h.seedAsset(sheetId, 'SHEET', {
      driveId: undefined,
      ownedByMe: true,
      shared: false,
      acl: [ownerPerm],
    });
    h.seedAsset(folderId, 'EVIDENCE', {
      driveId: undefined,
      ownedByMe: true,
      shared: false,
      acl: [ownerPerm],
    });

    assert.doesNotThrow(() => h.context.siacWorkspaceDrivePrivateClaimsWorkbook_({
      spreadsheetId: sheetId,
      ownerEmail: OWNER,
    }));
    const folder = plain(h.context.siacWorkspaceDrivePrivateFolder_(folderId, OWNER));
    assert.equal(folder.id, folderId);
  }
});

test('E6 permissionDetails: rechaza (EVIDENCE_UNAVAILABLE) detalles inválidos, compartido, driveId, grupo/no-owner o vista published', () => {
  const sheetId = 'bad_sheet_perm_000000001';
  const folderId = 'bad_folder_perm_00000001';
  const cases = [
    { name: 'detalle vacío {}', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{}] }] },
    { name: 'detalle null', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [null] }] },
    { name: 'inherited no booleano', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: 'yes' }] }] },
    { name: 'shared === true', shared: true, acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: true }] }] },
    { name: 'driveId definido', driveId: '0ASharedDrive000001', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: true }] }] },
    { name: 'ownedByMe === false', ownedByMe: false, acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: true }] }] },
    { name: 'type group', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'group', role: 'owner', permissionDetails: [{ inherited: true }] }] },
    { name: 'permiso extra group', acl: [
      { id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: true }] },
      { id: 'group-perm-2', emailAddress: 'grp@googlegroups.com', type: 'group', role: 'reader', permissionDetails: [{ inherited: true }] },
    ] },
    { name: 'role !== owner', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'writer', permissionDetails: [{ inherited: true }] }] },
    { name: 'permiso extra writer', acl: [
      { id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: true }] },
      { id: 'user-perm-2', emailAddress: OTHER_EMAIL, type: 'user', role: 'writer', permissionDetails: [{ inherited: true }] },
    ] },
    { name: 'vista published en acl', acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', view: 'published', permissionDetails: [{ inherited: true }] }] },
    { name: 'vista published en file.permissions', permissions: [{ id: 'owner-perm-1', view: 'published' }], acl: [{ id: 'owner-perm-1', emailAddress: OWNER, type: 'user', role: 'owner', permissionDetails: [{ inherited: true }] }] },
  ];

  for (const c of cases) {
    const h = createGasHarness();
    const extra = {
      ...(c.shared !== undefined ? { shared: c.shared } : {}),
      ...(c.driveId !== undefined ? { driveId: c.driveId } : {}),
      ...(c.ownedByMe !== undefined ? { ownedByMe: c.ownedByMe } : {}),
      ...(c.permissions !== undefined ? { permissions: c.permissions } : {}),
      acl: c.acl,
    };
    h.seedAsset(sheetId, 'SHEET', extra);
    h.seedAsset(folderId, 'EVIDENCE', extra);

    assert.throws(
      () => h.context.siacWorkspaceDrivePrivateClaimsWorkbook_({ spreadsheetId: sheetId, ownerEmail: OWNER }),
      err => err.code === 'EVIDENCE_UNAVAILABLE',
      `Esperaba EVIDENCE_UNAVAILABLE para SHEET en caso: ${c.name}`
    );
    assert.throws(
      () => h.context.siacWorkspaceDrivePrivateFolder_(folderId, OWNER),
      err => err.code === 'EVIDENCE_UNAVAILABLE',
      `Esperaba EVIDENCE_UNAVAILABLE para FOLDER en caso: ${c.name}`
    );
  }
});

test('E6 recuperación real: Execute fallido con SHEET pending (role.id !== null) -> Reconcile con permissionDetails -> Execute completa EVIDENCE y DOCS bajo mismo parentId', () => {
  const h = createExecuteHarness({
    state: {
      onAfterCreate: (file, count) => {
        file.acl = [{
          id: 'owner-perm-1',
          emailAddress: OWNER,
          type: 'user',
          role: 'owner',
          permissionDetails: [{ inherited: true }, { inherited: false }],
        }];
        if (count === 1) {
          h.state.failNextGet = { code: 503, message: 'Backend error' };
        }
      },
    },
  });

  // Primer Execute crea SHEET, guarda role.id y falla antes de verificar
  assert.throws(() => h.context.siacGmailProvisionExecuteFromEditor(), err => err.code === 'PROVISION_UNAVAILABLE');
  assert.equal(h.state.driveCreateCalls, 1);
  const provPending = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
  assert.equal(provPending.roles.SHEET.status, 'pending');
  assert.ok(provPending.roles.SHEET.id);
  const sheetId = provPending.roles.SHEET.id;
  assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID') ?? null, null);

  // Reconcile verifica el SHEET con permissionDetails: [{ inherited: true }, { inherited: false }]
  const rec = plain(h.context.siacGmailProvisionReconcileFromEditor());
  assert.equal(rec.status, 'reconciled');
  assert.deepEqual(rec.reconciledRoles, ['SHEET']);
  assert.deepEqual(rec.remainingRoles, ['EVIDENCE', 'DOCS']);
  assertNoLeak(rec);

  const provReconciled = JSON.parse(h.props.get('SIAC_GMAIL_PROVISION_STATE'));
  assert.equal(provReconciled.roles.SHEET.status, 'verified');
  assert.equal(provReconciled.roles.SHEET.parentId, MY_DRIVE_ROOT);

  // Segundo Execute crea EVIDENCE y DOCS bajo el mismo parentId, promueve los 3 IDs y retorna provisioned
  const receipt = plain(h.context.siacGmailProvisionExecuteFromEditor());
  assert.equal(receipt.status, 'provisioned');
  assert.equal(receipt.ownerVerified, true);
  assert.equal(h.state.driveCreateCalls, 3);
  assert.deepEqual(h.state.createResources[1].parents, [MY_DRIVE_ROOT]);
  assert.deepEqual(h.state.createResources[2].parents, [MY_DRIVE_ROOT]);
  assert.equal(h.props.get('SIAC_GMAIL_SPREADSHEET_ID'), sheetId);
  assert.ok(h.props.get('SIAC_GMAIL_EVIDENCE_FOLDER_ID'));
  assert.ok(h.props.get('SIAC_GMAIL_DOCS_FOLDER_ID'));
  assertNoLeak(receipt);
});

function createSetupRegistryLocationHarness({
  locationTransform = loc => ({ ...loc, locationType: 'SPREADSHEET' }),
  onBeforeSetProperty = null,
} = {}) {
  const { createHmac } = require('node:crypto');
  const cli = require(provisionCliPath);
  const { assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');
  const pkgs = cli.buildPackages({ access: 'MYSELF' });
  const stagedReg = stage42.buildPackage().find(f => f.name === 'GmailRegistrySheets.gs').bytes.toString('utf8');
  const setupReg = pkgs.setupEditorFiles.find(f => f.name === 'GmailRegistrySheets.gs').bytes.toString('utf8');
  assert.equal(setupReg, stagedReg);
  assert.equal(assertGasCompatibility(pkgs.setupEditorFiles).ok, true);
  assert.equal(assertGasCompatibility(pkgs.a4Files).ok, true);

  const spreadsheetId = 'privateWorkbook_regloc_001';
  const evidenceFolderId = 'privateEvidence_regloc_001';
  const docsFolderId = 'privateDocs_regloc_000001';
  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_DOCS_EXPORT_ENABLED: 'false',
    SIAC_GMAIL_PROVISION_ENABLED: 'false',
    SIAC_GMAIL_PROVISION_MODE: 'dry-run',
    SIAC_GMAIL_OWNER_EMAIL: OWNER,
    SIAC_GMAIL_SPREADSHEET_ID: spreadsheetId,
    SIAC_GMAIL_JOURNAL_ID: JOURNAL_ID,
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: evidenceFolderId,
    SIAC_GMAIL_DOCS_FOLDER_ID: docsFolderId,
    SIAC_GMAIL_SECRET: '17'.repeat(32),
    SIAC_GMAIL_OAUTH_CLIENT_ID: 'sample.apps.googleusercontent.com',
    SIAC_GMAIL_OAUTH_CLIENT_SECRET: 'only-a-test-secret',
    SIAC_GMAIL_OAUTH_REDIRECT_URI: 'https://script.google.com/macros/s/sample/exec',
    SIAC_GMAIL_POLICY_JSON: '{"separateDuties":true,"allowCoassignment":false,"requiredSectionIds":[]}',
  }));
  const state = { locked: false, sheets: [], metadata: [], serial: 0, now: Date.now() };
  const properties = {
    getProperty: key => (props.has(key) ? props.get(key) : null),
    getProperties: () => Object.fromEntries(props),
    setProperty: (key, value) => {
      assert.equal(state.locked, true);
      if (onBeforeSetProperty) onBeforeSetProperty(key, String(value), props, state);
      props.set(key, String(value));
    },
    deleteProperty: key => { assert.equal(state.locked, true); props.delete(key); },
  };
  function write(batch) {
    const sheets = plain(state.sheets);
    const metadata = plain(state.metadata);
    for (const r of batch) {
      if (r.addSheet) {
        const sp = r.addSheet.properties;
        sheets.push({ properties: { sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 }, ...sp }, data: [{ rowData: [] }] });
      } else if (r.createDeveloperMetadata) {
        const dm = plain(r.createDeveloperMetadata.developerMetadata);
        if (dm.location && locationTransform) dm.location = locationTransform(dm.location, dm);
        metadata.push(dm);
      } else if (r.updateCells) {
        const { start, rows } = r.updateCells;
        const grid = sheets.find(s => s.properties.sheetId === start.sheetId).data[0].rowData;
        for (let i = 0; i < rows.length; i++) {
          while (grid.length <= start.rowIndex + i) grid.push({ values: [] });
          grid[start.rowIndex + i].values.splice(start.columnIndex, rows[i].values.length, ...rows[i].values);
        }
      } else if (r.addProtectedRange) {
        const protection = r.addProtectedRange.protectedRange;
        sheets.find(s => s.properties.sheetId === protection.range.sheetId).protectedRanges = [protection];
      }
    }
    state.sheets = sheets;
    state.metadata = metadata;
  }
  const gas = vm.createContext({
    Date: class extends Date { static now() { return state.now; } },
    PropertiesService: { getScriptProperties: () => properties },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { assert.equal(state.locked, false); state.locked = true; return true; },
        releaseLock: () => { assert.equal(state.locked, true); state.locked = false; },
      }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => OWNER }),
      getEffectiveUser: () => ({ getEmail: () => OWNER }),
    },
    Drive: {
      Files: {
        get: id => ({
          id,
          mimeType: id === spreadsheetId ? 'application/vnd.google-apps.spreadsheet' : 'application/vnd.google-apps.folder',
          ownedByMe: true,
          shared: false,
          trashed: false,
          owners: [{ emailAddress: OWNER, permissionId: 'owner-perm-1' }],
        }),
      },
      Permissions: {
        list: () => ({ permissions: [{ id: 'owner-perm-1', emailAddress: OWNER, role: 'owner', type: 'user' }] }),
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      Charset: { UTF_8: 'UTF-8' },
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value).digest()),
      computeHmacSha256Signature: (bytes, key) => Array.from(createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest()),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url'),
      newBlob: value => ({ getBytes: () => Array.from(Buffer.from(value)) }),
      getUuid: () => `00000000-0000-4000-8000-${String(++state.serial).padStart(12, '0')}`,
    },
    Sheets: {
      Spreadsheets: {
        get: (id, { ranges } = {}) => {
          assert.equal(id, spreadsheetId);
          return plain({
            sheets: ranges
              ? ranges.map(r => state.sheets.find(s => s.properties.title === r.split('!')[0])).filter(Boolean)
              : state.sheets.map(s => ({ properties: s.properties })),
            developerMetadata: state.metadata,
          });
        },
        batchUpdate: ({ requests }, id) => {
          assert.equal(id, spreadsheetId);
          write(plain(requests));
          return { replies: requests.map(() => ({})) };
        },
      },
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: title => {
          const sheet = state.sheets.find(s => s.properties.title === title);
          return sheet && {
            getSheetId: () => sheet.properties.sheetId,
            getLastRow: () => sheet.data[0].rowData.length,
            getLastColumn: () => Math.max(0, ...sheet.data[0].rowData.map(row => row.values.length)),
          };
        },
      }),
    },
  });
  for (const { name, bytes } of pkgs.setupEditorFiles) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  return { gas, props, state, spreadsheetId };
}

test('GmailRegistrySheets staged: acepta location { spreadsheet: true, locationType: "SPREADSHEET" } y { spreadsheet: true } en initialize() y reanudación con steps.length === 3', () => {
  // 1) Sheets v4: location incluye locationType: 'SPREADSHEET'; interrupción antes de avanzar step 4 -> reanudación con steps.length === 3 y SIAC_GMAIL_REGISTRY_ANCHOR ya presente
  let interrupted = false;
  const hV4 = createSetupRegistryLocationHarness({
    locationTransform: loc => ({ ...loc, locationType: 'SPREADSHEET' }),
    onBeforeSetProperty: (key, value) => {
      if (!interrupted && key === 'SIAC_GMAIL_INSTALL_MANIFEST') {
        const outer = JSON.parse(value);
        const manifest = JSON.parse(outer.text);
        if (manifest.steps.length === 4) {
          interrupted = true;
          throw new Error('INTERRUPTED_BEFORE_STEP4');
        }
      }
    },
  });
  assert.throws(() => hV4.gas.siacGmailSetupInitializeFromEditor(), /GMAIL_AUTH_DENIED/);
  assert.equal(interrupted, true);
  assert.ok(hV4.props.get('SIAC_GMAIL_REGISTRY_ANCHOR'));
  const manifestBeforeResume = JSON.parse(JSON.parse(hV4.props.get('SIAC_GMAIL_INSTALL_MANIFEST')).text);
  assert.equal(manifestBeforeResume.steps.length, 3);
  assert.equal(hV4.props.get('SIAC_GMAIL_READY') ?? null, null);
  const sgregMeta = hV4.state.metadata.find(m => m.metadataKey === 'sgreg');
  assert.deepEqual(sgregMeta.location, { spreadsheet: true, locationType: 'SPREADSHEET' });

  const resumed = plain(hV4.gas.siacGmailSetupInitializeFromEditor());
  assert.equal(resumed.status, 'initialized');
  const manifestAfterResume = JSON.parse(JSON.parse(hV4.props.get('SIAC_GMAIL_INSTALL_MANIFEST')).text);
  assert.equal(manifestAfterResume.steps.length, 4);
  assert.ok(hV4.props.get('SIAC_GMAIL_READY'));

  // 2) Forma compacta { spreadsheet: true } también completa initialize() hasta { status: 'initialized' }
  const hCompact = createSetupRegistryLocationHarness({
    locationTransform: () => ({ spreadsheet: true }),
  });
  const compactInit = plain(hCompact.gas.siacGmailSetupInitializeFromEditor());
  assert.equal(compactInit.status, 'initialized');
});

test('GmailRegistrySheets staged: rechaza (GMAIL_AUTH_DENIED) si location tiene spreadsheet !== true, locationType !== "SPREADSHEET", o claves extra', () => {
  const invalidLocations = [
    { name: 'spreadsheet false', location: { spreadsheet: false } },
    { name: 'spreadsheet string', location: { spreadsheet: 'true' } },
    { name: 'sin spreadsheet', location: { locationType: 'SPREADSHEET' } },
    { name: 'location null', location: null },
    { name: 'locationType SHEET', location: { spreadsheet: true, locationType: 'SHEET' } },
    { name: 'locationType null', location: { spreadsheet: true, locationType: null } },
    { name: 'clave extra sheetId', location: { spreadsheet: true, sheetId: 2030000000 } },
    { name: 'clave extra sheetId con locationType', location: { spreadsheet: true, locationType: 'SPREADSHEET', sheetId: 2030000000 } },
    { name: 'clave extra dimensionRange', location: { spreadsheet: true, locationType: 'SPREADSHEET', dimensionRange: { sheetId: 2030000000, dimension: 'ROWS', startIndex: 0, endIndex: 1 } } },
  ];

  for (const c of invalidLocations) {
    let interrupted = false;
    const h = createSetupRegistryLocationHarness({
      locationTransform: loc => ({ ...loc }),
      onBeforeSetProperty: (key, value) => {
        if (!interrupted && key === 'SIAC_GMAIL_INSTALL_MANIFEST') {
          const manifest = JSON.parse(JSON.parse(value).text);
          if (manifest.steps.length === 4) {
            interrupted = true;
            throw new Error('INTERRUPTED_BEFORE_STEP4');
          }
        }
      },
    });
    assert.throws(() => h.gas.siacGmailSetupInitializeFromEditor(), /GMAIL_AUTH_DENIED/);
    assert.equal(interrupted, true);
    const sgreg = h.state.metadata.find(m => m.metadataKey === 'sgreg');
    assert.ok(sgreg);
    sgreg.location = c.location;

    assert.throws(
      () => h.gas.siacGmailSetupInitializeFromEditor(),
      /GMAIL_AUTH_DENIED/,
      `Esperaba GMAIL_AUTH_DENIED para caso: ${c.name}`
    );
  }
});
