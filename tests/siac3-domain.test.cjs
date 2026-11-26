const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const coordinator = 'coord@example.test';
const author = 'author@example.test';
const reviewer = 'review@example.test';
const other = 'other@example.test';
const roles = { [coordinator]: 'coordinator', [author]: 'contributor', [reviewer]: 'contributor', [other]: 'contributor' };
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plain = value => JSON.parse(JSON.stringify(value));
const policy = { separateDuties: true, allowCoassignment: true, requiredSectionIds: [] };

function fixture(workflowPolicy = policy, createLayout = true) {
  const vmContext = vm.createContext({});
  for (const file of ['Validation.gs', 'Journal.gs', 'Domain.gs', 'Documents.gs', 'Workflow.gs']) {
    const path = resolve(__dirname, '../src', file);
    if (existsSync(path)) vm.runInContext(readFileSync(path, 'utf8'), vmContext, { filename: file });
  }
  const events = [];
  let n = 1;
  let operation = 100000;
  const layout = {
    example: { a: { number: '7', tables: [{ id: 't1', title: 'Tabla uno', headers: ['Valor'] }] } }
  };
  const context = {
    actors: roles, email: coordinator, workflowPolicy,
    catalog: [{ id: 'example', title: 'Versión sintética', nodes: [
      { id: 'a', parentId: null, title: 'Sección A', kind: 'section' },
      { id: 'b', parentId: null, title: 'Sección B', kind: 'section' }
    ] }],
    documentLayouts: createLayout ? layout : {},
    id: () => uuid(n++), now: () => '2026-11-19T12:00:00.000Z',
    deriveEvidenceStorageId: ({ actorEmail, reportId, operationId }) =>
      createHash('sha256').update(JSON.stringify([actorEmail, reportId, operationId])).digest('hex'),
    transaction: callback => callback(events, event => events.push(plain(event)))
  };
  const call = (action, payload, email = coordinator) => plain(vmContext.siacDispatch_(action, payload, { ...context, email }));
  const programId = ok(call('createProgram', { name: 'Programa ficticio' })).id;
  const newReport = () => ok(call('createReport', {
    programId, macrostructureId: 'example', title: 'Informe ficticio', period: '2026-2', reportYear: 2026
  })).id;
  const reportId = newReport();
  const op = () => uuid(operation++);
  const activate = (selected = reviewer) => call('workflowActivate', { reportId, reviewerEmail: selected, operationId: op() });
  const get = (email = coordinator) => ok(call('workflowGet', { reportId }, email));
  const command = (view = get()) => ({ reportId, editionId: view.editionId, expectedRevision: view.revision, operationId: op() });
  const assign = (sectionId, assignees, dueDate) => call('workflowAssign', { ...command(), sectionId, assignees, dueDate });
  const transition = (transition, email = coordinator, observation) => call('workflowTransition', { ...command(), transition, observation }, email);
  const callInternal = (name, email, ...args) => {
    assert.equal(typeof vmContext[name], 'function', `Falta la entrada interna ${name}`);
    return plain(vmContext[name](...args, { ...context, email }));
  };
  const storageKey = (payload, actorEmail = author) => context.deriveEvidenceStorageId({
    actorEmail, reportId: payload.reportId, operationId: payload.operationId
  });
  return { events, context, call, reportId, newReport, op, activate, get, command, assign, transition, callInternal, layout, storageKey };
}

function ok(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function fails(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, code);
}

test('activa un solo informe mediante política de contexto y solo coordinación', () => {
  const disabled = fixture(null);
  fails(disabled.activate(), 'FORBIDDEN');
  const f = fixture();
  const legacy = f.newReport();
  fails(f.call('workflowActivate', { reportId: f.reportId, reviewerEmail: reviewer, operationId: f.op() }, author), 'FORBIDDEN');
  const activated = ok(f.activate());
  assert.equal(activated.state, 'Borrador');
  assert.equal(activated.revision, 0);
  assert.equal(f.get().editionId, activated.editionId);
  assert.equal(ok(f.call('workflowGet', { reportId: legacy })).active, false);
  assert.equal(ok(f.call('draft', { reportId: legacy })).title, 'Informe ficticio');
  fails(f.call('draft', { reportId: f.reportId }), 'FORBIDDEN');
  fails(f.call('documentModel', { reportId: f.reportId }), 'FORBIDDEN');
  f.context.workflowPolicy = undefined;
  assert.equal(f.get().state, 'Borrador');
});

test('la vista inactiva solo ofrece candidaturas del padrón elegible a coordinación', () => {
  const f = fixture();
  f.context.actors = Object.assign(Object.create({ 'heredado@example.test': 'contributor' }), roles, {
    'sin-rol@example.test': 'admin',
    'sin-correo': 'contributor',
    'COORD@example.test': 'coordinator'
  });
  const legacy = { reportId: f.reportId, sectionId: 'a' };
  ok(f.call('assignSection', { ...legacy, assignee: author, revision: 0 }));
  assert.deepEqual(f.get(), { active: false, canActivate: true, reviewerCandidates: [author, other, reviewer] });
  assert.deepEqual(f.get(author), { active: false, canActivate: false });
  f.context.actors = { [coordinator]: 'coordinator' };
  assert.deepEqual(f.get().reviewerCandidates, []);
  f.context.workflowPolicy = null;
  assert.deepEqual(f.get(), { active: false, canActivate: false, reviewerCandidates: [] });
});

test('la única coordinación no puede designarse con segregación ni agregar un evento', () => {
  const f = fixture();
  const before = plain(f.events);
  fails(f.activate(coordinator), 'INVALID_STATE');
  fails(f.activate('no-admitido@example.test'), 'INVALID_INPUT');
  assert.deepEqual(f.events, before);
  assert.equal(f.get().active, false);
  assert.equal(ok(f.activate()).state, 'Borrador');
  assert.equal(Object.hasOwn(f.get(), 'reviewerCandidates'), false);
});

test('una coordinación puede revisar si queda otro aprobador y el replay no requiere el padrón actual', () => {
  const f = fixture();
  const approver = 'approval@example.test';
  f.context.actors = { ...roles, [approver]: 'coordinator' };
  assert.deepEqual(f.get().reviewerCandidates, [approver, author, coordinator, other, reviewer]);
  const payload = { reportId: f.reportId, reviewerEmail: coordinator, operationId: f.op() };
  const activated = ok(f.call('workflowActivate', payload));
  ok(f.assign('a', [author]));
  ok(f.transition('submit', author));
  ok(f.transition('validate', coordinator));
  ok(f.transition('approve', approver));
  const count = f.events.length;
  f.context.actors = { [coordinator]: 'coordinator' };
  assert.equal(f.get().state, 'Aprobado');
  assert.deepEqual(ok(f.call('workflowActivate', payload)), activated);
  assert.equal(f.events.length, count);
});

test('sin segregación la única coordinación es una candidatura y puede activar', () => {
  const f = fixture({ ...policy, separateDuties: false });
  f.context.actors = { [coordinator]: 'coordinator' };
  assert.deepEqual(f.get().reviewerCandidates, [coordinator]);
  assert.equal(ok(f.activate(coordinator)).state, 'Borrador');
});

test('un revisor designado ve su informe, no otros informes ni sus secciones', () => {
  const f = fixture();
  const unrelated = f.newReport();
  ok(f.activate());
  assert.equal(f.get(reviewer).state, 'Borrador');
  assert.deepEqual(ok(f.call('list', {}, reviewer)).reports.map(item => item.id), [f.reportId]);
  assert.equal(ok(f.call('getReport', { reportId: f.reportId }, reviewer)).sections.length, 2);
  for (const action of ['workflowGet', 'getReport', 'evidenceList']) {
    fails(f.call(action, { reportId: unrelated }, reviewer), 'NOT_FOUND');
    fails(f.call(action, { reportId: f.reportId }, other), 'NOT_FOUND');
  }
});

test('cada cambio usa revisión común, tiene idempotencia por actor/informe y requiere edición vigente', () => {
  const f = fixture();
  ok(f.activate());
  const cmd = f.command();
  const args = { ...cmd, sectionId: 'a', assignees: [other, author], dueDate: '2026-11-27' };
  const receipt = ok(f.call('workflowAssign', args));
  assert.deepEqual(ok(f.call('workflowAssign', { ...args, assignees: [author, other] })), receipt);
  fails(f.call('workflowAssign', { ...args, sectionId: 'b' }), 'CONFLICT');
  fails(f.call('workflowAssign', { ...args, operationId: 'not-a-uuid' }), 'INVALID_INPUT');
  fails(f.call('workflowAssign', { ...args, sectionId: 'b', operationId: f.op() }), 'CONFLICT');
  fails(f.call('workflowAssign', { ...args, ...f.command(), editionId: uuid(700) }), 'CONFLICT');
  const stale = f.command();
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 1, content: 'A' }, author));
  fails(f.call('workflowAssign', { ...stale, sectionId: 'b', assignees: [author] }), 'CONFLICT');
  const visible = ok(f.call('getReport', { reportId: f.reportId }, other)).sections;
  assert.deepEqual(visible.map(section => section.id), ['a']);
  assert.deepEqual(visible[0].assignees, [author, other]);
  assert.equal(visible[0].dueDate, '2026-11-27');
  assert.equal(f.get().history.filter(item => item.action === 'workflowAssign').length, 1);
  const notices = f.get(other).notifications;
  assert.equal(notices.length, 1);
  assert.deepEqual(f.get(other).notifications, notices);
  assert.equal(notices[0].simulated, true);
});

test('política configurable exige asignación y contenido solo en las secciones indicadas', () => {
  const f = fixture({ ...policy, allowCoassignment: false, requiredSectionIds: ['a'] });
  ok(f.activate());
  fails(f.assign('a', [author, other]), 'INVALID_INPUT');
  fails(f.transition('submit'), 'INVALID_STATE');
  ok(f.assign('a', [author]));
  fails(f.transition('submit', author), 'INVALID_STATE');
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 1, content: 'Completo' }, author));
  assert.equal(ok(f.transition('submit', author)).state, 'Enviado');
});

test('devuelve con observación, reenvía con predecesor y consolida tras decisiones distintas', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author, other]));
  const sent = ok(f.transition('submit', author));
  fails(f.transition('approve'), 'INVALID_STATE');
  fails(f.transition('validate', author), 'FORBIDDEN');
  fails(f.transition('return', reviewer, '  '), 'INVALID_INPUT');
  const stale = f.command();
  assert.equal(ok(f.transition('return', reviewer, 'Ajustar la sección')).state, 'Devuelto');
  const resent = ok(f.transition('submit', author));
  assert.notEqual(resent.editionId, sent.editionId);
  assert.equal(f.get().editions.find(item => item.editionId === resent.editionId).predecessorEditionId, sent.editionId);
  fails(f.call('workflowTransition', { ...stale, transition: 'validate' }, reviewer), 'CONFLICT');
  assert.equal(ok(f.transition('validate', reviewer)).state, 'Validado');
  fails(f.transition('consolidate'), 'INVALID_STATE');
  assert.equal(ok(f.transition('approve')).state, 'Aprobado');
  assert.equal(ok(f.transition('consolidate')).state, 'Consolidado');
});

test('separa la decisión del revisor cuando es responsable y permite desactivar la regla', () => {
  for (const separateDuties of [true, false]) {
    const f = fixture({ ...policy, separateDuties });
    ok(f.activate());
    ok(f.assign('a', [author, reviewer]));
    if (separateDuties) {
      const count = f.events.length;
      fails(f.transition('submit', author), 'INVALID_STATE');
      assert.equal(f.events.length, count);
      assert.equal(f.get().state, 'Borrador');
      assert.ok(!f.get(author).transitions.includes('submit'));
    } else {
      ok(f.transition('submit', author));
      assert.equal(ok(f.transition('validate', reviewer)).state, 'Validado');
    }
  }
});

test('vías legadas activadas revisan estado y no revelan secciones a no autorizados', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const write = { ...f.command(), sectionId: 'a', revision: 1, content: 'Uno' };
  fails(f.call('saveContent', { ...write, content: null }, other), 'NOT_FOUND');
  fails(f.call('saveContent', { reportId: f.reportId, sectionId: 'a', revision: 1, content: 'Uno' }, author), 'INVALID_INPUT');
  ok(f.call('saveContent', write, author));
  ok(f.transition('submit', author));
  for (const [action, values, email] of [
    ['assignSection', { assignee: other }, coordinator],
    ['saveContent', { content: 'Dos' }, author],
    ['saveMaterials', { tables: [], references: [] }, author]
  ]) fails(f.call(action, { ...f.command(), sectionId: 'a', revision: 2, ...values }, email), 'INVALID_STATE');
  assert.equal(ok(f.call('getReport', { reportId: f.reportId }, author)).sections[0].content, 'Uno');
});

test('un borrador de corrección conserva la edición original con tablas, layout y decisiones', () => {
  const f = fixture(policy, false);
  ok(f.activate());
  ok(f.assign('a', [author]));
  f.context.documentLayouts = f.layout;
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 1, content: 'Narrativa original' }, author));
  ok(f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision: 2,
    tables: [{ templateId: 't1', rows: [['Dato original']] }], references: [{ title: 'Fuente original' }] }, author));
  const sent = ok(f.transition('submit', author));
  const submitRow = f.events.at(-1);
  assert.doesNotMatch(JSON.stringify(submitRow), /Narrativa original|Dato original|Fuente original/);
  ok(f.transition('validate', reviewer));
  ok(f.transition('approve'));
  ok(f.transition('consolidate'));
  const modelFor = (editionId, email) => f.call('workflowDocumentModel', { reportId: f.reportId, editionId }, email);
  const fixed = ok(modelFor(sent.editionId));
  assert.equal(fixed.sections[0].number, '7');
  assert.deepEqual(fixed.sections[0].tables[0].rows, [['Dato original']]);
  assert.equal(fixed.editionState, 'Consolidado');
  assert.match(fixed.notice, /no institucional/i);
  fails(modelFor(sent.editionId, reviewer), 'FORBIDDEN');
  const draft = ok(f.transition('correct'));
  assert.notEqual(draft.editionId, sent.editionId);
  assert.deepEqual(f.get().editions.at(-1), { editionId: draft.editionId, predecessorEditionId: sent.editionId,
    state: 'Borrador', submittedAt: null, decisions: [] });
  f.context.documentLayouts.example.a.number = '99';
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 3, content: 'Narrativa corregida' }, author));
  ok(f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision: 4,
    tables: [{ templateId: 't1', rows: [['Dato nuevo']] }], references: [] }, author));
  assert.equal(ok(modelFor(draft.editionId)).sections[0].content, 'Narrativa corregida');
  assert.deepEqual(ok(modelFor(sent.editionId)), fixed);
  assert.deepEqual(f.get().editions[0].decisions.map(item => item.transition), ['validate', 'approve', 'consolidate']);
});

test('replay rechaza eventos v2 alterados y escrituras legadas sobre informes activados', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const sent = ok(f.transition('submit', author));
  ok(f.transition('validate', reviewer));
  const good = f.events.at(-1);
  for (const corrupt of [
    row => { row.actor.email = author; },
    row => { row.data.command.expectedRevision++; },
    row => { row.data.command.editionId = uuid(700); },
    row => { row.data.command.input.transition = 'consolidate'; },
    row => { row.data.command.input.extra = true; },
    row => { row.data.command.operationId = f.events.at(-2).data.command.operationId; row.actor.email = author; },
    row => { row.data.documentLayout = {}; }
  ]) {
    const bad = plain(good);
    corrupt(bad);
    f.events[f.events.length - 1] = bad;
    fails(f.call('workflowGet', { reportId: f.reportId }), 'INTERNAL');
  }
  f.events[f.events.length - 1] = good;
  f.events.push({ v: 1, id: uuid(704), at: good.at, actor: { email: author, role: 'contributor' },
    action: 'saveContent', data: { reportId: f.reportId, sectionId: 'a', revision: 2, content: 'Evasión' } });
  fails(f.call('workflowGet', { reportId: f.reportId }), 'INTERNAL');
  f.events.pop();
  assert.equal(f.get().editionId, sent.editionId);
});

test('antes de confirmar no hay descarga; el blob se registra solo con metadatos del servidor', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const upload = { ...f.command(), title: 'Evidencia sintética.pdf', sectionIds: ['a'] };
  const verified = { sha256: 'a'.repeat(64), byteLength: 30, mimeType: 'application/pdf' };
  const storageId = f.storageKey(upload);
  const stored = { ...verified, storageId };
  const prep = () => f.callInternal('siacEvidencePrepare_', author, upload, verified);
  fails(f.call('evidenceCommit', upload, author), 'INVALID_ACTION');
  fails(f.callInternal('siacEvidencePrepare_', author, { ...upload, storageId: 'forged' }, verified), 'INVALID_INPUT');
  const { intent, committed } = ok(prep());
  assert.equal(committed, false);
  assert.deepEqual(ok(f.call('evidenceList', { reportId: f.reportId }, author)), { items: [] });
  fails(f.callInternal('siacEvidenceCommit_', other, intent, stored), 'FORBIDDEN');
  fails(f.callInternal('siacEvidenceCommit_', author, intent, { ...stored, sha256: 'b'.repeat(64) }), 'CONFLICT');
  const receipt = ok(f.callInternal('siacEvidenceCommit_', author, intent, stored));
  assert.deepEqual(ok(prep()), { committed: true, receipt });
  assert.deepEqual(ok(f.callInternal('siacEvidenceCommit_', author, intent, stored)), receipt);
  fails(f.callInternal('siacEvidencePrepare_', author, upload, { ...verified, sha256: 'b'.repeat(64) }), 'CONFLICT');
  fails(f.callInternal('siacEvidenceCommit_', author, intent, { ...stored, storageId: 'another-storage-key' }), 'CONFLICT');
  const download = { reportId: f.reportId, evidenceId: receipt.evidenceId, versionId: receipt.versionId };
  assert.equal(ok(f.callInternal('siacEvidenceResolve_', reviewer, download)).storageId, storageId);
  fails(f.callInternal('siacEvidenceResolve_', other, download), 'NOT_FOUND');
  const publicViews = [ok(f.call('evidenceList', { reportId: f.reportId }, author)), f.get(author), receipt];
  assert.doesNotMatch(JSON.stringify(publicViews), new RegExp(`${storageId}|storageId|sha256`));
  assert.equal(ok(f.callInternal('siacEvidenceInventory_', coordinator)).items[0].storageId, storageId);
  fails(f.call('evidenceInventory', {}, coordinator), 'INVALID_ACTION');
  fails(f.callInternal('siacEvidenceInventory_', author), 'FORBIDDEN');
});

test('confirma un blob solo si la edición y el ámbito siguen vigentes tras almacenarlo', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const upload = { ...f.command(), title: 'Anexo', sectionIds: ['a'] };
  const verified = { sha256: 'c'.repeat(64), byteLength: 20, mimeType: 'application/pdf' };
  const { intent } = ok(f.callInternal('siacEvidencePrepare_', author, upload, verified));
  ok(f.assign('a', [author, other]));
  fails(f.callInternal('siacEvidenceCommit_', author, intent, { ...verified, storageId: f.storageKey(upload) }), 'CONFLICT');
  const freshPayload = { ...upload, ...f.command() };
  const fresh = ok(f.callInternal('siacEvidencePrepare_', author, freshPayload, verified)).intent;
  ok(f.assign('a', [other]));
  fails(f.callInternal('siacEvidenceCommit_', author, fresh, { ...verified, storageId: f.storageKey(freshPayload) }), 'NOT_FOUND');
  assert.deepEqual(ok(f.callInternal('siacEvidenceInventory_', coordinator)), { items: [] });
});

test('una evidencia multisección aplica alcance por versión y fija anexos del envío', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.assign('b', [author, other]));
  const add = (values, email) => f.call('evidenceLink', { ...f.command(), ...values }, email);
  const first = ok(add({ title: 'Versión Uno', url: 'https://example.test/uno', sectionIds: ['a', 'b'] }, author));
  const { editionId } = ok(f.transition('submit', author));
  ok(f.transition('validate', reviewer));
  ok(f.transition('approve'));
  ok(f.transition('consolidate'));
  ok(f.transition('correct'));
  ok(f.assign('b', [other]));
  fails(f.call('evidenceLink', { ...f.command(), evidenceId: first.evidenceId, title: 'No permitida',
    url: 'https://example.test/no', sectionIds: ['b'] }, author), 'NOT_FOUND');
  fails(add({ title: 'Insegura', url: 'javascript:alert(1)', sectionIds: ['a'] }), 'INVALID_INPUT');
  const second = ok(add({ evidenceId: first.evidenceId, title: 'Versión Dos',
    url: 'https://example.test/dos', sectionIds: ['a'] }, author));
  const read = (email, more) => ok(f.call('evidenceList', { reportId: f.reportId, ...more }, email)).items;
  assert.deepEqual(read(author)[0].versions.map(item => [item.versionId, item.sectionIds]),
    [[second.versionId, ['a']], [first.versionId, ['a']]]);
  assert.deepEqual(read(other)[0].versions.map(item => [item.versionId, item.sectionIds]), [[first.versionId, ['b']]]);
  assert.deepEqual(read(reviewer, { query: 'versión dos' })[0].versions.map(item => item.versionId), [second.versionId]);
  assert.deepEqual(read(other, { query: 'versión dos' }), []);
  assert.deepEqual(read(author, { editionId })[0].versions.map(item => item.versionId), [first.versionId]);
  const fixed = ok(f.call('workflowDocumentModel', { reportId: f.reportId, editionId }));
  assert.deepEqual(fixed.evidenceIndex.map(item => [item.versionId, item.title]), [[first.versionId, 'Versión Uno']]);
  assert.deepEqual(fixed.sections[1].evidenceReferences, [{ evidenceId: first.evidenceId, versionId: first.versionId }]);
  assert.doesNotMatch(JSON.stringify(fixed), /Versión Dos|storageId/);
  const newer = ok(f.transition('submit', author)).editionId;
  assert.deepEqual(read(other, { editionId: newer })[0].versions.map(item => [item.versionId, item.sectionIds]), [[first.versionId, ['b']]]);
  const newModel = ok(f.call('workflowReadEdition', { reportId: f.reportId, editionId: newer }, reviewer));
  assert.deepEqual(newModel.sections.map(section => section.evidenceReferences[0].versionId), [second.versionId, first.versionId]);
  assert.deepEqual(f.get(other).history.filter(item => item.action === 'evidenceLink').map(item => item.sectionIds), [['b']]);
});

test('el tope compartido de 2000 conserva lecturas y reintentos pero no escrituras nuevas', () => {
  const f = fixture();
  ok(f.activate());
  const args = { ...f.command(), sectionId: 'a', assignees: [author] };
  const receipt = ok(f.call('workflowAssign', args));
  while (f.events.length < 1999) {
    const i = f.events.length;
    f.events.push({ v: 1, id: uuid(i + 6000), at: '2026-11-19T12:00:00.000Z',
      actor: { email: coordinator, role: 'coordinator' }, action: 'createProgram', data: { id: `program-${i}`, name: `Programa ${i}` } });
  }
  ok(f.assign('b', [other]));
  assert.equal(f.events.length, 2000);
  assert.equal(f.get().revision, 2);
  assert.deepEqual(ok(f.call('workflowAssign', args)), receipt);
  fails(f.assign('a', [other]), 'LIMIT_REACHED');
  fails(f.callInternal('siacEvidencePrepare_', author, { ...f.command(), sectionIds: ['a'], title: 'Tope' },
    { sha256: 'd'.repeat(64), byteLength: 10, mimeType: 'application/pdf' }), 'LIMIT_REACHED');
  assert.equal(f.events.length, 2000);
});

test('los avisos de vencimiento simulados son estables y no se revelan fuera de su sección', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author], '2026-11-19'));
  ok(f.assign('b', [other], '2026-11-19'));
  assert.deepEqual(f.get(author).notifications.map(notice => notice.type), ['assignment']);
  f.context.now = () => '2026-11-20T00:00:00.000Z';
  const notices = f.get(author).notifications;
  assert.deepEqual(notices.map(notice => [notice.type, notice.sectionId, notice.simulated]),
    [['assignment', 'a', true], ['overdue', 'a', true]]);
  f.context.now = () => '2026-11-22T12:00:00.000Z';
  assert.deepEqual(f.get(author).notifications, notices);
  assert.notEqual(f.get(other).notifications.at(-1).id, notices.at(-1).id);
  ok(f.transition('submit', author));
  assert.deepEqual(f.get(author).notifications.map(notice => notice.type), ['assignment']);
});

test('congela el layout efectivo al enviar aunque nunca se hayan guardado materiales', () => {
  const f = fixture(policy, false);
  ok(f.activate());
  f.context.documentLayouts = f.layout;
  ok(f.assign('a', [author]));
  const { editionId } = ok(f.transition('submit', author));
  f.context.documentLayouts = {};
  const fixed = ok(f.call('workflowDocumentModel', { reportId: f.reportId, editionId }));
  assert.equal(fixed.sections[0].number, '7');
  assert.equal(fixed.sections[0].tables[0].id, 't1');
});

test('las claves de operación se pueden reutilizar por otro actor o informe pero no en la misma bitácora', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author, other]));
  const first = { ...f.command(), sectionId: 'a', revision: 1, content: 'Uno' };
  ok(f.call('saveContent', first, author));
  const second = { ...f.command(), operationId: first.operationId, sectionId: 'a', revision: 2, content: 'Dos' };
  ok(f.call('saveContent', second, other));
  const anotherId = f.newReport();
  ok(f.call('workflowActivate', { reportId: anotherId, reviewerEmail: reviewer, operationId: first.operationId }));
  const duplicate = plain(f.events.find(row => row.action === 'saveContent' && row.actor.email === other));
  duplicate.id = uuid(901);
  duplicate.data.command.expectedRevision++;
  duplicate.data.command.input.revision++;
  f.events.push(duplicate);
  fails(f.call('list', {}), 'INTERNAL');
});

test('replay rechaza datos anexos al sobre v2 y colisiones de ediciones entre informes', () => {
  const f = fixture();
  const first = ok(f.activate());
  const secondId = f.newReport();
  ok(f.call('workflowActivate', { reportId: secondId, reviewerEmail: reviewer, operationId: f.op() }));
  const good = f.events.at(-1);
  for (const corrupt of [
    row => { row.document = { confidential: 'Copia no autorizada' }; },
    row => { row.data.nextEditionId = first.editionId; }
  ]) {
    const bad = plain(good);
    corrupt(bad);
    f.events[f.events.length - 1] = bad;
    fails(f.call('workflowGet', { reportId: f.reportId }), 'INTERNAL');
  }
});

test('reemplazar un blob conserva las claves antiguas en reconciliación y comprueba versión al descargar', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.assign('b', [author, other]));
  const keys = [];
  const store = (sectionIds, evidenceId, forceKey) => {
    const input = { ...f.command(), title: 'Anexo', sectionIds, ...(evidenceId ? { evidenceId } : {}) };
    const verified = { sha256: 'a'.repeat(64), byteLength: 15, mimeType: 'application/pdf' };
    const { intent } = ok(f.callInternal('siacEvidencePrepare_', author, input, verified));
    const storageId = forceKey ?? f.storageKey(input);
    if (!forceKey) keys.push(storageId);
    return f.callInternal('siacEvidenceCommit_', author, intent, { ...verified, storageId });
  };
  const first = ok(store(['a', 'b']));
  const { editionId } = ok(f.transition('submit', author));
  ok(f.transition('return', reviewer, 'Actualizar evidencia'));
  ok(f.assign('b', [other]));
  fails(store(['a'], first.evidenceId, keys[0]), 'CONFLICT');
  const second = ok(store(['a'], first.evidenceId));
  assert.deepEqual(ok(f.callInternal('siacEvidenceInventory_', coordinator)).items.map(item => item.storageId), keys);
  const resolve = (versionId, email, more) => f.callInternal('siacEvidenceResolve_', email,
    { reportId: f.reportId, evidenceId: first.evidenceId, versionId, ...more });
  assert.equal(ok(resolve(first.versionId, other, { editionId })).storageId, keys[0]);
  fails(resolve(second.versionId, other), 'NOT_FOUND');
  fails(resolve(second.versionId, author, { editionId }), 'NOT_FOUND');
  const sent = ok(f.transition('submit', author));
  assert.equal(ok(resolve(second.versionId, author, { editionId: sent.editionId })).storageId, keys[1]);
  assert.equal(ok(resolve(first.versionId, other, { editionId: sent.editionId })).storageId, keys[0]);
  fails(resolve(first.versionId, author, { editionId: sent.editionId }), 'NOT_FOUND');
});

test('reintenta la misma activación aunque cambie la política sin reactivar ni sustituir al revisor', () => {
  const f = fixture();
  const payload = { reportId: f.reportId, operationId: f.op(), reviewerEmail: reviewer };
  const created = ok(f.call('workflowActivate', payload));
  const count = f.events.length;
  f.context.workflowPolicy = null;
  assert.deepEqual(ok(f.call('workflowActivate', payload)), created);
  fails(f.call('workflowActivate', { ...payload, reviewerEmail: other }), 'CONFLICT');
  assert.equal(f.events.length, count);
  assert.equal(f.get().reviewerEmail, reviewer);
});

test('una devolución guarda observación multilínea explícita en la edición revisada', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.transition('submit', author));
  ok(f.transition('return', reviewer, '  Aclarar las cifras.\nAdjuntar soporte.  '));
  assert.equal(f.get().editions[0].decisions[0].observation, 'Aclarar las cifras.\nAdjuntar soporte.');
});

test('el revisor lee la edición enviada exacta tras editar el devuelto sin permiso de exportar', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const read = (editionId, email = reviewer, reportId = f.reportId) =>
    f.call('workflowReadEdition', { reportId, editionId }, email);
  fails(read(f.get().editionId), 'INVALID_STATE');
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 1, content: 'Contenido fijado' }, author));
  ok(f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision: 2,
    tables: [{ templateId: 't1', rows: [['Dato fijado']] }], references: [] }, author));
  const link = ok(f.call('evidenceLink', { ...f.command(), sectionIds: ['a'],
    title: 'Soporte fijado', url: 'https://example.test/fijado' }, author));
  const { editionId } = ok(f.transition('submit', author));
  ok(f.transition('return', reviewer, 'Cambiar el contenido'));
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 3, content: 'Contenido vivo' }, author));
  const fixed = ok(read(editionId));
  assert.equal(fixed.sections[0].content, 'Contenido fijado');
  assert.deepEqual(fixed.sections[0].savedTables, [{ templateId: 't1', rows: [['Dato fijado']] }]);
  assert.equal(fixed.documentLayout.a.number, '7');
  assert.equal(fixed.evidenceIndex[0].versionId, link.versionId);
  assert.deepEqual(ok(read(editionId, coordinator)), fixed);
  fails(read(editionId, author), 'NOT_FOUND');
  fails(read(editionId, reviewer, f.newReport()), 'NOT_FOUND');
  fails(read(editionId, 'fuera@example.test'), 'UNAUTHENTICATED');
  fails(f.call('workflowDocumentModel', { reportId: f.reportId, editionId }, reviewer), 'FORBIDDEN');
});

test('segregación rechaza un envío sin revisor o aprobador disponible antes de escribir', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const count = f.events.length;
  fails(f.transition('submit', coordinator), 'INVALID_STATE'); // La única coordinación intentaría enviar su propia edición.
  f.context.actors = { [coordinator]: 'coordinator', [author]: 'contributor' };
  fails(f.transition('submit', author), 'INVALID_STATE'); // El revisor fue retirado del piloto.
  assert.equal(f.events.length, count);
  f.context.actors = roles;
  const signed = ok(f.transition('submit', author));
  f.context.actors = { [coordinator]: 'coordinator', [author]: 'contributor' };
  assert.equal(f.get().editionId, signed.editionId); // Replay no depende del padrón de hoy.
});

test('con segregación quien valida no aprueba y coordinación puede consolidar después de aprobar', () => {
  const f = fixture();
  f.context.actors = { ...roles, [reviewer]: 'coordinator' };
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.transition('submit', author));
  ok(f.transition('validate', reviewer));
  fails(f.transition('approve', reviewer), 'FORBIDDEN');
  ok(f.transition('approve', coordinator));
  assert.equal(ok(f.transition('consolidate', coordinator)).state, 'Consolidado');
});

test('la autoría de material arrastrado no se pierde tras reasignar y reescribir contenido o algunas filas', () => {
  const f = fixture();
  const legacy = { reportId: f.reportId, sectionId: 'a' };
  ok(f.call('assignSection', { ...legacy, assignee: reviewer, revision: 0 }));
  ok(f.call('saveContent', { ...legacy, revision: 1, content: 'Texto anterior' }, reviewer));
  ok(f.call('saveMaterials', { ...legacy, revision: 2,
    tables: [{ templateId: 't1', rows: [['Fila anterior']] }], references: [{ title: 'Fuente anterior' }] }, reviewer));
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 4, content: '' }, author));
  ok(f.call('saveContent', { ...f.command(), sectionId: 'a', revision: 5, content: 'Texto actual' }, author));
  ok(f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision: 6,
    tables: [{ templateId: 't1', rows: [['Fila actual'], ['Fila anterior']] }],
    references: [{ title: 'Fuente actual' }] }, author));
  fails(f.transition('submit', author), 'INVALID_STATE');
  ok(f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision: 7,
    tables: [{ templateId: 't1', rows: [['Fila actual']] }], references: [{ title: 'Fuente actual' }] }, author));
  assert.equal(ok(f.transition('submit', author)).state, 'Enviado');
});

test('replay impide un envío alterado que vuelve autor al revisor, sin depender del padrón actual', () => {
  const f = fixture();
  f.context.actors = { ...roles, [reviewer]: 'coordinator' };
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.transition('submit', author));
  f.events.at(-1).actor = { email: reviewer, role: 'coordinator' };
  fails(f.call('workflowGet', { reportId: f.reportId }), 'INTERNAL');
});

test('preadmisión valida identidad, sección, edición y revisión sin recibir bytes', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const payload = { ...f.command(), title: 'Anexo', sectionIds: ['a'] };
  const admit = (values, email = author) => f.callInternal('siacEvidenceAdmit_', email, values);
  assert.deepEqual(ok(admit(payload)), { retry: false });
  fails(admit(payload, other), 'NOT_FOUND');
  fails(admit({ ...payload, sha256: 'a'.repeat(64) }), 'INVALID_INPUT');
  fails(admit({ ...payload, title: '' }), 'INVALID_INPUT');
  fails(admit({ ...payload, editionId: uuid(701) }), 'CONFLICT');
  ok(f.assign('a', [author, other]));
  fails(admit(payload), 'CONFLICT');
});

test('una admisión de reintento compara el DTO sin bytes y luego prepare verifica su manifiesto', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const input = { ...f.command(), title: 'Anexo', sectionIds: ['a'] };
  const manifest = { sha256: 'a'.repeat(64), byteLength: 15, mimeType: 'application/pdf' };
  const prepare = (payload, verified) => f.callInternal('siacEvidencePrepare_', author, payload, verified);
  const { intent } = ok(prepare(input, manifest));
  ok(f.callInternal('siacEvidenceCommit_', author, intent, { ...manifest, storageId: f.storageKey(input) }));
  ok(f.transition('submit', author));
  const admit = values => f.callInternal('siacEvidenceAdmit_', author, values);
  assert.deepEqual(ok(admit(input)), { retry: true });
  fails(admit({ ...input, title: 'Distinto' }), 'CONFLICT');
  fails(prepare(input, { ...manifest, sha256: 'b'.repeat(64) }), 'CONFLICT');
  assert.equal(ok(prepare(input, manifest)).committed, true);
});

test('resultado mínimo de operación propia distingue append antes/después sin restituir permisos', () => {
  for (const persisted of [false, true]) {
    const f = fixture();
    ok(f.activate());
    ok(f.assign('a', [author]));
    const payload = { ...f.command(), title: 'Anexo privado', sectionIds: ['a'] };
    const verified = { sha256: 'a'.repeat(64), byteLength: 15, mimeType: 'application/pdf' };
    const { intent } = ok(f.callInternal('siacEvidencePrepare_', author, payload, verified));
    const original = f.context.transaction;
    f.context.transaction = work => original((events, append) => work(events, event => {
      if (persisted) append(event);
      throw new Error('Se perdió la respuesta de append');
    }));
    fails(f.callInternal('siacEvidenceCommit_', author, intent, { ...verified, storageId: f.storageKey(payload) }), 'INTERNAL');
    f.context.transaction = original;
    ok(f.assign('a', [other]));
    fails(f.callInternal('siacEvidenceAdmit_', author, payload), 'NOT_FOUND');
    const status = (email, reportId = payload.reportId, operationId = payload.operationId) =>
      f.callInternal('siacEvidenceOperationStatus_', email, { reportId, operationId });
    const missing = status(author, 'informe-desconocido');
    fails(missing, 'NOT_FOUND');
    assert.deepEqual(status(other), missing);
    assert.deepEqual(status(author, payload.reportId, f.op()), missing);
    if (persisted) assert.deepEqual(ok(status(author)), { committed: true });
    else assert.deepEqual(status(author), missing);
    fails(f.call('evidenceOperationStatus', { reportId: f.reportId, operationId: payload.operationId }, author), 'INVALID_ACTION');
  }
});

test('replay legado replica rol de coordinación del RPC y falla cerrado ante sustitución de actor', () => {
  const f = fixture();
  f.context.programSeed = [{ id: 'semilla', name: 'Programa adicional' }];
  ok(f.call('syncPrograms', {}));
  ok(f.call('assignSection', { reportId: f.reportId, sectionId: 'a', assignee: author,
    dueDate: '2028-02-29', revision: 0 }));
  assert.equal(ok(f.call('getReport', { reportId: f.reportId }, author)).sections[0].dueDate, '2028-02-29');
  for (const action of ['createProgram', 'createReport', 'syncPrograms', 'assignSection']) {
    const row = f.events.find(event => event.action === action);
    const actor = row.actor;
    row.actor = { email: author, role: 'contributor' };
    fails(f.call('list', {}), 'INTERNAL');
    row.actor = actor;
  }
  assert.equal(ok(f.call('list', {})).programs.length, 2);
});

test('replay legado preserva fechas y contenido válidos pero rechaza fechas imposibles y texto fuera de límite', () => {
  const f = fixture();
  const section = { reportId: f.reportId, sectionId: 'a' };
  ok(f.call('assignSection', { ...section, assignee: author, dueDate: '2028-02-29', revision: 0 }));
  ok(f.call('saveContent', { ...section, content: 'x'.repeat(6000), revision: 1 }, author));
  const read = () => f.call('getReport', { reportId: f.reportId }, author);
  assert.equal(ok(read()).sections[0].content.length, 6000);
  const assignment = f.events.at(-2).data;
  const content = f.events.at(-1).data;
  assignment.dueDate = '2027-02-29';
  fails(read(), 'INTERNAL');
  assignment.dueDate = '2028-02-29';
  const original = content.content;
  for (const unacceptable of ['x'.repeat(6001), 'texto\u0000oculto']) {
    content.content = unacceptable;
    fails(read(), 'INTERNAL');
  }
  content.content = original;
  assert.equal(ok(read()).sections[0].dueDate, '2028-02-29');
});

test('las observaciones históricas exigen una sección común entre el envío y el ámbito actual', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const { editionId } = ok(f.transition('submit', author));
  ok(f.transition('return', reviewer, 'Comentario reservado de la primera edición'));
  const read = (email, allowed) => {
    const view = f.get(email);
    const decision = view.editions.find(edition => edition.editionId === editionId).decisions[0];
    const changes = view.history.filter(item => item.editionId === editionId && item.transition === 'return');
    assert.equal(changes.length, 1);
    for (const entry of [decision, changes[0]]) {
      if (allowed) assert.match(entry.observation, /Comentario reservado/);
      else assert.equal(Object.hasOwn(entry, 'observation'), false);
      assert.equal(Object.hasOwn(entry, 'sectionIds'), false);
    }
  };
  read(author, true);
  ok(f.assign('a', [other]));
  ok(f.assign('b', [author]));
  read(author, false); // Conserva acceso al informe, pero no a la sección histórica.
  read(other, false); // Acceso actual por A no otorga acceso retroactivo al comentario.
  read(reviewer, true);
  read(coordinator, true);
  ok(f.assign('a', [author, other]));
  read(author, true);
  read(other, false);
});

test('los metadatos opcionales son verificables y buscables solo en versiones visibles', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.assign('b', [other]));
  const minimal = { ...f.command(), title: 'Anexo', url: 'https://example.test/no-indexar', sectionIds: ['a'] };
  const metadata = { code: ' EV-001 ', description: 'Justificación del soporte', responsible: author,
    date: '2026-10-01', origin: 'Repositorio sintético', validUntil: '2026-12-01' };
  for (const invalid of [
    { ...metadata, responsible: 'ausente@example.test' },
    { ...metadata, date: '2026-02-30' },
    { ...metadata, validUntil: '2026-09-30' },
    { ...metadata, author: reviewer },
    { ...metadata, state: 'approved' }
  ]) fails(f.call('evidenceLink', { ...minimal, metadata: invalid }, author), 'INVALID_INPUT');
  const first = ok(f.call('evidenceLink', { ...minimal, metadata }, author));
  const list = (email, query) => ok(f.call('evidenceList', { reportId: f.reportId, query }, email)).items;
  const normalized = { ...metadata, code: 'EV-001' };
  for (const query of ['ev-001', 'soporte', author, 'sintético', '2026-12-01']) {
    const version = list(author, query)[0].versions[0];
    assert.deepEqual(version.metadata, normalized);
    assert.equal(version.author, author);
    assert.equal(version.state, 'current');
    assert.deepEqual(list(other, query), []);
  }
  assert.deepEqual(list(author, 'no-indexar'), []);
  const second = ok(f.call('evidenceLink', { ...minimal, ...f.command(), evidenceId: first.evidenceId }, author));
  const history = list(author, 'Anexo')[0].versions;
  assert.equal(history[0].versionId, second.versionId);
  assert.equal(history[0].metadata, undefined);
  assert.equal(history[1].state, 'historical');
  assert.equal(history[1].versionId, first.versionId);
});

test('carga privada conserva metadatos normales y los incluye en la comparación del reintento', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const payload = { ...f.command(), title: 'Anexo', sectionIds: ['a'], metadata: { code: 'A-01' } };
  const verified = { sha256: 'a'.repeat(64), byteLength: 20, mimeType: 'application/pdf' };
  const { intent } = ok(f.callInternal('siacEvidencePrepare_', author, payload, verified));
  const storageId = f.storageKey(payload);
  ok(f.callInternal('siacEvidenceCommit_', author, intent, { ...verified, storageId }));
  fails(f.callInternal('siacEvidenceAdmit_', author, { ...payload, metadata: { code: 'A-02' } }), 'CONFLICT');
  const list = ok(f.call('evidenceList', { reportId: f.reportId, query: 'a-01' }, reviewer));
  assert.equal(list.items[0].versions[0].metadata.code, 'A-01');
  assert.doesNotMatch(JSON.stringify(list), new RegExp(`${storageId}|storageId|sha256`));
});

test('requisitos opcionales de tablas y soportes bloquean aprobar una versión incompleta', () => {
  const f = fixture({ ...policy, requiredTableSectionIds: ['a'], requiredEvidenceSectionIds: ['b'] });
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.assign('b', [author]));
  const table = values => f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision: values.rev,
    tables: [{ templateId: 't1', rows: [[values.cell]] }], references: [] }, author);
  ok(table({ rev: 1, cell: '' }));
  fails(f.transition('submit', author), 'INVALID_STATE');
  ok(table({ rev: 2, cell: 'Fila completa' }));
  fails(f.transition('submit', author), 'INVALID_STATE');
  const link = { ...f.command(), title: 'Soporte', url: 'https://example.test/anexo', sectionIds: ['b'] };
  ok(f.call('evidenceLink', link, author));
  const { editionId } = ok(f.transition('submit', author));
  ok(f.transition('validate', reviewer));
  const approval = { ...f.command(), transition: 'approve' };
  const write = f.events.findLast(row => row.action === 'saveMaterials');
  write.data.command.input.tables[0].rows[0][0] = '';
  fails(f.call('workflowTransition', approval), 'INTERNAL');
  write.data.command.input.tables[0].rows[0][0] = 'Fila completa';
  assert.equal(ok(f.call('workflowTransition', approval)).state, 'Aprobado');
  assert.match(ok(f.call('workflowDocumentModel', { reportId: f.reportId, editionId })).status, /NO INSTITUCIONAL/);
});

test('un texto editado conserva autores anteriores hasta que se vacía de forma explícita', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [reviewer]));
  const save = (revision, content, email) =>
    f.call('saveContent', { ...f.command(), sectionId: 'a', revision, content }, email);
  ok(save(1, 'Aporte y datos originales', reviewer));
  ok(f.assign('a', [author]));
  ok(save(3, 'Aporte y datos corregidos', author));
  fails(f.transition('submit', author), 'INVALID_STATE');
  ok(save(4, '   ', author));
  ok(save(5, 'Redacción independiente', author));
  assert.equal(ok(f.transition('submit', author)).state, 'Enviado');
});

test('una fila editada conserva la autoría de cada celda no vaciada', () => {
  const f = fixture(policy, false);
  f.context.documentLayouts = {
    example: { a: { tables: [{ id: 't1', title: 'Tabla', headers: ['A', 'B'] }] } }
  };
  ok(f.activate());
  ok(f.assign('a', [reviewer]));
  const save = (revision, row, email) => f.call('saveMaterials', { ...f.command(), sectionId: 'a', revision,
    tables: [{ templateId: 't1', rows: [row] }], references: [] }, email);
  ok(save(1, ['Valor inicial', 'Dato arrastrado'], reviewer));
  ok(f.assign('a', [author]));
  ok(save(3, ['Valor corregido', 'Dato arrastrado'], author));
  fails(f.transition('submit', author), 'INVALID_STATE');
  ok(save(4, ['', 'Dato arrastrado'], author));
  fails(f.transition('submit', author), 'INVALID_STATE');
  ok(save(5, ['Nuevo aporte', ''], author));
  assert.equal(ok(f.transition('submit', author)).state, 'Enviado');
});

test('sin segregación se exige un revisor habilitado, pero el mismo autor puede decidir', () => {
  const f = fixture({ ...policy, separateDuties: false });
  ok(f.activate(coordinator));
  const count = f.events.length;
  const rescuer = 'rescue@example.test';
  const submit = { ...f.command(), transition: 'submit' };
  f.context.actors = { [rescuer]: 'coordinator' };
  fails(f.call('workflowTransition', submit, rescuer), 'INVALID_STATE');
  assert.equal(f.events.length, count);
  f.context.actors = { [coordinator]: 'coordinator' };
  ok(f.transition('submit', coordinator));
  ok(f.transition('validate', coordinator));
  ok(f.transition('approve', coordinator));
  assert.equal(ok(f.transition('consolidate', coordinator)).state, 'Consolidado');
});

test('con segregación una coordinación autora no consolida, pero el aprobador no autor sí', () => {
  const f = fixture();
  const approver = 'approval@example.test';
  f.context.actors = { ...roles, [approver]: 'coordinator' };
  ok(f.activate());
  ok(f.transition('submit', coordinator));
  ok(f.transition('validate', reviewer));
  ok(f.transition('approve', approver));
  fails(f.transition('consolidate', coordinator), 'FORBIDDEN');
  assert.ok(!f.get().transitions.includes('consolidate'));
  assert.equal(ok(f.transition('consolidate', approver)).state, 'Consolidado');
});

test('el motivo de corrección conserva el alcance del envío anterior y no del nuevo', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.transition('submit', author));
  ok(f.transition('validate', reviewer));
  ok(f.transition('approve'));
  const correction = ok(f.transition('correct', coordinator, 'Motivo reservado del envío anterior.'));
  const historyItem = email => f.get(email).history.find(item =>
    item.transition === 'correct' && item.editionId === correction.editionId);
  assert.equal(historyItem(author).observation, 'Motivo reservado del envío anterior.');
  assert.equal(historyItem(reviewer).observation, 'Motivo reservado del envío anterior.');
  ok(f.assign('b', [other]));
  assert.equal(Object.hasOwn(historyItem(other), 'observation'), false);
  ok(f.transition('submit', other));
  assert.equal(Object.hasOwn(historyItem(other), 'observation'), false);
  assert.equal(historyItem(author).observation, 'Motivo reservado del envío anterior.');
});

test('la primera confirmación solo acepta la clave estable derivada en servidor para esa operación', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  const payload = { ...f.command(), title: 'Anexo', sectionIds: ['a'] };
  const manifest = { sha256: 'c'.repeat(64), byteLength: 12, mimeType: 'application/pdf' };
  const prepare = () => f.callInternal('siacEvidencePrepare_', author.toUpperCase(), payload, manifest);
  const commit = (intent, storageId) =>
    f.callInternal('siacEvidenceCommit_', author, intent, { ...manifest, storageId });
  const derive = f.context.deriveEvidenceStorageId;
  delete f.context.deriveEvidenceStorageId;
  fails(prepare(), 'INTERNAL');
  fails(f.callInternal('siacEvidenceAdmit_', author, payload), 'INTERNAL');
  const inputs = [];
  f.context.deriveEvidenceStorageId = values => {
    inputs.push(plain(values));
    return derive(values);
  };
  const count = f.events.length;
  const { intent } = ok(prepare());
  const expected = derive({ actorEmail: author, reportId: f.reportId, operationId: payload.operationId });
  assert.equal(intent.storageId, expected);
  assert.deepEqual(ok(prepare()).intent, intent);
  fails(commit(intent, uuid(860)), 'CONFLICT');
  fails(commit({ ...intent, storageId: uuid(860) }, uuid(860)), 'CONFLICT');
  f.context.deriveEvidenceStorageId = () => uuid(861);
  fails(commit(intent, expected), 'CONFLICT');
  assert.equal(f.events.length, count);
  f.context.deriveEvidenceStorageId = derive;
  ok(commit(intent, expected));
  assert.deepEqual(inputs, Array.from({ length: inputs.length }, () => ({
    actorEmail: author, reportId: f.reportId, operationId: payload.operationId
  })));
  assert.equal(f.events.at(-1).data.storageId, expected);
  assert.equal(ok(prepare()).committed, true);
});

test('evidenceAttach amplía un blob existente sin recarga, con lectura de origen y escritura del destino', () => {
  const f = fixture({ ...policy, separateDuties: false });
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.assign('b', [other, reviewer]));
  const upload = { ...f.command(), title: 'Anexo fijado', sectionIds: ['a'] };
  const verified = { sha256: 'a'.repeat(64), byteLength: 15, mimeType: 'application/pdf' };
  const { intent } = ok(f.callInternal('siacEvidencePrepare_', author, upload, verified));
  const receipt = ok(f.callInternal('siacEvidenceCommit_', author, intent, { ...verified, storageId: intent.storageId }));
  const ids = { reportId: f.reportId, evidenceId: receipt.evidenceId, versionId: receipt.versionId };
  const fixed = ok(f.transition('submit', author));
  ok(f.transition('return', reviewer, 'Ampliar el vínculo a B'));
  const attach = { ...f.command(), ...ids, sectionIds: ['b'] };
  fails(f.call('evidenceAttach', attach, other), 'NOT_FOUND'); // Puede escribir B, pero no leer la versión en A.
  fails(f.call('evidenceAttach', { ...attach, sectionIds: ['a'] }, reviewer), 'NOT_FOUND');
  const attached = ok(f.call('evidenceAttach', attach, reviewer));
  assert.equal(attached.versionId, receipt.versionId);
  const last = f.events.at(-1);
  assert.doesNotMatch(JSON.stringify(last), /storageId|sha256|Anexo fijado/);
  assert.deepEqual(ok(f.call('evidenceAttach', attach, reviewer)), attached);
  assert.equal(f.events.at(-1), last);
  const list = more => ok(f.call('evidenceList', { reportId: f.reportId, ...more }, other)).items;
  assert.deepEqual(list({ editionId: fixed.editionId }), []);
  assert.deepEqual(list()[0].versions[0].currentSectionIds, ['b']);
  const resolve = more => f.callInternal('siacEvidenceResolve_', other, { ...ids, ...more });
  fails(resolve({ editionId: fixed.editionId }), 'NOT_FOUND');
  assert.equal(ok(resolve()).storageId, intent.storageId);
  assert.equal(ok(f.callInternal('siacEvidenceInventory_', coordinator)).items.length, 1);
  const sent = ok(f.transition('submit', author));
  assert.equal(ok(resolve({ editionId: sent.editionId })).storageId, intent.storageId);
  const model = ok(f.call('workflowReadEdition', { reportId: f.reportId, editionId: sent.editionId }, reviewer));
  assert.deepEqual(model.evidenceIndex.map(item => [item.versionId, item.sectionIds]), [[receipt.versionId, ['a', 'b']]]);
  assert.deepEqual(f.get(other).history.filter(item => item.evidenceId).map(item => [item.action, item.sectionIds]),
    [['evidenceAttach', ['b']]]);
});

test('evidenceAttach no reemplaza destinos existentes y no recupera versiones sin vínculo vigente', () => {
  const f = fixture();
  ok(f.activate());
  ok(f.assign('a', [author]));
  ok(f.assign('b', [author]));
  const create = (sectionIds, evidenceId) => f.call('evidenceLink', { ...f.command(), sectionIds, title: 'Enlace',
    url: 'https://example.test/anexo', ...(evidenceId ? { evidenceId } : {}) }, author);
  const first = ok(create(['a']));
  const ids = { evidenceId: first.evidenceId, versionId: first.versionId, sectionIds: ['b'] };
  ok(f.call('evidenceAttach', { ...f.command(), ...ids }, author));
  const second = ok(create(['b'], first.evidenceId));
  const occupied = { ...f.command(), ...ids };
  const count = f.events.length;
  fails(f.call('evidenceAttach', occupied, author), 'CONFLICT');
  assert.equal(f.events.length, count);
  const visible = ok(f.call('evidenceList', { reportId: f.reportId, sectionId: 'b' }, author)).items;
  assert.equal(visible[0].versions.find(item => item.state === 'current').versionId, second.versionId);
  ok(create(['a'], first.evidenceId));
  const stale = { ...f.command(), ...ids };
  const missing = f.call('evidenceAttach', { ...stale, versionId: uuid(100) }, author);
  fails(missing, 'NOT_FOUND');
  assert.deepEqual(f.call('evidenceAttach', stale, author), missing);
});
