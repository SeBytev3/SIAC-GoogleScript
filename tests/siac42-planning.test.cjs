'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (...parts) => readFileSync(join(__dirname, '..', ...parts), 'utf8');
const gmail = file => read('profiles', 'gmail', 'src', file);
const json = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('base64url');
const files = () => new Map(['GmailRegistry.gs', 'GmailProjection.gs', 'GmailWorkflow.gs', 'GmailRuntime.gs']
  .map(file => [file, gmail(file)]));
const integration = () => require('../profiles/gmail42/integration/registry.cjs');

test('el transform de staging falla cerrado y no modifica el mapa si faltan o se duplican anclas', () => {
  const { transformRegistry, patchRegistry41 } = integration();
  const input = files();
  const registry = input.get('GmailRegistry.gs').replace(/\r\n/g, '\n');
  assert.equal(transformRegistry(input), input);
  assert.equal(input.get('GmailRegistry.gs'), patchRegistry41(registry));
  for (const malformed of [
    new Map([['GmailRegistry.gs', registry]]),
    new Map([...files()].filter(([name]) => name !== 'GmailRuntime.gs')),
    new Map(files()).set('GmailRegistry.gs', `${registry}\n${registry}`),
    files().set('GmailProjection.gs', 'function unrelated() {}'),
    files().set('GmailWorkflow.gs', `${gmail('GmailWorkflow.gs')}\n${gmail('GmailWorkflow.gs')}`),
  ]) {
    const before = [...malformed];
    assert.throws(() => transformRegistry(malformed), /SIAC 4\.2/);
    assert.deepEqual([...malformed], before);
  }
});

function harness() {
  const { transformRegistry } = integration();
  const context = vm.createContext({});
  const run = (source, filename) => vm.runInContext(source, context, { filename });
  for (const file of ['Validation.gs', 'Journal.gs']) run(read('src', file), file);
  for (const file of ['GmailOidc.gs', 'GmailPolicy.gs']) run(gmail(file), file);
  for (const [file, contents] of transformRegistry(files())) run(contents, file);
  for (const file of ['Siac42Hierarchy.gs', 'Siac42Planning.gs']) run(read('profiles', 'gmail42', 'src', file), file);
  const rows = [];
  const store = Object.freeze({});
  let sequential = 0, clock = 1700000000000, locked = false;
  const registry = context.siacGmailRegistry_({
    ownerEmail: 'owner@gmail.com', digest: hash, random: kind => hash(`${kind}:${++sequential}`),
    now: () => clock, requireEditor: () => {},
    read: () => json(rows), append: (_, ordinal, event) => {
      assert.equal(ordinal, rows.length + 1);
      rows.push(json(event));
    },
  });
  const mutate = (actor, action, payload) => registry.mutate(store, actor, {
    action, requestId: `standalone-${++sequential}`, ...payload,
  });
  const observe = (email, sub) => registry.observe(store, { issuer: 'https://accounts.google.com', email, sub });
  const { principalId: adminId } = mutate({ editor: true }, 'bootstrapInvite', { email: 'planeacion@gmail.com' });
  observe('planeacion@gmail.com', 'private-admin-sub');
  mutate({ editor: true }, 'bootstrapBind', { principalId: adminId, sub: 'private-admin-sub' });
  const admin = registry.principal(store, adminId);
  const adminToken = hash('admin token'), memberToken = hash('member token'), staleToken = hash('stale token');
  const sessions = new Map([[adminToken, admin], [staleToken, { ...admin, epoch: admin.epoch - 1 }]]);
  const { principalId: memberId } = mutate(admin, 'preregister', { email: 'member@gmail.com' });
  const { admissionCode } = mutate(admin, 'issueAdmission', { principalId: memberId });
  observe('member@gmail.com', 'private-member-sub');
  context.planningState = run(`
    (() => {
      const events = [
        { v: 1, id: 'p1', at: '2026-01-01', actor: { email: 'x@actors.siac.invalid', role: 'coordinator' },
          action: 'createProgram', data: { id: 'p1', name: 'Programa 1' } },
        { v: 1, id: 'p2', at: '2026-01-01', actor: { email: 'x@actors.siac.invalid', role: 'coordinator' },
          action: 'createProgram', data: { id: 'p2', name: 'Programa SECRET_CUSTODY' } },
        { v: 1, id: 'r1', at: '2026-01-01', actor: { email: 'x@actors.siac.invalid', role: 'coordinator' },
          action: 'createReport', data: { report: { id: 'r1', programId: 'p1', title: 'Informe 1',
            period: '2026', macrostructureId: 'm' }, macrostructureTitle: 'Estructura',
            nodes: [{ id: 's1', parentId: null, title: 'Sección visible', kind: 'factor', content: 'No se proyecta' }] } },
      ];
      globalThis.planningEvents = events;
      return siacReplay_(events);
    })()
  `, 'journal-fixture.js');
  context.siacGmailText_ = () => value => value?.replace('SECRET_CUSTODY', '[omitido]');
  context.siacWorkspaceJournalConfig_ = config => Object.freeze({ config });
  context.siacWorkspaceLoadJournal_ = ({ config }, allowUninitialized) => {
    assert.equal(locked, true);
    assert.equal(config, runtime.config);
    assert.equal(allowUninitialized, false);
    return { events: vm.runInContext('planningEvents', context) };
  };
  const runtime = {
    requireConfig() {}, config: {},
    registry,
    transaction(work) {
      assert.equal(locked, false, 'no se debe tomar el lock dos veces');
      locked = true;
      try { return work(store); } finally { locked = false; }
    },
    auth: { session(token, sameStore) {
      assert.equal(locked, true);
      assert.equal(sameStore, store);
      return sessions.get(token) ?? null;
    } },
    planningJournal(sameStore) {
      assert.equal(locked, true);
      assert.equal(sameStore, store);
      return context.planningState;
    },
  };
  const rpc = (action, payload, token = adminToken) => json(context.siacGmailRpc_(runtime, action, payload, token));
  return { context, registry, runtime, store, rows, observe, rpc, mutate, admin, memberId, sessions, memberToken,
    staleToken, admissionCode, adminToken, advanceClock: ticks => { clock += ticks; } };
}

test('edita y reintenta un perfil únicamente por admin vigente, sin exponer datos de identidad', () => {
  const { registry, store, rows, observe, rpc, admin, memberId, staleToken, admissionCode } = harness();
  const update = { action: 'updateProfile', requestId: 'rename-1', principalId: memberId, name: '  Ana   Núñez  ' };
  const before = json(registry.state(store).principals.get(memberId));
  assert.throws(() => rpc('registryMutate', update, staleToken), { code: 'UNAUTHENTICATED' });
  for (const extra of [{ email: 'other@gmail.com' }, { sub: 'other-sub' }, { grants: [{ role: 'admin' }] }]) {
    assert.throws(() => rpc('registryMutate', { ...update, ...extra }), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => rpc('registryMutate', { ...update, name: '=A1' }), /GMAIL_AUTH_DENIED/);
  const receipt = rpc('registryMutate', update);
  assert.equal(receipt.replayed, false);
  assert.equal(rows.at(-1).action, 'updateProfile');
  assert.deepEqual(rpc('registryMutate', { ...update, name: 'Ana Núñez'.normalize('NFD') }), { ...receipt, replayed: true });
  assert.equal(registry.state(store).principals.get(memberId).name, 'Ana Núñez');
  const after = json(registry.state(store).principals.get(memberId));
  assert.deepEqual(after, { ...before, name: 'Ana Núñez' });
  assert.throws(() => rpc('registryMutate', { ...update, name: 'Otro nombre' }), /GMAIL_AUTH_DENIED/);
  assert.equal(observe('member@gmail.com', 'otro-sub'), null);
  const roster = rpc('registryList', {});
  assert.deepEqual(roster.principals.find(p => p.id === memberId),
    { id: memberId, name: 'Ana Núñez', email: 'member@gmail.com', status: 'pending', grants: [], canBind: true });
  assert.doesNotMatch(JSON.stringify(roster), new RegExp(`private-member-sub|${admissionCode}|journalActorKey`));
  assert.throws(() => rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId,
    sub: 'otro-sub' }), { code: 'INVALID_INPUT' });
  rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId });
  assert.equal(registry.state(store).principals.get(memberId).identity.sub, 'private-member-sub');
  assert.throws(() => registry.mutate(store, { id: admin.id, epoch: 0 },
    { ...update, requestId: 'forged' }), /GMAIL_AUTH_DENIED/);
});

test('sólo admin consulta historial saneado y catálogo de ámbitos sin acceso al contenido', () => {
  const { registry, store, rpc, memberId, sessions, memberToken, staleToken, admissionCode, advanceClock } = harness();
  rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId });
  advanceClock(7);
  rpc('registryMutate', { action: 'setGrants', requestId: 'grant-1', principalId: memberId,
    grants: [{ role: 'author', programId: 'p1', reportId: 'r1', sectionId: 's1' }] });
  sessions.set(memberToken, registry.principal(store, memberId));
  for (const action of ['siac42PlanningHistory', 'siac42PlanningReports', 'registryList']) {
    assert.throws(() => rpc(action, {}, memberToken), { code: 'NOT_FOUND' });
    assert.throws(() => rpc(action, {}, staleToken), { code: 'UNAUTHENTICATED' });
  }
  const history = rpc('siac42PlanningHistory', { principalId: memberId });
  assert.deepEqual(history.items.map(item => item.action), ['preregister', 'issueAdmission', 'bind', 'setGrants']);
  assert.deepEqual(history.items.at(-1).grants, [{ role: 'author', programId: 'p1', reportId: 'r1', sectionId: 's1' }]);
  assert.equal(history.items.at(-1).principalId, memberId);
  assert.equal(history.items.at(-1).at, 1700000000000 + 7);
  assert.doesNotMatch(JSON.stringify(history), new RegExp(`private-member-sub|${admissionCode}|epoch|requestId|journalActorKey`));
  const reports = rpc('siac42PlanningReports', {});
  assert.deepEqual(reports.programs.map(p => p.id), ['p1', 'p2']);
  assert.equal(reports.programs.find(p => p.id === 'p2').name, 'Programa [omitido]');
  assert.deepEqual(reports.reports[0].sections, [{ id: 's1', parentId: null, title: 'Sección visible' }]);
  assert.doesNotMatch(JSON.stringify(reports), /No se proyecta|actorKey|SECRET_CUSTODY/);
});

test('valida la ruta exacta programa → informe → sección antes de cambiar grants', () => {
  const { rpc, memberId, rows } = harness();
  rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId });
  const length = rows.length;
  for (const scope of [
    { programId: 'p-404', reportId: 'r1', sectionId: 's1' },
    { programId: 'p2', reportId: 'r1', sectionId: 's1' },
    { programId: 'p1', reportId: 'r1', sectionId: 's-404' },
  ]) {
    assert.throws(() => rpc('registryMutate', { action: 'setGrants', requestId: 'grant-1', principalId: memberId,
      grants: [{ role: 'author', ...scope }] }), { code: 'NOT_FOUND' });
  }
  assert.equal(rows.length, length);
  rpc('registryMutate', { action: 'setGrants', requestId: 'grant-1', principalId: memberId, grants: [
    { role: 'author', programId: 'p1', reportId: 'r1', sectionId: 's1' },
    { role: 'reader', programId: 'p2' },
  ] });
  assert.equal(rows.length, length + 1);
});

test('rechaza secciones con ancestros ausentes o cíclicos aunque el ID exista', () => {
  const { context, rpc, memberId, rows } = harness();
  rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId });
  vm.runInContext(`
    const { sections } = planningState.reports.get('r1');
    sections.set('orphan', { id: 'orphan', title: 'Huérfana', parentId: 'missing' });
    sections.set('cycle', { id: 'cycle', title: 'Cíclica', parentId: 'cycle' });
  `, context);
  const length = rows.length;
  for (const sectionId of ['orphan', 'cycle']) {
    assert.throws(() => rpc('registryMutate', { action: 'setGrants', requestId: 'grant-1', principalId: memberId,
      grants: [{ role: 'author', programId: 'p1', reportId: 'r1', sectionId }] }), { code: 'NOT_FOUND' });
  }
  assert.equal(rows.length, length);
  assert.deepEqual(rpc('siac42PlanningReports', {}).reports[0].sections.map(s => s.id), ['s1']);
});

test('si la sesión vence durante la lectura del catálogo, no se escribe el grant', () => {
  const { rpc, runtime, sessions, adminToken, memberId, rows } = harness();
  rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId });
  const { planningJournal } = runtime, length = rows.length;
  runtime.planningJournal = store => {
    const state = planningJournal(store);
    sessions.delete(adminToken);
    return state;
  };
  assert.throws(() => rpc('registryMutate', { action: 'setGrants', requestId: 'grant-1', principalId: memberId,
    grants: [{ role: 'reader', programId: 'p1' }] }), { code: 'UNAUTHENTICATED' });
  assert.equal(rows.length, length);
});

test('sin inyección de pruebas, Planeación usa la lectura de Sheets bajo el lock del padrón', () => {
  const { rpc, runtime } = harness();
  delete runtime.planningJournal;
  assert.deepEqual(rpc('siac42PlanningReports', {}).reports.map(report => report.id), ['r1']);
});

test('el padrón y la auditoría omiten identificadores de custodia pegados en datos de perfil o grants 4.1', () => {
  const { rpc, mutate, admin, memberId } = harness();
  rpc('registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId });
  rpc('registryMutate', { action: 'updateProfile', requestId: 'rename-1', principalId: memberId, name: 'Ana SECRET_CUSTODY' });
  mutate(admin, 'setGrants', { principalId: memberId, grants: [{ role: 'reader', programId: 'SECRET_CUSTODY' }] });
  const roster = rpc('registryList', {});
  const history = rpc('siac42PlanningHistory', { principalId: memberId });
  assert.doesNotMatch(JSON.stringify([roster, history]), /SECRET_CUSTODY/);
  assert.equal(history.items.find(item => item.action === 'updateProfile').name, 'Ana [omitido]');
});
