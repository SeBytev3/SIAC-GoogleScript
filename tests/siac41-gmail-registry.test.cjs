const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createHash, createHmac } = require('node:crypto');
const { createContext, runInContext } = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const profile = name => join(__dirname, '..', 'profiles', 'gmail', 'src', `${name}.gs`);
const hash = text => createHash('sha256').update(text).digest('base64url');
const copy = value => JSON.parse(JSON.stringify(value));
const ownerEmail = 'pilot.owner@gmail.com';
const subject = (email, sub) => ({ issuer: 'https://accounts.google.com', email, sub });
const editor = { editor: true };
const adminGrant = [{ role: 'admin' }];
const authorGrant = [{ role: 'author', programId: 'p', reportId: 'r', sectionId: 's' }];
const denied = /GMAIL_AUTH_DENIED/;

function context(extra = {}) {
  const ctx = createContext(extra);
  for (const name of ['GmailOidc', 'GmailRegistry', 'GmailRegistrySheets']) {
    const path = profile(name);
    if (existsSync(path)) runInContext(readFileSync(path, 'utf8'), ctx, { filename: path });
  }
  return ctx;
}

function registryHarness(factory, persistence) {
  assert.equal(typeof factory, 'function', 'falta la fábrica del padrón');
  const rows = [];
  const store = {};
  let time = 1700000000000, serial = 0;
  const registry = factory({
    ownerEmail, now: () => time, digest: hash, random: purpose => hash(`${purpose}/${++serial}`),
    requireEditor: () => {}, ...persistence || {
      read: () => copy(rows), append: (_, ordinal, event) => {
        assert.equal(ordinal, rows.length + 1);
        rows.push(copy(event));
      },
    },
  });
  const mutate = (authority, action, fields = {}, requestId = `request-${++serial}`) =>
    registry.mutate(store, authority, { requestId, action, ...fields });
  const lookup = id => registry.principal(store, id);
  const observe = identity => registry.observe(store, identity);
  const admission = code => registry.admission(store, hash(code));
  function bootstrap() {
    const email = 'admin@gmail.com';
    const { principalId, admissionCode } = mutate(editor, 'bootstrapInvite', { email });
    observe(subject(email, 'admin-sub'));
    mutate(editor, 'bootstrapBind', { principalId, sub: 'admin-sub' });
    return lookup(principalId);
  }
  function invite(admin, email = 'author@gmail.com') {
    const { principalId } = mutate(admin, 'preregister', { email });
    const { admissionCode } = mutate(admin, 'issueAdmission', { principalId });
    return { principalId, admissionCode };
  }
  return { registry, rows, store, mutate, lookup, observe, admission, bootstrap, invite,
    advance: ms => { time += ms; } };
}

const registry = () => registryHarness(context().siacGmailRegistry_);

test('una observación firmada pendiente no autoriza; vincular exige el sub observado y un administrador', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId, admissionCode } = h.invite(admin);
  assert.equal(h.admission(admissionCode).id, principalId);
  assert.equal(h.observe(subject('author@gmail.com', 'author-sub')), null);
  assert.equal(h.lookup(principalId).active, false);
  assert.throws(() => h.mutate(h.lookup(principalId), 'bind', { principalId, sub: 'author-sub' }), denied);
  assert.throws(() => h.mutate(admin, 'bind', { principalId, sub: 'otro-sub' }), denied);
  h.mutate(admin, 'bind', { principalId, sub: 'author-sub' });
  assert.equal(h.observe(subject('author@gmail.com', 'author-sub')).active, true);
  assert.deepEqual(copy(h.lookup(principalId).grants), []);
  assert.deepEqual(copy(admin.grants), adminGrant);
});

test('no se sustituye ni reutiliza un sub observado, incluso tras revocar el principal', () => {
  const h = registry();
  const admin = h.bootstrap();
  const author = h.invite(admin);
  h.observe(subject('author@gmail.com', 'reserved-sub'));
  assert.equal(h.observe(subject('author@gmail.com', 'other-sub')), null);
  assert.throws(() => h.mutate(admin, 'bind', { principalId: author.principalId, sub: 'other-sub' }), denied);
  h.mutate(admin, 'revoke', { principalId: author.principalId });
  const another = h.invite(admin, 'another@gmail.com');
  assert.equal(h.observe(subject('another@gmail.com', 'reserved-sub')), null);
  assert.throws(() => h.mutate(admin, 'bind', { principalId: another.principalId, sub: 'reserved-sub' }), denied);
  assert.equal(h.admission(author.admissionCode), null);
});

test('el custodio, sus alias y los alias duplicados no entran al padrón; el editor no suple al admin', () => {
  const h = registry();
  for (const email of ['pilot.owner@gmail.com', 'pilotowner@gmail.com', 'pilot.owner+other@gmail.com']) {
    assert.throws(() => h.mutate(editor, 'bootstrapInvite', { email }), denied);
    assert.equal(h.observe(subject(email, 'owner')), null);
  }
  const admin = h.bootstrap();
  assert.throws(() => h.mutate(editor, 'bootstrapInvite', { email: 'new@gmail.com' }), denied);
  assert.throws(() => h.mutate(editor, 'preregister', { email: 'new@gmail.com' }), denied);
  h.invite(admin, 'new.person@gmail.com');
  assert.throws(() => h.invite(admin, 'newperson@gmail.com'), denied);
  assert.throws(() => h.invite(admin, 'new.person+test@gmail.com'), denied);
  assert.equal(JSON.stringify([...h.registry.state(h.store).principals.values()]).includes(ownerEmail), false);
});

test('suspensión, restauración y cambio de grants invalidan épocas sin cambiar la clave de actor', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId: id, admissionCode } = h.invite(admin);
  h.observe(subject('author@gmail.com', 'author-sub'));
  h.mutate(admin, 'bind', { principalId: id, sub: 'author-sub' });
  const old = h.lookup(id);
  h.mutate(admin, 'setGrants', { principalId: id, grants: authorGrant });
  assert.equal(h.lookup(id).epoch, old.epoch + 1);
  assert.deepEqual(copy(h.lookup(id).grants), authorGrant);
  h.mutate(admin, 'suspend', { principalId: id });
  assert.equal(h.lookup(id).active, false);
  assert.equal(h.admission(admissionCode), null);
  h.mutate(admin, 'restore', { principalId: id });
  assert.equal(h.lookup(id).active, true);
  assert.equal(h.lookup(id).epoch, old.epoch + 3);
  assert.equal(h.lookup(id).journalActorKey, old.journalActorKey);
  assert.deepEqual(copy(h.lookup(id).grants), authorGrant);
  assert.throws(() => h.mutate(admin, 'suspend', { principalId: admin.id }), denied);
});

test('los grants rechazan jerarquías incompletas, duplicadas, roles históricos y comodines', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId } = h.invite(admin);
  h.observe(subject('author@gmail.com', 'author-sub'));
  h.mutate(admin, 'bind', { principalId, sub: 'author-sub' });
  for (const grants of [[{ role: 'admin', programId: 'p' }], [{ role: 'coordinator', programId: 'p' }],
    [{ role: 'reviewer', programId: 'p' }], [{ role: 'author', programId: 'p', sectionId: 's' }],
    [{ role: 'reader', programId: '*' }], [{ role: 'reader' }], [...authorGrant, ...authorGrant], Array(2)]) {
    assert.throws(() => h.mutate(admin, 'setGrants', { principalId, grants }), denied);
  }
  h.mutate(admin, 'setGrants', { principalId, grants: [{ role: 'coordination', programId: 'p' },
    { role: 'reviewer', programId: 'p', reportId: 'r' }, { role: 'approver', programId: 'p' },
    { role: 'reader', programId: 'p', reportId: 'r', sectionId: 's' }] });
  assert.equal(h.lookup(principalId).grants.length, 4);
});

test('emitir guarda sólo el hash; reintentar no devuelve secreto y rotar invalida el anterior', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId } = h.invite(admin);
  const fields = { principalId };
  const issue = h.mutate(admin, 'issueAdmission', fields, 'retry-1');
  assert.equal(h.admission(issue.admissionCode).email, 'author@gmail.com');
  assert.ok(!JSON.stringify(h.rows).includes(issue.admissionCode));
  assert.ok(JSON.stringify(h.rows).includes(hash(issue.admissionCode)));
  assert.equal(h.mutate(admin, 'issueAdmission', fields, 'retry-1').admissionCode, undefined);
  assert.throws(() => h.mutate(admin, 'revoke', fields, 'retry-1'), denied);
  const rotated = h.mutate(admin, 'issueAdmission', fields);
  assert.equal(h.admission(issue.admissionCode), null);
  assert.notEqual(rotated.admissionCode, issue.admissionCode);
  h.advance(24 * 60 * 60 * 1000);
  assert.equal(h.admission(rotated.admissionCode), null);
  assert.equal(h.observe(subject('author@gmail.com', 'late-sub')), null);
  assert.throws(() => h.mutate(admin, 'bind', { principalId, sub: 'late-sub' }), denied);
});

test('el intento de replay exige que el mismo admin conserve su época actual', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId } = h.invite(admin);
  h.observe(subject('author@gmail.com', 'second-admin'));
  h.mutate(admin, 'bind', { principalId, sub: 'second-admin' });
  h.mutate(admin, 'setGrants', { principalId, grants: adminGrant });
  const second = h.lookup(principalId);
  h.mutate(second, 'preregister', { email: 'third@gmail.com' }, 'same-id');
  assert.throws(() => h.mutate(admin, 'preregister', { email: 'third@gmail.com' }, 'same-id'), denied);
  h.mutate(admin, 'suspend', { principalId });
  h.mutate(admin, 'restore', { principalId });
  assert.throws(() => h.mutate(second, 'preregister', { email: 'third@gmail.com' }, 'same-id'), denied);
  assert.throws(() => h.mutate(h.lookup(principalId), 'preregister', { email: 'third@gmail.com' }, 'same-id'), denied);
});

test('en el piloto el límite duradero incluye al admin y no se recicla revocando', () => {
  const h = registry();
  const admin = h.bootstrap();
  const first = h.invite(admin, 'p0@gmail.com');
  for (let n = 1; n < 15; n++) h.invite(admin, `p${n}@gmail.com`);
  h.mutate(admin, 'revoke', { principalId: first.principalId });
  assert.throws(() => h.invite(admin, 'overflow@gmail.com'), denied);
});

test('ordinario y seguridad cuentan por carril; agotarlos aún permite recuperar y revocar', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId } = h.invite(admin);
  h.observe(subject('author@gmail.com', 'author-sub'));
  h.mutate(admin, 'bind', { principalId, sub: 'author-sub' });
  assert.equal(h.rows.length, 7);
  for (let n = 0; n < 13; n++) h.mutate(admin, n % 2 ? 'restore' : 'suspend', { principalId });
  assert.throws(() => h.mutate(admin, 'restore', { principalId }), denied); // 3 bootstrap + 13 safety
  const adminId = admin.id;
  for (let n = 0; n < 460; n++) h.mutate(admin, 'issueAdmission', { principalId: adminId });
  assert.throws(() => h.mutate(admin, 'issueAdmission', { principalId: adminId }), denied); // 4 + 460 ordinary
  assert.equal(h.rows.length, 480);
  h.advance(24 * 60 * 60 * 1000);
  const recovered = h.mutate(editor, 'recoverAdminAdmission', { principalId: adminId, sub: 'admin-sub' });
  assert.equal(h.admission(recovered.admissionCode).id, adminId);
  h.mutate(admin, 'revoke', { principalId });
  assert.equal(h.rows.length, 482);
  assert.equal(h.lookup(principalId).active, false);
});

test('16 recuperaciones agotan su carril aunque queden filas ordinarias; una terminal todavía procede', () => {
  const h = registry();
  const admin = h.bootstrap();
  const member = h.invite(admin);
  const fields = { principalId: admin.id, sub: 'admin-sub' };
  let issued;
  for (let n = 0; n < 16; n++) {
    h.advance(24 * 60 * 60 * 1000);
    issued = h.mutate(editor, 'recoverAdminAdmission', fields, `recover-${n}`);
  }
  assert.throws(() => h.mutate(editor, 'recoverAdminAdmission',
    { ...fields, replacesRequestId: 'recover-15' }, 'replacement-overflow'), denied);
  h.advance(24 * 60 * 60 * 1000);
  assert.throws(() => h.mutate(editor, 'recoverAdminAdmission', fields, 'recovery-overflow'), denied);
  assert.equal(h.admission(issued.admissionCode), null);
  assert.equal(h.observe(subject('admin@gmail.com', 'admin-sub')), null);
  h.mutate(admin, 'revoke', { principalId: member.principalId });
  assert.equal(h.rows.length, 22);
});

test('un candidato cancelado reserva su correo y sub; sólo el reemplazo verificado puede ser primer admin', () => {
  const h = registry();
  const retired = h.mutate(editor, 'bootstrapInvite', { email: 'old.admin@gmail.com' });
  h.observe(subject('old.admin@gmail.com', 'old-sub'));
  h.mutate(editor, 'bootstrapCancel', { principalId: retired.principalId });
  assert.equal(h.admission(retired.admissionCode), null);
  assert.throws(() => h.mutate(editor, 'bootstrapInvite', { email: 'oldadmin@gmail.com' }), denied);
  const replacement = h.mutate(editor, 'bootstrapInvite', { email: 'new.admin@gmail.com' });
  assert.equal(h.observe(subject('new.admin@gmail.com', 'old-sub')), null);
  assert.throws(() => h.mutate(editor, 'bootstrapBind', { principalId: replacement.principalId, sub: 'old-sub' }), denied);
  h.observe(subject('new.admin@gmail.com', 'new-sub'));
  h.mutate(editor, 'bootstrapBind', { principalId: replacement.principalId, sub: 'new-sub' });
  assert.equal(h.lookup(retired.principalId).active, false);
  assert.equal(h.lookup(replacement.principalId).active, true);
});

test('recuperación no acepta candidatos, sujetos de participantes vinculados ni admisiones aún vigentes', () => {
  const h = registry();
  const admin = h.bootstrap();
  const { principalId } = h.invite(admin);
  h.observe(subject('author@gmail.com', 'author-sub'));
  const recover = (id, sub, authority = editor) =>
    h.mutate(authority, 'recoverAdminAdmission', { principalId: id, sub });
  assert.throws(() => recover(admin.id, 'admin-sub'), denied);
  h.advance(24 * 60 * 60 * 1000);
  assert.throws(() => recover(principalId, 'author-sub'), denied);
  h.mutate(admin, 'bind', { principalId, sub: 'author-sub' });
  assert.throws(() => recover(principalId, 'author-sub'), denied);
  assert.throws(() => recover(admin.id, 'admin-sub', admin), denied);
  assert.ok(recover(admin.id, 'admin-sub').admissionCode);
});

test('reemplazo exige el request exacto y vigente del mismo admin, nunca un request ordinario o ajeno', () => {
  const h = registry();
  const first = h.bootstrap();
  const second = h.invite(first, 'other@gmail.com');
  h.observe(subject('other@gmail.com', 'other-sub'));
  h.mutate(first, 'bind', { principalId: second.principalId, sub: 'other-sub' });
  h.mutate(first, 'setGrants', { principalId: second.principalId, grants: adminGrant });
  const target = { principalId: first.id, sub: 'admin-sub' };
  const recover = (fields, requestId) => h.mutate(editor, 'recoverAdminAdmission', fields, requestId);
  const ordinary = h.mutate(first, 'issueAdmission', { principalId: first.id }, 'ordinary-code');
  assert.throws(() => recover({ ...target, replacesRequestId: 'ordinary-code' }, 'try-ordinary'), denied);
  assert.equal(h.admission(ordinary.admissionCode).id, first.id);
  h.advance(24 * 60 * 60 * 1000);
  const firstCode = recover(target, 'first-recovery');
  recover({ principalId: second.principalId, sub: 'other-sub' }, 'foreign-recovery');
  for (const replacesRequestId of ['foreign-recovery', 'ordinary-code', 'unknown']) {
    assert.throws(() => recover({ ...target, replacesRequestId }, 'try-replace'), denied);
  }
  assert.throws(() => recover(target, 'without-explicit-ref'), denied);
  assert.equal(h.admission(firstCode.admissionCode).id, first.id);
  const fields = { ...target, replacesRequestId: 'first-recovery' };
  const replaced = recover(fields, 'replacement');
  assert.equal(h.admission(firstCode.admissionCode), null);
  assert.equal(h.admission(replaced.admissionCode).id, first.id);
  assert.equal(recover(fields, 'replacement').admissionCode, undefined);
  assert.equal(recover(target, 'first-recovery').admissionCode, undefined);
  assert.throws(() => recover(fields, 'repeat-superseded-reference'), denied);
  h.advance(24 * 60 * 60 * 1000);
  assert.throws(() => recover({ ...target, replacesRequestId: 'replacement' }, 'expired-reference'), denied);
  assert.ok(recover(target, 'expired-new-recovery').admissionCode);
});

function sheetsHarness() {
  const config = { spreadsheetId: 'synthetic-book', journalId: 'synthetic-journal', ownerEmail };
  const props = new Map();
  const properties = {
    getProperty: key => props.get(key) ?? null,
    setProperty: (key, value) => props.set(key, value),
    deleteProperty: key => props.delete(key),
  };
  const mac = (kind, text) => createHmac('sha256', 'synthetic-test-key')
    .update(JSON.stringify([config.spreadsheetId, config.journalId, kind, text])).digest('base64url');
  let doc = { sheets: [], developerMetadata: [] }, next, staged;
  const requests = [];
  function apply(batch) {
    const target = copy(doc);
    for (const request of batch) {
      if (request.addSheet) {
        const properties = request.addSheet.properties;
        if (target.sheets.some(s => s.properties.sheetId === properties.sheetId ||
          s.properties.title === properties.title)) throw new Error('duplicate sheet');
        target.sheets.push({ properties: { sheetType: 'GRID', ...copy(properties) }, data: [{ rowData: [] }] });
      } else if (request.createDeveloperMetadata) {
        const marker = request.createDeveloperMetadata.developerMetadata;
        if (target.developerMetadata.some(m => m.metadataId === marker.metadataId)) throw new Error('duplicate slot');
        target.developerMetadata.push(copy(marker));
      } else if (request.updateCells) {
        const { start, rows } = request.updateCells;
        const grid = target.sheets.find(s => s.properties.sheetId === start.sheetId).data[0].rowData;
        for (let n = 0; n < rows.length; n++) grid[start.rowIndex + n] = copy(rows[n]);
      } else {
        throw new Error('unexpected write');
      }
    }
    doc = target;
  }
  const Sheets = { Spreadsheets: {
    get: (id, { ranges } = {}) => {
      assert.equal(id, config.spreadsheetId);
      if (!ranges) return { sheets: doc.sheets.map(s => ({ properties: copy(s.properties) })),
        developerMetadata: copy(doc.developerMetadata) };
      const [range] = ranges;
      const title = range.split('!')[0];
      return { sheets: copy(doc.sheets.filter(s => s.properties.title === title)),
        developerMetadata: copy(doc.developerMetadata) };
    },
    batchUpdate: ({ requests: batch }, id) => {
      assert.equal(id, config.spreadsheetId);
      requests.push(copy(batch));
      const mode = next;
      next = undefined;
      if (mode === 'late') {
        staged = copy(batch);
        throw new Error('synthetic timeout');
      }
      apply(batch);
      if (mode === 'committed') throw new Error('synthetic lost reply');
      return { replies: batch.map(() => ({})) };
    },
  } };
  const ctx = context({
    Sheets,
    siacWorkspaceUtf8Bytes_: text => Buffer.byteLength(text, 'utf8'),
    siacWorkspaceCellsRequest_: (sheetId, rowIndex, cells) => ({ updateCells: {
      start: { sheetId, rowIndex, columnIndex: 0 }, fields: 'userEnteredValue',
      rows: [{ values: cells.map(stringValue => ({ userEnteredValue: { stringValue } })) }],
    } }),
    siacWorkspaceRows_: (sheets, expected) => sheets.find(s => s.properties.sheetId === expected.sheetId)
      .data[0].rowData.map(row => row.values.map(c => c.userEnteredValue.stringValue)),
  });
  assert.equal(typeof ctx.siacGmailWriteFence_, 'function', 'falta la barrera persistente');
  assert.equal(typeof ctx.siacGmailRegistrySheets_, 'function', 'falta el adaptador de Sheets');
  const fence = ctx.siacGmailWriteFence_(properties, mac);
  const db = ctx.siacGmailRegistrySheets_({ config, properties, mac, fence });
  db.initialize();
  const h = registryHarness(ctx.siacGmailRegistry_, {
    read: () => db.read(), append: (_, ordinal, event) => db.append(ordinal, event),
  });
  // Load a synthetic, authenticated history in one step, then exercise actual
  // read and append calls. Building the large history with repeated API reads
  // would make this capacity test quadratic in bytes transferred.
  function seed(events) {
    const sheet = doc.sheets[0], { sheetId } = sheet.properties;
    const marker = doc.developerMetadata[0];
    const signed = (label, fields) => mac(label, JSON.stringify([1, config.spreadsheetId, config.journalId, sheetId, fields]));
    const row = cells => ({ values: cells.map(stringValue => ({ userEnteredValue: { stringValue } })) });
    let previous = signed('registry-genesis', []);
    const records = events.map((event, index) => {
      const ordinal = index + 1, text = typeof event === 'string' ? event : JSON.stringify(event);
      previous = signed('registry-row', [ordinal, previous, text]);
      return row([text, previous]);
    });
    const ordinal = events.length, tag = signed('registry-head', [ordinal, previous]);
    sheet.data[0].rowData = [row([String(ordinal), tag]), ...records];
    doc.developerMetadata = [marker, ...events.map((_, i) => ({ ...marker, metadataId: marker.metadataId + i + 1 }))];
    const text = JSON.stringify({ sheetId, ordinal, tag });
    properties.setProperty('SIAC_GMAIL_REGISTRY_ANCHOR',
      JSON.stringify({ text, tag: mac('SIAC_GMAIL_REGISTRY_ANCHOR', text) }));
  }
  return { ctx, config, properties, mac, fence, db, h, requests, doc: () => doc, restore: image => { doc = image; },
    seed, failNext: mode => { next = mode; }, finishLate: () => apply(staged) };
}

test('el padrón HMAC rechaza filas alteradas y el rollback de una hoja completa aun con sus fences', () => {
  const s = sheetsHarness();
  const a = s.h.bootstrap();
  const earlier = copy(s.doc());
  s.h.invite(a);
  const original = copy(s.doc());
  const rows = s.doc().sheets[0].data[0].rowData;
  rows[1].values[0].userEnteredValue.stringValue = '{"tampered":true}';
  assert.throws(() => s.h.lookup(a.id), denied);
  s.restore(earlier);
  assert.throws(() => s.h.lookup(a.id), denied);
  s.restore(original);
  assert.equal(s.h.lookup(a.id).active, true);
});

test('el fence se escribe en el mismo batch de fila y cabeza; acuse perdido sólo acepta esa escritura', () => {
  const s = sheetsHarness();
  const admin = s.h.bootstrap();
  s.failNext('committed');
  const { principalId } = s.h.mutate(admin, 'preregister', { email: 'email@gmail.com' });
  assert.equal(s.fence.pending(), null);
  assert.equal(s.h.lookup(principalId).email, 'email@gmail.com');
  const last = s.requests.at(-1);
  assert.equal(last.filter(r => r.updateCells).length, 2);
  assert.equal(last.filter(r => r.createDeveloperMetadata).length, 1);
  assert.ok(last.some(r => r.createDeveloperMetadata?.developerMetadata.metadataId >= 2000000 &&
    r.createDeveloperMetadata.developerMetadata.metadataId < 2001000));
});

test('una lectura sin el evento esperado no limpia la incertidumbre ni deja escribir en el otro diario', () => {
  const s = sheetsHarness();
  const admin = s.h.bootstrap();
  const fields = { email: 'pending@gmail.com' };
  s.failNext('late');
  assert.throws(() => s.h.mutate(admin, 'preregister', fields, 'late-id'), denied);
  const pending = s.fence.pending();
  assert.equal(pending.kind, 'registry');
  assert.equal(s.db.confirm(pending), false);
  assert.throws(() => s.fence.begin({ kind: 'journal', ordinal: 1, tag: hash('other') }), denied);
  assert.throws(() => s.fence.confirm({ ...pending, tag: hash('forged') }), denied);
  assert.throws(() => s.h.mutate(admin, 'preregister', { email: 'other@gmail.com' }), denied);
  s.finishLate();
  assert.equal(s.db.confirm(pending), true);
  assert.equal(s.fence.pending(), null);
  assert.equal(s.h.mutate(admin, 'preregister', fields, 'late-id').replayed, true);
});

test('un identificador de metadata con otro tipo no es un fence válido', () => {
  const s = sheetsHarness();
  const admin = s.h.bootstrap();
  s.doc().developerMetadata[2].metadataId = String(s.doc().developerMetadata[2].metadataId);
  assert.throws(() => s.h.lookup(admin.id), denied);
});

test('Sheets lee ordinario saturado en filas y >1 MB UTF-8 sin consumir espacio de controles reales', () => {
  const s = sheetsHarness(), fixture = registry();
  const admin = fixture.bootstrap();
  const { principalId } = fixture.invite(admin);
  fixture.observe(subject('author@gmail.com', 'author-sub'));
  fixture.mutate(admin, 'bind', { principalId, sub: 'author-sub' });
  const grants = Array.from({ length: 24 }, (_, i) => ({ role: 'author', programId: '漢'.repeat(160),
    reportId: '字'.repeat(160), sectionId: `${'界'.repeat(158)}${String(i).padStart(2, '0')}` }));
  fixture.mutate(admin, 'setGrants', { principalId, grants });
  const wide = fixture.rows.at(-1);
  fixture.mutate(admin, 'issueAdmission', { principalId });
  const compact = fixture.rows.at(-1);
  const seeded = [...fixture.rows];
  for (let i = 0; i < 84; i++) seeded.push({ ...wide, id: `fixture-wide-${i}` });
  for (let i = 0; i < 374; i++) seeded.push({ ...compact, id: `fixture-compact-${i}`,
    data: { ...compact.data, hash: hash(`fixture-compact-${i}`) } });
  assert.equal(seeded.length, 467); // 464 ordinary + three bootstrap safety.
  assert.ok(Buffer.byteLength(JSON.stringify(seeded), 'utf8') > 3000000);
  assert.ok(JSON.stringify(seeded).length > 1000000);
  s.seed(seeded);
  assert.equal(s.db.status().ordinal, 467);
  assert.throws(() => s.h.mutate(admin, 'issueAdmission', { principalId }), denied);
  const excess = { ...compact, id: 'excess-ordinary', data: { ...compact.data, hash: hash('excess-ordinary') } };
  assert.throws(() => s.db.append(468, excess), denied);
  s.seed([...seeded, excess]);
  assert.throws(() => s.db.read(), denied);
  s.seed(seeded);
  const reduction = s.h.mutate(admin, 'setGrants', { principalId, grants: grants.slice(0, 23) }, 'reduce');
  const text = s.doc().sheets[0].data[0].rowData[reduction.ordinal].values[0].userEnteredValue.stringValue;
  assert.ok(Buffer.byteLength(text, 'utf8') > 32000);
  s.h.mutate(admin, 'suspend', { principalId }, 'suspend');
  s.h.advance(24 * 60 * 60 * 1000);
  const restored = s.h.mutate(editor, 'recoverAdminAdmission', { principalId: admin.id, sub: 'admin-sub' }, 'recover');
  s.h.mutate(admin, 'revoke', { principalId }, 'revoke');
  assert.equal(s.h.admission(restored.admissionCode).id, admin.id);
  assert.equal(s.h.lookup(principalId).active, false);
  assert.equal(s.db.status().ordinal, 471);
});

test('el adaptador rechaza fila UTF-8 excesiva tanto al escribir como al leer aun con HMAC válido', () => {
  const s = sheetsHarness();
  s.h.bootstrap();
  const prior = s.db.read();
  const example = { lane: 'ordinary', padding: '漢'.repeat(13400) };
  assert.ok(JSON.stringify(example).length < 16000);
  assert.ok(Buffer.byteLength(JSON.stringify(example), 'utf8') > 40000);
  const writes = s.requests.length;
  assert.throws(() => s.db.append(prior.length + 1, example), denied);
  assert.equal(s.requests.length, writes);
  assert.equal(s.fence.pending(), null);
  s.seed([...prior, example]);
  assert.throws(() => s.db.read(), denied);
});

test('un carril autenticado debe ser texto y concordar con la transición real en replay', () => {
  const s = sheetsHarness(), admin = s.h.bootstrap();
  const events = s.db.read();
  const mislabeled = { ...events[0], lane: 'ordinary' };
  s.seed([mislabeled, ...events.slice(1)]);
  assert.throws(() => s.h.lookup(admin.id), denied);
  const coerced = { ...events[0], lane: ['safety'] };
  s.seed([coerced, ...events.slice(1)]);
  assert.throws(() => s.db.read(), denied);
});
