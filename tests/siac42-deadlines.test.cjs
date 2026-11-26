const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const file = path.resolve(__dirname, '../profiles/gmail42/src/Siac42Deadlines.gs');
const gas = vm.createContext({});
if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), gas, { filename: file });
const call = (name, ...args) => {
  assert.equal(typeof gas[name], 'function', `Falta la API ${name}`);
  return gas[name](...args);
};
const json = data => JSON.parse(JSON.stringify(data));
const fails = (fn, code) => assert.throws(fn, error => error.code === code);
const scope = { programId: 'p1', reportId: 'r1', editionId: 'e1', sectionId: 's1' };
const otherScope = { ...scope, sectionId: 's2' };
const coordinator = { actorId: 'coord', assignmentScopes: [scope, otherScope] };
const author = { actorId: 'author', requestScopes: [scope, otherScope] };
const planner = { actorId: 'planner', planningScopes: [scope] };
const admin = { actorId: 'admin', admin: true };
const at = '2026-11-22T13:30:00.000Z';
const snapshot = () => ({
  programId: 'p1', reportId: 'r1', editionId: 'e1', revision: 5,
  sections: [
    { sectionId: 's1', assignmentId: 'legacy-1', assignees: ['author'], dueDate: '2026-11-24',
      assignedBy: 'legacy-coord', assignedAt: at },
    { sectionId: 's2', assignmentId: 'legacy-2', assignees: ['author'] },
    { sectionId: 's3', assignmentId: null, assignees: [] },
  ],
  events: [],
});
const command = (action, extra = {}) => ({
  ...scope, action, operationId: `op-${action}`, expectedRevision: 5,
  expectedAssignmentId: 'legacy-1', expectedDueDate: '2026-11-24', ...extra,
});
const extension = extra => command('request', { newDueDate: '2026-11-27', justification: 'Se requiere consolidar anexos.', ...extra });
const decision = extra => command('decide', { expectedRevision: 6, requestId: 'request-1', decision: 'approve', ...extra });
const plan = (state, auth, input, id = 'event-1') =>
  json(call('siac42DeadlinesPlan_', state, auth, input, { id, at }));
const project = state => json(call('siac42DeadlinesProject_', state));
// Simulates rehydrating the committed single record plus its canonical
// assignment projection. No sheets, clock, UUID, or email services are loaded.
const commit = (state, change) => {
  assert.ok(change.event);
  assert.equal(change.receipt.revision, state.revision + 1);
  return {
    ...state, revision: change.receipt.revision, events: [...state.events, change.event],
    sections: state.sections.map(section => section.sectionId === change.assignment?.sectionId
      ? change.assignment : section),
  };
};
const requested = () => {
  const state = snapshot();
  return commit(state, plan(state, author, extension(), 'request-1'));
};

test('lista para regularización refleja únicamente asignaciones sin fecha válida e identifica su autoría conocida', () => {
  const state = snapshot();
  state.sections.push({ sectionId: 's4', assignmentId: 'legacy-4', assignees: ['author'],
    dueDate: '2026-02-30', assignedBy: 'other-coord', privateNote: 'no publicar' });
  const view = project(state);
  assert.deepEqual(view.regularization.map(row => row.sectionId), ['s2', 's4']);
  assert.equal(view.sections[0].originalDueDate, '2026-11-24');
  assert.equal(view.sections[0].assignedBy, 'legacy-coord');
  assert.equal(view.regularization[0].dueDate, null);
  assert.equal(view.regularization[0].originalDueDate, null);
  assert.equal(view.regularization[0].assignedAt, null);
  assert.equal(view.regularization[1].assignedBy, 'other-coord');
  assert.ok(!JSON.stringify(view).includes('no publicar'));
});

test('una nueva asignación requiere una fecha real, autoría de servidor y un cambio de responsables', () => {
  const state = snapshot();
  const input = command('assign', { assignees: ['replacement'], dueDate: '2028-02-29' });
  for (const dueDate of [undefined, null, '', '2026-02-29', '2026-11-31', '0000-01-01', '2026-1-09', '2026-11-23\n']) {
    fails(() => plan(state, coordinator, { ...input, dueDate }), 'INVALID_INPUT');
  }
  for (const assignees of [[], ['replacement', 'replacement'], Array(1)]) {
    fails(() => plan(state, coordinator, { ...input, assignees }), 'INVALID_INPUT');
  }
  fails(() => plan(state, coordinator, { ...input, actorId: 'forged' }), 'INVALID_INPUT');
  fails(() => plan(state, coordinator, { ...input, assignees: ['author'] }), 'CONFLICT');
  fails(() => plan(state, author, input), 'FORBIDDEN');
  const change = plan(state, coordinator, input);
  assert.deepEqual(change.assignment, { sectionId: 's1', assignmentId: 'event-1', assignees: ['replacement'],
    dueDate: '2028-02-29', assignedBy: 'coord', assignedAt: at });
  assert.equal(state.sections[0].assignees[0], 'author');
  const view = project(commit(state, change));
  assert.equal(view.sections[0].originalDueDate, '2028-02-29');
  assert.equal(view.history[0].previousDueDate, '2026-11-24');
  assert.equal(view.history[0].actorId, 'coord');
});

test('regularizar registra la fecha aportada sin inventar una fecha original ni reemplazar asignación', () => {
  const state = snapshot();
  const input = command('regularize', { sectionId: 's2', expectedAssignmentId: 'legacy-2',
    expectedDueDate: null, dueDate: '2026-11-27' });
  fails(() => plan(state, author, input), 'FORBIDDEN');
  fails(() => plan(state, coordinator, { ...input, ...scope, expectedAssignmentId: 'legacy-1',
    expectedDueDate: '2026-11-24' }), 'CONFLICT');
  const change = plan(state, coordinator, input);
  assert.equal(change.assignment, null);
  const view = project(commit(state, change));
  assert.deepEqual(view.regularization, []);
  assert.equal(view.sections[1].assignmentId, 'legacy-2');
  assert.equal(view.sections[1].dueDate, '2026-11-27');
  assert.equal(view.sections[1].originalDueDate, null);
  assert.equal(view.history[0].action, 'regularize');
  assert.equal(view.history[0].actorId, 'coord');
});

test('una solicitud exige autor asignado y ámbito exacto; pendiente no altera el límite', () => {
  const state = snapshot();
  fails(() => plan(state, { ...author, actorId: 'other' }, extension()), 'FORBIDDEN');
  fails(() => plan(state, { ...author, requestScopes: [{ ...scope, editionId: 'e2' }] }, extension()), 'FORBIDDEN');
  fails(() => plan(state, { ...author, requestScopes: [{ programId: 'p1', reportId: 'r1' }] }, extension()), 'FORBIDDEN');
  fails(() => plan(state, author, extension({ reportId: 'r2' })), 'NOT_FOUND');
  for (const newDueDate of ['2026-11-24', '2026-11-23']) {
    fails(() => plan(state, author, extension({ newDueDate })), 'INVALID_INPUT');
  }
  fails(() => plan(state, author, extension({ justification: ' \n\t ' })), 'INVALID_INPUT');
  fails(() => plan(state, author, extension({ justification: 'x'.repeat(2001) })), 'INVALID_INPUT');
  fails(() => plan(state, author, extension({ sectionId: 's2', expectedAssignmentId: 'legacy-2', expectedDueDate: null })), 'CONFLICT');
  const change = plan(state, author, extension(), 'request-1');
  assert.equal(change.assignment, null);
  const committed = commit(state, change);
  const view = project(committed);
  assert.equal(view.sections[0].dueDate, '2026-11-24');
  assert.equal(view.requests[0].status, 'pending');
  assert.equal(view.requests[0].requestedBy, 'author');
  assert.equal(view.requests[0].originalDueDate, '2026-11-24');
  assert.equal(view.requests[0].justification, 'Se requiere consolidar anexos.');
  assert.deepEqual(view.outbox.map(({ type, audience, channel }) => [type, audience, channel]),
    [['requested', 'planning', 'internal']]);
  fails(() => plan(committed, author, extension({ expectedRevision: 6, operationId: 'other-op' })), 'CONFLICT');
});

test('solo Planning decide, preserva el vencimiento original y rechazar no cambia el vigente', () => {
  const state = requested();
  const rejected = { decision: 'reject' };
  for (const authority of [{ actorId: 'approver', approval: true, grants: [{ role: 'approver', ...scope }] },
    { actorId: 'planner', planningScopes: [otherScope] }, { actorId: 'planner', planningScopes: [{ reportId: 'r1' }] },
    { actorId: 'admin', admin: 'true' }, coordinator, author]) {
    fails(() => plan(state, authority, decision()), 'FORBIDDEN');
  }
  fails(() => plan(state, { ...planner, planningScopes: [otherScope] }, decision({
    sectionId: 's2', expectedAssignmentId: 'legacy-2', expectedDueDate: null,
  })), 'NOT_FOUND');
  const approved = commit(state, plan(state, planner, decision(), 'approval-1'));
  const view = project(approved);
  assert.equal(view.sections[0].dueDate, '2026-11-27');
  assert.equal(view.sections[0].originalDueDate, '2026-11-24');
  assert.equal(view.requests[0].status, 'approved');
  assert.equal(view.requests[0].decidedBy, 'planner');
  assert.equal(view.history[1].previousDueDate, '2026-11-24');
  assert.equal(view.history[1].dueDate, '2026-11-27');
  assert.deepEqual(view.outbox.map(({ type, recipientId }) => [type, recipientId]),
    [['requested', null], ['approved', 'author']]);
  assert.equal(new Set(view.outbox.map(item => item.id)).size, 2);
  const denied = project(commit(state, plan(state, admin, decision(rejected))));
  assert.equal(denied.requests[0].status, 'rejected');
  assert.equal(denied.requests[0].decidedBy, 'admin');
  assert.equal(denied.sections[0].dueDate, '2026-11-24');
  assert.equal(denied.outbox[1].type, 'rejected');
});

test('el interlock rechaza revisión/fecha obsoleta e impide aprobar contra otra asignación', () => {
  const state = requested();
  fails(() => plan(state, planner, decision({ expectedRevision: 5 })), 'CONFLICT');
  fails(() => plan(state, planner, decision({ expectedDueDate: '2026-11-25' })), 'CONFLICT');
  const input = command('assign', { expectedRevision: 6, assignees: ['other'], dueDate: '2026-11-24' });
  fails(() => plan(state, coordinator, { ...input, expectedDueDate: null }), 'CONFLICT');
  const replaced = commit(state, plan(state, coordinator, input, 'replacement-1'));
  fails(() => plan(replaced, planner, decision({ expectedRevision: 7 })), 'CONFLICT');
  fails(() => plan(replaced, planner, decision({ expectedRevision: 7, expectedAssignmentId: 'replacement-1' })), 'CONFLICT');
  assert.equal(project(replaced).requests[0].actionable, false);
  const approved = commit(state, plan(state, admin, decision(), 'approval-1'));
  fails(() => plan(approved, coordinator, { ...input, expectedRevision: 7 }), 'CONFLICT');
  assert.equal(plan(approved, coordinator, {
    ...input, expectedRevision: 7, expectedDueDate: '2026-11-27',
  }, 'replacement-1').assignment.assignmentId, 'replacement-1');
});

test('el recibo idempotente es exacto por actor/informe/operación y no reemite avisos', () => {
  const state = requested();
  const replay = plan(state, author, extension(), 'unused');
  assert.equal(replay.event, null);
  assert.equal(replay.assignment, null);
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.receipt.revision, 6);
  fails(() => plan(state, author, extension({ justification: 'Se requiere consolidar anexos. ' })), 'CONFLICT');
  fails(() => plan(state, author, extension({ expectedRevision: 6 })), 'CONFLICT');
  fails(() => plan(state, author, extension({ sectionId: 's2' })), 'CONFLICT');
  fails(() => plan(state, { ...author, requestScopes: [] }, extension()), 'FORBIDDEN');
  const approved = commit(state, plan(state, planner, decision({ operationId: 'op-request' }), 'approval-1'));
  assert.equal(plan(approved, planner, decision({ operationId: 'op-request' })).receipt.replayed, true);
  fails(() => plan(approved, planner, decision({ operationId: 'op-request', decision: 'reject' })), 'CONFLICT');
  fails(() => plan(approved, planner, decision({ operationId: 'op-other', expectedRevision: 7,
    expectedDueDate: '2026-11-27' })), 'CONFLICT');
  assert.equal(project(approved).outbox.length, 2);
  const secondScope = { ...scope, reportId: 'r2' };
  const other = snapshot();
  other.reportId = 'r2';
  assert.equal(plan(other, { ...author, requestScopes: [secondScope] }, extension({ reportId: 'r2' })).receipt.replayed, false);
});

test('el callback decide desde la relectura; nunca confirma cambios obsoletos ni repeticiones', () => {
  let latest = snapshot(), committed = 0, reading = false;
  const transaction = work => {
    reading = true;
    try {
      return work(latest, author, change => {
        assert.equal(reading, true);
        latest = commit(latest, json(change));
        committed++;
      });
    } finally { reading = false; }
  };
  const run = input => call('siac42DeadlinesRun_', transaction, input, { id: 'request-1', at });
  fails(() => run(extension({ expectedRevision: 4 })), 'CONFLICT');
  assert.equal(run(extension()).replayed, false);
  assert.equal(run(extension()).replayed, true);
  assert.equal(committed, 1);
  assert.equal(project(latest).outbox.length, 1);
});

test('la proyección no da por confirmada una asignación cuyo efecto canónico falta', () => {
  const state = snapshot();
  const input = command('assign', { assignees: ['replacement'], dueDate: '2026-11-27' });
  const change = plan(state, coordinator, input);
  const partial = { ...state, revision: 6, events: [change.event] };
  fails(() => project(partial), 'INVALID_STATE');
  fails(() => plan(partial, coordinator, input), 'INVALID_STATE');
  const committed = commit(state, change);
  const inconsistent = { ...committed, sections: [
    { ...committed.sections[0], assignees: ['other'] }, ...committed.sections.slice(1),
  ] };
  fails(() => project(inconsistent), 'INVALID_STATE');
});

test('replay rechaza una decisión registrada después de sustituir la generación de asignación', () => {
  const state = requested();
  const approved = plan(state, planner, decision(), 'approve-1');
  const replaced = commit(state, plan(state, coordinator,
    command('assign', { expectedRevision: 6, assignees: ['replacement'], dueDate: '2026-11-27' }), 'replace-1'));
  approved.event.command.expectedRevision = 7;
  fails(() => project({ ...replaced, revision: 8, events: [...replaced.events, approved.event] }), 'INVALID_STATE');
});

test('el adaptador no puede devolver un recibo fabricado ni confirmar asincrónicamente', () => {
  const run = transaction => call('siac42DeadlinesRun_', transaction, extension(), { id: 'request-1', at });
  fails(() => run(work => {
    work(snapshot(), author, () => {});
    return { replayed: true };
  }), 'INVALID_STATE');
  fails(() => run(work => work(snapshot(), author, () => Promise.resolve())), 'INVALID_STATE');
  assert.throws(() => run(work => work(snapshot(), author, () => { throw Error('commit falló'); })), /commit falló/);
});
