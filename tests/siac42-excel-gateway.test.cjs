'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { packageFiles } = require('../scripts/stage-siac41-gmail.cjs');
const { zipStore } = require('../scripts/export-local-zip.cjs');
const { transform } = require('../profiles/gmail42/integration/staging.cjs');
const { transformRegistry } = require('../profiles/gmail42/integration/registry.cjs');

const root = path.join(__dirname, '..');
const copy = value => JSON.parse(JSON.stringify(value));
const hash = text => createHash('sha256').update(text).digest('base64url');
const grant = { role: 'reader', programId: 'prog' };
const ownerEmail = 'pilot.owner@gmail.com';

function files() {
  const base = transform(packageFiles().map(({ name, source }) => ({ name, bytes: readFileSync(source) })));
  const staged = new Map(base.map(({ name, bytes }) => [name, bytes.toString('utf8')]));
  for (const name of ['Siac42Bridge', 'Siac42Hierarchy', 'Siac42Planning', 'Siac42UsersExcel', 'Siac42ExcelGateway']) {
    staged.set(`${name}.gs`, readFileSync(path.join(root, 'profiles/gmail42/src', `${name}.gs`), 'utf8'));
  }
  const { transformExcel } = require('../profiles/gmail42/integration/excel.cjs');
  return transformExcel(staged);
}

// Small XML/ZIP doubles for the Apps Script boundary; the real validator
// validates the archive and the real UsersExcel parser interprets the cells.
function parseXml(xml) {
  const stack = [], namespace = uri => ({ getURI: () => uri });
  let root;
  for (const part of xml.match(/<[^>]+>|[^<]+/g)) {
    if (part.startsWith('<?')) continue;
    if (part.startsWith('</')) { stack.pop(); continue; }
    const parent = stack.at(-1);
    if (!part.startsWith('<')) { if (parent) parent.text += part; continue; }
    const qname = /^<([\w:.-]+)/.exec(part)[1], split = name => name.split(':').length === 1
      ? ['', name] : name.split(':');
    const attrs = [...part.matchAll(/([\w:.-]+)="([^"]*)"/g)];
    const scopes = new Map(parent?.scopes);
    for (const [, key, value] of attrs) {
      if (key === 'xmlns') scopes.set('', value);
      else if (key.startsWith('xmlns:')) scopes.set(key.slice(6), value);
    }
    const [prefix, name] = split(qname);
    const node = { scopes, children: [], text: '', getName: () => name,
      getNamespace: () => namespace(scopes.get(prefix)), getChildren: () => node.children,
      getText: () => node.text, getAttribute(key, ns) {
        const hit = attrs.find(([, name]) => {
          const [p, label] = split(name);
          return label === key && (ns ? p && scopes.get(p) === ns.getURI() : !p);
        });
        return hit ? { getValue: () => hit[2] } : null;
      } };
    if (parent) parent.children.push(node); else root = node;
    if (!part.endsWith('/>')) stack.push(node);
  }
  return { getRootElement: () => root };
}

function unzip(bytes) {
  const entries = [];
  for (let p = 0; bytes.readUInt32LE(p) === 0x04034b50;) {
    const end = p + 30 + bytes.readUInt16LE(p + 26);
    const from = end + bytes.readUInt16LE(p + 28), next = from + bytes.readUInt32LE(p + 18);
    entries.push([bytes.toString('utf8', p + 30, end), bytes.subarray(from, next)]);
    p = next;
  }
  return entries;
}

function fixture() {
  const events = [], cache = new Map(), sessions = new Map(), programIds = new Set(['prog']);
  let held = false, serial = 0, now = 1700000000000, unzips = 0, fence = false, failure;
  const blob = (raw, _, name) => ({ getBytes: () => Array.from(Buffer.from(raw)),
    getDataAsString: () => Buffer.from(raw).toString('utf8'), getName: () => name });
  const platformCache = { get: key => {
    assert.ok(held);
    const value = cache.get(key);
    return value?.expiresAt > now ? value.raw : null;
  }, put(key, raw, ttl) { assert.ok(held); cache.set(key, { raw, expiresAt: now + 1000 * ttl }); } };
  const gas = vm.createContext({
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (alg, data) => Array.from(createHash(alg).update(Buffer.from(data)).digest(), b => b << 24 >> 24),
      newBlob: blob, zip: blobs => blob(zipStore(blobs.map(b => [b.getName(), Buffer.from(b.getBytes())]))),
      unzip(b) { unzips++; assert.equal(held, false); return unzip(Buffer.from(b.getBytes())).map(([n, x]) => blob(x, null, n)); },
      base64Encode: x => Buffer.from(x).toString('base64'),
      base64Decode: x => Array.from(Buffer.from(x, 'base64')),
    },
    XmlService: { parse: parseXml, getNamespace: uri => ({ getURI: () => uri }) },
  });
  for (const [name, body] of files()) {
    if (name.endsWith('.gs')) vm.runInContext(body, gas, { filename: name });
  }
  const random = purpose => hash(`${purpose}/${++serial}`);
  const registry = gas.siacGmailRegistry_({
    ownerEmail, now: () => now, random, digest: hash, requireEditor() {},
    validateExcelBind: (_, grants) => grants.every(g => g.role === 'admin' || programIds.has(g.programId)),
    read() { assert.ok(held); return copy(events); },
    append(_, ordinal, event) {
      assert.ok(held);
      assert.equal(ordinal, events.length + 1);
      if (failure === 'uncertain') { fence = true; throw new Error('provider secret'); }
      events.push(copy(event));
      if (failure === 'lost-reply') { throw new Error('provider secret'); }
    },
  });
  const settings = { ownerEmail, secret: 'privatecustodyid-test' };
  function runtime() {
    const store = {};
    return {
      config: settings, registry, requireConfig() {},
      auth: { session(token, current) { assert.ok(held); assert.equal(current, store); return sessions.get(token); } },
      transaction(work) {
        assert.equal(held, false);
        if (fence) throw new Error('unreconciled provider secret');
        held = true;
        try { return work(store); } finally { held = false; }
      },
      planningJournal() { assert.ok(held); return { programs: new Map([...programIds].map(id => [id, { id }])), reports: new Map() }; },
      excelPreview(current) {
        assert.equal(store, current);
        return gas.siac42ExcelPreviewPort_(platformCache, {
          authScope: hash('oauth'), now: () => now, random,
          mac: (key, value) => createHmac('sha256', 'synthetic-volatile-mac').update(`${key}:${value}`).digest('base64url'),
          requireOpen() { assert.ok(held); },
        });
      },
    };
  }
  const txn = fn => runtime().transaction(fn);
  const mutate = (authority, action, input) => txn(s => registry.mutate(s, authority,
    { requestId: random('request'), action, ...input }));
  const lookup = id => txn(s => registry.principal(s, id));
  const user = id => txn(s => copy(registry.state(s).principals.get(id)));
  const observe = (email, sub) => txn(s => registry.observe(s, { issuer: 'https://accounts.google.com', email, sub }));
  function admittedAdmin() {
    const { principalId } = mutate({ editor: true }, 'bootstrapInvite', { email: 'admin@gmail.com' });
    observe('admin@gmail.com', 'admin-sub');
    mutate({ editor: true }, 'bootstrapBind', { principalId, sub: 'admin-sub' });
    return lookup(principalId);
  }
  function session(principal) {
    const token = random('session');
    sessions.set(token, principal);
    return token;
  }
  const admin = admittedAdmin(), token = session(admin);
  const rpc = (name, payload, actor = token) => copy(gas.siacEnvelope_(() =>
    gas.siacGmailRpc_(runtime(), name, payload, actor)));
  function run(name, payload, actor = token) {
    const response = rpc(name, payload, actor);
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.data;
  }
  function workbook(data) {
    const template = run('siac42UsersTemplate', {});
    const xml = data.map((row, index) => {
      const n = index + 2;
      return `<row r="${n}">${row.map((cell, i) =>
        `<c r="${'ABCDEF'[i]}${n}" t="inlineStr"><is><t>${cell}</t></is></c>`).join('')}</row>`;
    }).join('');
    const parts = unzip(Buffer.from(template.base64, 'base64')).map(([name, bytes]) =>
      [name, name === 'xl/worksheets/sheet1.xml'
        ? Buffer.from(bytes.toString().replace('</sheetData>', `${xml}</sheetData>`)) : bytes]);
    return { fileName: 'usuarios.xlsx', base64: zipStore(parts).toString('base64') };
  }
  const confirm = preview => ({ previewId: preview.previewId, reviewed: true });
  return { gas, rpc, run, workbook, confirm, events, cache, programIds, admin, session, lookup, user, mutate, observe,
    unzips: () => unzips, advance: ms => { now += ms; }, failure: mode => { failure = mode; },
    list: () => txn(s => copy([...registry.state(s).principals.values()])),
    admission: code => txn(s => registry.admission(s, hash(code))),
  };
}

test('la plantilla y carga Excel requieren admin Google; los campos RPC son exactos', () => {
  const f = fixture();
  const payload = f.workbook([['Nombre', 'lector@gmail.com', 'reader', 'prog']]);
  const fake = hash('no-session');
  assert.equal(f.rpc('siac42UsersTemplate', {}, fake).error.code, 'USERS_ADMIN_REQUIRED');
  assert.equal(f.rpc('siac42UsersPreview', payload, fake).error.code, 'USERS_ADMIN_REQUIRED');
  assert.equal(f.unzips(), 0);
  assert.equal(f.rpc('siac42UsersTemplate', { token: 'injected' }).error.code, 'INVALID_INPUT');
  assert.equal(f.rpc('siac42UsersPreview', { ...payload, version: 2 }).error.code, 'INVALID_INPUT');
  const preview = f.run('siac42UsersPreview', payload);
  assert.equal(preview.canApply, true);
  assert.deepEqual(preview.rows[0], { rowNumbers: [2], status: 'new', name: 'Nombre', email: 'lector@gmail.com',
    grants: [grant], existing: null, issues: [] });
  assert.equal(f.cache.size, 1);
  assert.equal(f.events.length, 3);
  assert.equal(f.rpc('siac42UsersApply', { ...f.confirm(preview), grants: [] }).error.code, 'INVALID_INPUT');
  assert.equal(f.rpc('siac42UsersApply', { previewId: preview.previewId, reviewed: false }).error.code, 'USERS_REVIEW_REQUIRED');
});

test('confirmar en otra ejecución registra un solo batch, recupera el recibo sin caché y no activa pendientes', () => {
  const f = fixture();
  const preview = f.run('siac42UsersPreview', f.workbook([
    ['Lector de prueba', 'lector@gmail.com', 'reader', 'prog'], ['Otra persona', 'otro@gmail.com', 'admin'],
  ]));
  const command = f.confirm(preview);
  const receipt = { previewId: preview.previewId, created: 2, updated: 0, unchanged: 0 };
  assert.deepEqual(f.run('siac42UsersApply', command), receipt);
  assert.equal(f.events.length, 4);
  assert.equal(f.events.at(-1).action, 'excelRosterBatch');
  f.cache.clear();
  assert.deepEqual(f.run('siac42UsersApply', command), receipt);
  assert.equal(f.events.length, 4);
  const p = f.list().find(p => p.email === 'lector@gmail.com');
  assert.equal(p.name, 'Lector de prueba');
  assert.equal(p.status, 'pending');
  assert.equal(p.active, false);
  assert.equal(p.admission, null);
  assert.deepEqual(p.grants, []);
  assert.deepEqual(p.intendedGrants, [grant]);
  assert.equal(f.gas.siacGmailGrant_(p, 'reader', 'prog'), false);
  assert.equal(f.observe(p.email, 'verified-sub'), null);
  assert.equal(f.user(p.id).observation, null);
  const issued = f.run('registryMutate', { action: 'issueAdmission', principalId: p.id, requestId: hash('issue') });
  assert.equal(f.admission(issued.admissionCode).id, p.id);
  assert.equal(f.observe(p.email, 'verified-sub'), null);
  assert.equal(f.user(p.id).active, false);
  const other = f.list().find(p => p.email === 'otro@gmail.com');
  assert.equal(f.gas.siacGmailGrant_(other, 'admin'), false);
  f.programIds.clear();
  assert.equal(f.rpc('registryMutate', { action: 'bind', principalId: p.id, requestId: hash('bind-stale') }).ok, false);
  f.programIds.add('prog');
  f.run('registryMutate', { action: 'bind', principalId: p.id, requestId: hash('bind') });
  assert.equal(f.user(p.id).name, p.name);
  assert.deepEqual(copy(f.lookup(p.id).grants), [grant]);
});

test('las versiones y el catálogo vigentes rechazan todo el lote, y una edición nominal conserva la ACL', () => {
  const f = fixture();
  const email = 'lector@gmail.com';
  const { principalId: id } = f.mutate(f.admin, 'preregister', { email });
  const issued = f.mutate(f.admin, 'issueAdmission', { principalId: id });
  f.observe(email, 'verified-sub');
  f.mutate(f.admin, 'bind', { principalId: id, sub: 'verified-sub' });
  f.mutate(f.admin, 'setGrants', { principalId: id, grants: [grant] });
  const before = f.user(id);
  const preview = f.run('siac42UsersPreview', f.workbook([
    ['Cambio', email, 'admin'], ['Alta', 'nuevo@gmail.com', 'reader', 'prog'],
  ]));
  const edit = f.run('siac42UsersPreviewEdit', { id, name: 'Sólo nombre' });
  assert.deepEqual(f.run('siac42UsersApply', f.confirm(edit)), { previewId: edit.previewId, created: 0, updated: 1, unchanged: 0 });
  const renamed = f.user(id);
  assert.equal(renamed.epoch, before.epoch);
  assert.deepEqual(renamed.grants, before.grants);
  assert.equal(f.admission(issued.admissionCode).id, id);
  assert.equal(f.rpc('siac42UsersApply', f.confirm(preview)).error.code, 'USERS_PREVIEW_STALE');
  assert.equal(f.list().length, 2);
  const catalog = f.run('siac42UsersPreview', f.workbook([['Alta', 'nuevo@gmail.com', 'reader', 'prog']]));
  f.programIds.clear();
  assert.equal(f.rpc('siac42UsersApply', f.confirm(catalog)).error.code, 'USERS_PREVIEW_STALE');
  assert.equal(f.list().length, 2);
  const access = f.run('siac42UsersPreview', f.workbook([['Sólo nombre', email, 'admin']]));
  f.run('siac42UsersApply', f.confirm(access));
  assert.equal(f.user(id).epoch, renamed.epoch + 1);
  assert.deepEqual(f.user(id).identity, renamed.identity);
  assert.deepEqual(f.user(id).grants, [{ role: 'admin' }]);
  const secondAdmin = f.session(f.lookup(id));
  assert.equal(f.rpc('siac42UsersApply', f.confirm(access), secondAdmin).error.code, 'USERS_PREVIEW_NOT_FOUND');
});

test('un fallo incierto no confirma ni regenera el evento; una respuesta perdida recupera sólo el recibo existente', () => {
  const f = fixture();
  const preview = f.run('siac42UsersPreview', f.workbook([['Alta', 'nuevo@gmail.com', 'reader', 'prog']]));
  f.failure('lost-reply');
  assert.equal(f.rpc('siac42UsersApply', f.confirm(preview)).error.code, 'USERS_PORT');
  assert.equal(f.events.length, 4);
  assert.equal(f.run('siac42UsersApply', f.confirm(preview)).created, 1);
  assert.equal(f.events.length, 4);
  const next = f.run('siac42UsersPreview', f.workbook([['Otra alta', 'otro@gmail.com', 'reader', 'prog']]));
  f.failure('uncertain');
  for (let i = 0; i < 2; i++) {
    const result = f.rpc('siac42UsersApply', f.confirm(next));
    assert.equal(result.error.code, 'USERS_PORT');
    assert.doesNotMatch(JSON.stringify(result), /provider secret/);
  }
  assert.equal(f.events.length, 4);
});

test('una vista vencida o adulterada no escribe; un conflicto de alias no se puede confirmar', () => {
  const f = fixture();
  f.mutate(f.admin, 'preregister', { email: 'new.member@gmail.com' });
  const alias = f.run('siac42UsersPreview', f.workbook([['Alias', 'newmember@gmail.com', 'reader', 'prog']]));
  assert.equal(alias.canApply, false);
  assert.equal(f.rpc('siac42UsersApply', f.confirm(alias)).error.code, 'USERS_PREVIEW_BLOCKED');
  const payload = f.workbook([['Alta', 'otro@gmail.com', 'reader', 'prog']]);
  const preview = f.run('siac42UsersPreview', payload);
  const latest = [...f.cache.values()].at(-1);
  latest.raw = latest.raw.replace('otro@gmail.com', 'cambiado@gmail.com');
  assert.equal(f.rpc('siac42UsersApply', f.confirm(preview)).error.code, 'USERS_PREVIEW_NOT_FOUND');
  const expired = f.run('siac42UsersPreview', payload);
  f.advance(15 * 60 * 1000);
  assert.equal(f.rpc('siac42UsersApply', f.confirm(expired)).error.code, 'USERS_PREVIEW_NOT_FOUND');
  assert.equal(f.events.length, 4);
});

test('apply sin cambios reales retorna recibo con unchanged sin escribir evento', () => {
  const f = fixture();
  const initial = f.run('siac42UsersPreview', f.workbook([['Lector Uno', 'lector@gmail.com', 'reader', 'prog']]));
  f.run('siac42UsersApply', f.confirm(initial));
  const before = f.events.length;
  const noop = f.run('siac42UsersPreview', f.workbook([['Lector Uno', 'lector@gmail.com', 'reader', 'prog']]));
  assert.equal(noop.canApply, true);
  const receipt = f.run('siac42UsersApply', f.confirm(noop));
  assert.deepEqual(receipt, { previewId: noop.previewId, created: 0, updated: 0, unchanged: 1 });
  assert.equal(f.events.length, before);
});

test('siac42PlanningHistory proyecta excelRosterBatch con principalId resuelto, nombre redactado y filtro opcional', () => {
  const f = fixture();
  const first = f.run('siac42UsersPreview', f.workbook([
    ['Persona privatecustodyid-test', 'uno@gmail.com', 'reader', 'prog'],
    ['Persona Dos', 'dos@gmail.com', 'admin'],
  ]));
  f.run('siac42UsersApply', f.confirm(first));
  const uno = f.list().find(p => p.email === 'uno@gmail.com');
  const dos = f.list().find(p => p.email === 'dos@gmail.com');
  const all = f.run('siac42PlanningHistory', {});
  const batches = all.items.filter(item => item.action === 'excelRosterBatch');
  assert.equal(batches.length, 2);
  const itemUno = batches.find(item => item.principalId === uno.id);
  const itemDos = batches.find(item => item.principalId === dos.id);
  assert.ok(itemUno && itemDos);
  assert.doesNotMatch(itemUno.name, /privatecustodyid-test/);
  assert.match(itemUno.name, /^Persona /);
  assert.deepEqual(itemUno.grants, [grant]);
  assert.deepEqual(itemDos.grants, [{ role: 'admin' }]);
  assert.doesNotMatch(JSON.stringify(batches), /uno@gmail\.com|dos@gmail\.com/);
  const filtered = f.run('siac42PlanningHistory', { principalId: uno.id });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].principalId, uno.id);
});

test('siac42UsersPreview bloquea altas que superarían SIAC_GMAIL_REGISTRY_USERS_ (16)', () => {
  const f = fixture();
  const rows = Array.from({ length: 16 }, (_, i) => [`Usuario ${i + 1}`, `u${i + 1}@gmail.com`, 'reader', 'prog']);
  const preview = f.run('siac42UsersPreview', f.workbook(rows));
  assert.equal(preview.canApply, false);
  assert.ok(preview.rows.some(row => row.status === 'conflict' && row.issues.includes('registry-capacity')));
  assert.equal(f.rpc('siac42UsersApply', f.confirm(preview)).error.code, 'USERS_PREVIEW_BLOCKED');
});

test('E2E con buildPackage() y siacGmailRuntime_() real ejecuta Excel -> observe -> bind y rechaza programa eliminado', () => {
  const { buildPackage } = require('../scripts/stage-siac42-gmail.cjs');
  const pkg = buildPackage();
  const owner = 'pilot.owner@gmail.com';
  const props = new Map(Object.entries({
    SIAC_GMAIL_ENABLED: 'false',
    SIAC_GMAIL_SETUP_ENABLED: 'true',
    SIAC_GMAIL_OWNER_EMAIL: owner,
    SIAC_GMAIL_SPREADSHEET_ID: 'privateWorkbookSynthetic01',
    SIAC_GMAIL_JOURNAL_ID: 'protectedJournalSynthetic01',
    SIAC_GMAIL_EVIDENCE_FOLDER_ID: 'privateEvidenceSynthetic01',
    SIAC_GMAIL_DOCS_FOLDER_ID: 'privateDocsSynthetic01',
    SIAC_GMAIL_SECRET: '15'.repeat(32),
    SIAC_GMAIL_OAUTH_CLIENT_ID: 'sample.apps.googleusercontent.com',
    SIAC_GMAIL_OAUTH_CLIENT_SECRET: 'only-a-test-secret',
    SIAC_GMAIL_OAUTH_REDIRECT_URI: 'https://script.google.com/macros/s/sample/exec',
    SIAC_GMAIL_POLICY_JSON: '{"separateDuties":true,"allowCoassignment":false,"requiredSectionIds":[]}',
  }));
  const state = {
    active: owner, effective: owner, locked: false, now: 1700000000000,
    sheets: [], metadata: [], cache: new Map(),
  };
  let serial = 0;
  const blob = (raw, _, name) => ({
    getBytes: () => Array.from(Buffer.from(raw), b => b << 24 >> 24),
    getDataAsString: () => Buffer.from(raw).toString('utf8'),
    getName: () => name,
  });
  function write(batch) {
    const sheets = copy(state.sheets), metadata = copy(state.metadata);
    for (const r of batch) {
      if (r.addSheet) {
        sheets.push({ properties: { sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 },
          ...r.addSheet.properties }, data: [{ rowData: [] }] });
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
  const properties = {
    getProperty: key => props.get(key) ?? null,
    getProperties: () => Object.fromEntries(props),
    setProperty: (key, value) => { assert.ok(state.locked); props.set(key, value); },
    deleteProperty: key => { assert.ok(state.locked); props.delete(key); },
  };
  const gas = vm.createContext({
    Date: class extends Date { static now() { return state.now; } },
    PropertiesService: { getScriptProperties: () => properties },
    CacheService: { getScriptCache: () => ({
      get: key => { const v = state.cache.get(key); return v?.expiresAt > state.now ? v.raw : null; },
      put: (key, raw, ttl) => { state.cache.set(key, { raw, expiresAt: state.now + ttl * 1000 }); },
    }) },
    LockService: { getScriptLock: () => ({
      tryLock: () => { assert.equal(state.locked, false); state.locked = true; return true; },
      releaseLock: () => { assert.equal(state.locked, true); state.locked = false; },
    }) },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.active }),
      getEffectiveUser: () => ({ getEmail: () => state.effective }),
    },
    Drive: {
      Files: { get(id) {
        assert.equal(state.locked, false);
        const type = id === props.get('SIAC_GMAIL_SPREADSHEET_ID') ? 'spreadsheet' : 'folder';
        return { id, mimeType: `application/vnd.google-apps.${type}`, ownedByMe: true, shared: false,
          trashed: false, owners: [{ emailAddress: owner, permissionId: 'owner-perm' }] };
      } },
      Permissions: { list: () => ({ permissions: [{ id: 'owner-perm', emailAddress: owner, role: 'owner', type: 'user' }] }) },
    },
    Sheets: { Spreadsheets: {
      get(id, { ranges } = {}) {
        assert.ok(state.locked);
        assert.equal(id, props.get('SIAC_GMAIL_SPREADSHEET_ID'));
        return copy({
          sheets: ranges
            ? ranges.map(range => state.sheets.find(s => s.properties.title === range.split('!')[0])).filter(Boolean)
            : state.sheets.map(s => ({ properties: s.properties })),
          developerMetadata: state.metadata,
        });
      },
      batchUpdate({ requests }) {
        assert.ok(state.locked);
        write(copy(requests));
        return { replies: requests.map(() => ({})) };
      },
    } },
    SpreadsheetApp: { openById: () => ({ getSheetByName: title => {
      const sheet = state.sheets.find(s => s.properties.title === title);
      return sheet && { getSheetId: () => sheet.properties.sheetId, getLastRow: () => sheet.data[0].rowData.length,
        getLastColumn: () => Math.max(0, ...sheet.data[0].rowData.map(row => row.values.length)) };
    } }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, data) => Array.from(createHash(alg).update(Buffer.from(data)).digest(), b => b << 24 >> 24),
      computeHmacSha256Signature: (bytes, key) => Array.from(
        createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest(), b => b << 24 >> 24),
      base64Encode: bytes => Buffer.from(bytes).toString('base64'),
      base64Decode: str => Array.from(Buffer.from(str, 'base64'), b => b << 24 >> 24),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url'),
      newBlob: blob,
      zip: blobs => blob(zipStore(blobs.map(b => [b.getName(), Buffer.from(b.getBytes())]))),
      unzip: b => unzip(Buffer.from(b.getBytes())).map(([n, x]) => blob(x, null, n)),
      getUuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    },
    XmlService: { parse: parseXml, getNamespace: uri => ({ getURI: () => uri }) },
  });
  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  gas.siacGmailInitializeFromEditor_();
  const { principalId: adminId } = gas.siacGmailBootstrapInviteFromEditor_({
    requestId: 'boot-invite-1', email: 'admin@gmail.com',
  });
  props.set('SIAC_GMAIL_ENABLED', 'true');
  const rt = gas.siacGmailRuntime_();
  rt.transaction(store => rt.registry.observe(store, {
    issuer: 'https://accounts.google.com', email: 'admin@gmail.com', sub: 'admin-sub',
  }));
  gas.siacGmailBootstrapBindFromEditor_({ requestId: 'boot-bind-1', principalId: adminId, sub: 'admin-sub' });
  const adminToken = rt.transaction(store => {
    const p = rt.registry.principal(store, adminId);
    const token = rt.auth.sessionForTest ?? hash('admin-sess');
    return { p, token };
  });
  // Issue real session token via auth.session override only on auth lookup (not registry!).
  const realSessions = new Map([[adminToken.token, adminToken.p]]);
  const realRuntime = { ...rt, auth: { session: (tok, s) => { assert.ok(state.locked); return realSessions.get(tok) ?? null; } } };
  const rpc = (action, payload) => copy(gas.siacEnvelope_(() => gas.siacGmailRpc_(realRuntime, action, payload, adminToken.token)));
  const run = (action, payload) => {
    const res = rpc(action, payload);
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.data;
  };
  const prog1 = run('createProgram', { name: 'Programa Real 1' });
  const prog2 = run('createProgram', { name: 'Programa Real 2' });
  const tpl = run('siac42UsersTemplate', {});
  const buildXlsx = rows => {
    const xml = rows.map((row, idx) => `<row r="${idx + 2}">${row.map((cell, i) =>
      `<c r="${'ABCDEF'[i]}${idx + 2}" t="inlineStr"><is><t>${cell}</t></is></c>`).join('')}</row>`).join('');
    const parts = unzip(Buffer.from(tpl.base64, 'base64')).map(([name, bytes]) =>
      [name, name === 'xl/worksheets/sheet1.xml' ? Buffer.from(bytes.toString().replace('</sheetData>', `${xml}</sheetData>`)) : bytes]);
    return { fileName: 'usuarios.xlsx', base64: zipStore(parts).toString('base64') };
  };
  const preview = run('siac42UsersPreview', buildXlsx([
    ['Usuario Uno', 'u1@gmail.com', 'reader', prog1.id],
    ['Usuario Dos', 'u2@gmail.com', 'reader', prog2.id],
  ]));
  assert.equal(preview.canApply, true);
  assert.deepEqual(run('siac42UsersApply', { previewId: preview.previewId, reviewed: true }), {
    previewId: preview.previewId, created: 2, updated: 0, unchanged: 0,
  });
  const roster = run('registryList', {});
  const u1 = roster.principals.find(p => p.email === 'u1@gmail.com');
  const u2 = roster.principals.find(p => p.email === 'u2@gmail.com');
  run('registryMutate', { action: 'issueAdmission', principalId: u1.id, requestId: 'adm-u1' });
  run('registryMutate', { action: 'issueAdmission', principalId: u2.id, requestId: 'adm-u2' });
  realRuntime.transaction(store => {
    realRuntime.registry.observe(store, { issuer: 'https://accounts.google.com', email: 'u1@gmail.com', sub: 'sub-u1' });
    realRuntime.registry.observe(store, { issuer: 'https://accounts.google.com', email: 'u2@gmail.com', sub: 'sub-u2' });
  });
  // Bind exitoso para u1 con siacGmailRuntime_() real
  const bound = run('registryMutate', { action: 'bind', principalId: u1.id, requestId: 'bind-u1' });
  assert.equal(bound.action, 'bind');
  assert.equal(bound.principalId, u1.id);
  const u1After = realRuntime.transaction(store => copy(realRuntime.registry.principal(store, u1.id)));
  assert.deepEqual(u1After.grants, [{ role: 'reader', programId: prog1.id }]);

  // Simular eliminación del programa prog2 en el diario antes de bind -> debe rechazar
  const savedJournal = copy(state.sheets.find(s => s.properties.title === 'SIAC_EVENTS_V4').data[0].rowData);
  const headSheet = state.sheets.find(s => s.properties.title === 'SIAC_V4_HEAD');
  const eventsSheet = state.sheets.find(s => s.properties.title === 'SIAC_EVENTS_V4');
  // Dejar solo el evento de prog1 en el diario (con su metadataId correspondiente):
  const onlyProg1 = savedJournal.slice(0, 1);
  eventsSheet.data[0].rowData = onlyProg1;
  state.metadata = state.metadata.filter(m => m.metadataId <= 1900000001);
  const cells = onlyProg1[0].values.slice(3).map(v => v.userEnteredValue.stringValue);
  const encoded = JSON.stringify(cells);
  const bytes = Buffer.byteLength(encoded, 'utf8');
  const digest = onlyProg1[0].values[2].userEnteredValue.stringValue;
  const headObj = JSON.parse(headSheet.data[0].rowData[0].values[0].userEnteredValue.stringValue);
  headObj.count = 1;
  headObj.bytes = bytes;
  headObj.digest = digest;
  headSheet.data[0].rowData[0].values[0].userEnteredValue.stringValue = JSON.stringify(headObj);

  const deniedBind = rpc('registryMutate', { action: 'bind', principalId: u2.id, requestId: 'bind-u2-fail' });
  assert.equal(deniedBind.ok, false);
  assert.equal(deniedBind.error.code, 'NOT_FOUND');
});
