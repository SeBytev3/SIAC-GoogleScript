const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { packageFiles } = require('../scripts/stage-siac41-gmail.cjs');
const { transform } = require('../profiles/gmail42/integration/staging.cjs');

const root = path.join(__dirname, '..');
const stageFile = path.join(root, 'scripts/stage-siac42-gmail.cjs');
const baseline = () => packageFiles().map(({ name, source }) => ({ name, bytes: readFileSync(source) }));
const staged = () => existsSync(stageFile) ? require(stageFile).buildPackage() : baseline();
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const token = n => Buffer.alloc(32, n).toString('base64url');
const plain = value => JSON.parse(JSON.stringify(value));

function fixture(files = staged()) {
  const gas = vm.createContext({});
  for (const { name, bytes } of files) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  let next = 1, held = false, failCommit = false;
  const events = [], people = new Map(), store = {};
  gas.Utilities = { getUuid: () => uuid(next++) };
  const runtime = {
    config: { eventCapacity: 3000, workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: ['s2'] } },
    requireConfig() {},
    auth: { session(id, scope) { assert.equal(scope, store); assert.equal(held, true); return people.get(id); } },
    registry: { state(scope) { assert.equal(scope, store); assert.equal(held, true); return { principals: people, receipts: new Map() }; } },
    journalTransaction(work) {
      assert.equal(held, false);
      held = true;
      let pending;
      try {
        const data = work(plain(events), event => {
          assert.equal(pending, undefined);
          pending = gas.siacEventFromRow_(gas.siacEventToRow_(event));
          gas.siacReplay_([...plain(events), pending]);
        }, store);
        if (pending && failCommit) throw new Error('Fallo sintético del diario');
        if (pending) events.push(plain(pending));
        return data;
      } finally { held = false; }
    },
  };
  runtime.transaction = work => runtime.journalTransaction(() => work(store));
  runtime.planningJournal = scope => {
    assert.equal(scope, store);
    assert.equal(held, true);
    return gas.siacReplay_(plain(events));
  };
  const add = (n, grants) => {
    const id = token(n);
    const person = { id, email: `member${n}@gmail.com`, journalActorKey: `actor${n}@siac.invalid`, grants, active: true, epoch: 1 };
    people.set(id, person);
    return person;
  };
  const admin = add(1, [{ role: 'admin' }]), coord = add(2, []);
  const rpc = (person, action, payload = {}) => plain(gas.siacEnvelope_(
    () => gas.siacGmailRpc_(runtime, action, payload, person?.id)));
  const run = (person, action, payload) => {
    const result = rpc(person, action, payload);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const programId = run(admin, 'createProgram', { name: 'Programa sintético' }).id;
  coord.grants.push({ role: 'coordination', programId });
  const reportId = run(coord, 'createReport', { programId, macrostructureId: 'piloto-situacional-v1',
    title: 'Informe de integración', period: '2026-2', reportYear: 2026 }).id;
  const grant = (role, sectionId) => ({ programId, reportId, role, ...(sectionId ? { sectionId } : {}) });
  const reviewer = add(3, [grant('reviewer')]), approver = add(4, [grant('approver')]);
  const author = add(5, [grant('author', 's1')]), stranger = add(6, [grant('author', 's1')]);
  function current() { return gas.siacReplay_(plain(events)).reports.get(reportId).workflow; }
  const activation = run(coord, 'workflowActivate', { reportId, reviewerId: reviewer.id, operationId: uuid(next++) });
  const make = (more = {}) => ({ reportId, editionId: current().editionId, expectedRevision: current().revision,
    operationId: uuid(next++), ...more });
  const assignment = (more = {}) => make({ sectionId: 's1', assignees: [author.id], dueDate: '2028-02-29', ...more });
  const assign = more => run(coord, 'workflowAssign', assignment(more));
  return { rpc, run, events, gas, programId, reportId, admin, coord, author, stranger, reviewer, approver,
    current, make, assignment, assign, activation, grant, failNextCommit: () => { failCommit = true; } };
}

test('staging retiene manifest/auth 4.1 byte por byte y no incluye fuentes Node', () => {
  const before = new Map(baseline().map(({ name, bytes }) => [name, bytes]));
  const after = new Map(staged().map(({ name, bytes }) => [name, bytes]));
  for (const name of before.keys()) assert.ok(after.has(name), name);
  for (const name of ['appsscript.json', 'GmailAuth.gs', 'GmailOidc.gs', 'GmailRuntime.gs']) {
    assert.deepEqual(after.get(name), before.get(name), name);
  }
  const beforeCode = before.get('GmailCode.gs').toString('utf8').replace(/\r\n/g, '\n');
  const afterCode = after.get('GmailCode.gs').toString('utf8').replace(/\r\n/g, '\n');
  const stripCallbackInput = source => source.replace(
    /\nfunction siacGmailCallbackInput_\(e\) \{[\s\S]*?\n\}\n(?=\nfunction rpc\()/,
    '\n/* siacGmailCallbackInput_ */\n'
  );
  assert.notEqual(afterCode, beforeCode);
  assert.equal(stripCallbackInput(afterCode), stripCallbackInput(beforeCode));
  const codeCtx = vm.createContext({});
  vm.runInContext(afterCode, codeCtx, { filename: 'GmailCode.gs' });
  assert.deepEqual(
    Object.keys(codeCtx).filter(key => typeof codeCtx[key] === 'function' && !key.endsWith('_')).sort(),
    ['authBegin', 'authLogout', 'authRedeem', 'doGet', 'rpc']
  );
  assert.ok(after.has('Siac42Bridge.gs'));
  assert.ok(after.has('Siac42Deadlines.gs'));
  assert.ok(after.has('Siac42Planning.gs'));
  assert.ok([...after.keys()].every(name => /\.(?:gs|html)$/.test(name) || name === 'appsscript.json'));
  assert.match(after.get('GmailClient.html').toString(), /maxLength: 60000/);
  assert.match(after.get('GmailClient.html').toString(), /function siac42DeadlinePanel\(/);
  assert.match(after.get('GmailClient.html').toString(), /person\.canBind/);
  assert.doesNotMatch(after.get('GmailClient.html').toString(), /pendingSub|values\.sub/);
});

test('el alias predeterminado de Factor 9 solo afecta nuevos informes con un nodo legítimo', () => {
  const baseCatalog = baseline().find(file => file.name === 'Catalog.gs');
  const loadCatalog = (file, gas = vm.createContext({})) => {
    vm.runInContext(file.bytes.toString(), gas);
    return plain(gas.siacCatalog_());
  };
  const stagedCatalog = staged().find(file => file.name === 'Catalog.gs');
  const scopedVm = vm.createContext({});
  vm.runInContext(staged().find(file => file.name === 'Siac42Hierarchy.gs').bytes.toString(), scopedVm);
  assert.deepEqual(loadCatalog(stagedCatalog, scopedVm), loadCatalog(baseCatalog));
  const title = 'Factor 9. Título histórico de fixture';
  const withFactor = { ...baseCatalog, bytes: Buffer.from(baseCatalog.bytes.toString()
    .replace("'Contexto de prueba'", JSON.stringify(title))
    .replace("kind: 'sección',", `kind: section === ${JSON.stringify(title)} ? 'factor' : 'sección',`)) };
  const patched = transform(baseline().map(file => file.name === 'Catalog.gs' ? withFactor : file))
    .find(file => file.name === 'Catalog.gs');
  const bundle = catalog => staged().map(file => file.name === 'Catalog.gs' ? catalog : file);
  const historic = fixture(bundle(withFactor)), fresh = fixture(bundle(patched));
  const section = (f, events) => f.gas.siacReplay_(plain(events)).reports.get(f.reportId).sections.get('s1');
  assert.equal(section(fresh, fresh.events).title, 'Factor 9 — Bienestar Institucional');
  assert.equal(section(fresh, fresh.events).id, 's1');
  assert.equal(section(historic, historic.events).title, title);
  assert.equal(section(fresh, historic.events).title, title);
});

test('las asignaciones nuevas con personas exigen fecha calendario ISO; retirar a todos no la exige', () => {
  const f = fixture();
  for (const date of [undefined, null, '', '2026-02-29', '2026-1-01', '0000-01-01', '2026-11-30\n']) {
    const cmd = f.assignment({ dueDate: date });
    if (date === undefined) delete cmd.dueDate;
    assert.equal(f.rpc(f.coord, 'workflowAssign', cmd).error?.code, 'INVALID_INPUT', String(JSON.stringify(date)));
  }
  assert.equal(f.current().revision, f.activation.revision);
  const cmd = f.assignment();
  const receipt = f.run(f.coord, 'workflowAssign', cmd);
  assert.deepEqual(f.run(f.coord, 'workflowAssign', cmd), receipt);
  assert.equal(f.events.at(-1).v, 3);
  assert.equal(f.current().notifications.at(-1).simulated, true);
  const cleared = f.assignment({ assignees: [] });
  delete cleared.dueDate;
  f.run(f.coord, 'workflowAssign', cleared);
  assert.equal(f.events.at(-1).data.command.input.dueDate, null);
});

test('el límite de 60.000 unidades UTF-16 cabe incluso escapado y rechaza el excedente', () => {
  const f = fixture();
  f.assign();
  const content = '\\'.repeat(59998) + '😀';
  assert.equal(content.length, 60000);
  const command = f.make({ sectionId: 's1', revision: 1, content });
  const saved = f.run(f.author, 'saveContent', command);
  assert.deepEqual(f.run(f.author, 'saveContent', command), saved);
  const row = f.gas.siacEventToRow_(f.events.at(-1));
  assert.ok(row.length <= 8);
  assert.ok(row.every(cell => cell.length <= 45000));
  assert.equal(f.gas.siacEventFromRow_(row).data.command.input.content, content);
  for (const invalid of ['\\'.repeat(60001), '\ud800']) {
    const result = f.rpc(f.author, 'saveContent', f.make({ sectionId: 's1', revision: 2, content: invalid }));
    assert.equal(result.error?.code, 'INVALID_INPUT');
  }
});

test('el autor activo asignado al padre escribe el hijo real y lee su corte congelado mientras conserve acceso', () => {
  const f = fixture();
  f.assign();
  const live = f.run(f.author, 'getReport', { reportId: f.reportId });
  assert.deepEqual(live.sectionIds, ['s1', 's2']);
  assert.deepEqual(live.capabilities.writableSectionIds, ['s1', 's2']);
  assert.equal(live.sections.find(s => s.id === 's1').canDirectEdit, true);
  assert.equal(live.sections.find(s => s.id === 's2').canEdit, true);
  assert.equal(live.sections.find(s => s.id === 's2').canDirectEdit, false);
  assert.equal(f.rpc(f.stranger, 'saveContent', f.make({ sectionId: 's2', revision: 0, content: 'No' })).error?.code, 'NOT_FOUND');
  assert.equal(f.rpc(f.author, 'saveContent', f.make({ sectionId: 's3', revision: 0, content: 'No' })).error?.code, 'NOT_FOUND');
  f.run(f.author, 'saveContent', f.make({ sectionId: 's2', revision: 0, content: 'Texto heredado' }));
  f.run(f.author, 'evidenceLink', f.make({ sectionIds: ['s2'], title: 'Anexo sintético', url: 'https://example.test/evidence' }));
  const submitted = f.run(f.coord, 'workflowTransition', f.make({ transition: 'submit' }));
  const read = { reportId: f.reportId, editionId: submitted.editionId, sectionId: 's2' };
  const frozen = f.run(f.author, 'workflowReadEdition', read);
  assert.equal(frozen.sections[0].content, 'Texto heredado');
  assert.equal(frozen.sections[0].annexes.length, 1);
  assert.equal(frozen.capabilities.canExport, false);
  assert.equal(f.run(f.reviewer, 'workflowGet', { reportId: f.reportId }).transitions.includes('validate'), true);
  f.author.grants = [];
  assert.equal(f.rpc(f.author, 'workflowReadEdition', read).error?.code, 'NOT_FOUND');
});

test('replay v3 no acepta acción desconocida ni cambia el contrato de asignación legado', () => {
  const f = fixture();
  const receipt = f.assign();
  const old = plain(f.events);
  old.at(-1).v = 2;
  old.at(-1).data.command.input.dueDate = null;
  assert.equal(f.gas.siacReplay_(old).reports.get(f.reportId).workflow.revision, receipt.revision);
  old.at(-1).v = 3;
  assert.throws(() => f.gas.siacReplay_(old), /Evento inválido/);
  const unknown = plain(f.events);
  unknown.at(-1).action = 'siac42Inventada';
  assert.throws(() => f.gas.siacReplay_(unknown), /Evento inválido/);
  assert.equal(f.rpc(f.coord, 'siac42Inventada').error?.code, 'INVALID_ACTION');
});

test('la ampliación autorizada persiste una solicitud y una decisión, idempotentes y reproducibles', () => {
  const f = fixture();
  f.assign();
  const scope = { programId: f.programId, reportId: f.reportId, editionId: f.current().editionId, sectionId: 's1' };
  const get = person => f.run(person, 'siac42DeadlineGet', scope);
  const section = get(f.author);
  const make = more => f.make({ ...scope, expectedAssignmentId: section.assignmentId,
    expectedDueDate: section.dueDate, ...more });
  const request = make({ newDueDate: '2028-03-10', justification: 'Pendiente de un insumo' });
  assert.equal(f.rpc(f.stranger, 'siac42DeadlineRequest', request).error?.code, 'NOT_FOUND');
  const before = f.events.length;
  const opened = f.run(f.author, 'siac42DeadlineRequest', request);
  assert.equal(opened.eventId, f.events.at(-1).id);
  assert.equal(opened.replayed, false);
  assert.deepEqual(f.run(f.author, 'siac42DeadlineRequest', request), { ...opened, replayed: true });
  assert.equal(f.events.length, before + 1);
  const decision = make({ requestId: opened.requestId, decision: 'approve' });
  assert.equal(f.rpc(f.approver, 'siac42DeadlineDecide', decision).error?.code, 'NOT_FOUND');
  assert.equal(f.rpc(f.coord, 'siac42DeadlineDecide', decision).error?.code, 'NOT_FOUND');
  assert.equal(get(f.admin).requests[0].status, 'pending');
  const decided = f.run(f.admin, 'siac42DeadlineDecide', decision);
  assert.equal(decided.eventId, f.events.at(-1).id);
  assert.deepEqual(f.run(f.admin, 'siac42DeadlineDecide', decision), { ...decided, replayed: true });
  assert.equal(f.events.length, before + 2);
  assert.equal(get(f.author).dueDate, '2028-03-10');
  assert.equal(get(f.author).requests[0].status, 'approved');
  assert.equal(f.run(f.coord, 'getReport', { reportId: f.reportId }).sections[0].dueDate, '2028-03-10');

  const tampered = plain(f.events);
  tampered.at(-1).data.command.expectedAssignmentId = uuid(999);
  assert.throws(() => f.gas.siacReplay_(tampered), /Evento inválido/);
  f.author.grants = [];
  assert.equal(f.rpc(f.author, 'siac42DeadlineRequest', request).error?.code, 'NOT_FOUND');
});

test('una solicitud pendiente no se puede decidir después de reasignar la sección', () => {
  const f = fixture();
  f.assign();
  const scope = { programId: f.programId, reportId: f.reportId, editionId: f.current().editionId, sectionId: 's1' };
  const first = f.run(f.author, 'siac42DeadlineGet', scope);
  const opened = f.run(f.author, 'siac42DeadlineRequest', f.make({ ...scope, expectedAssignmentId: first.assignmentId,
    expectedDueDate: first.dueDate, newDueDate: '2028-03-10', justification: 'Insumo pendiente' }));
  f.assign({ assignees: [f.stranger.id] });
  const fresh = f.run(f.admin, 'siac42DeadlineGet', scope);
  assert.notEqual(fresh.assignmentId, first.assignmentId);
  assert.equal(fresh.requests[0].actionable, false);
  assert.deepEqual(f.run(f.stranger, 'siac42DeadlineGet', scope).requests, []);
  assert.equal(f.rpc(f.admin, 'siac42DeadlineDecide', f.make({ ...scope, expectedAssignmentId: fresh.assignmentId,
    expectedDueDate: fresh.dueDate, requestId: opened.requestId, decision: 'approve' })).error?.code, 'CONFLICT');
});

test('no revela la editabilidad de una edición sin autorización de plazos', () => {
  const f = fixture();
  f.assign();
  f.run(f.author, 'saveContent', f.make({ sectionId: 's2', revision: 0, content: 'Texto heredado' }));
  const submitted = f.run(f.coord, 'workflowTransition', f.make({ transition: 'submit' }));
  const scope = { programId: f.programId, reportId: f.reportId, editionId: submitted.editionId, sectionId: 's1' };
  assert.equal(f.rpc(f.stranger, 'siac42DeadlineGet', scope).error?.code, 'NOT_FOUND');
});

test('el journal no confirma la ampliación cuando falla el commit', () => {
  const f = fixture();
  f.assign();
  const scope = { programId: f.programId, reportId: f.reportId, editionId: f.current().editionId, sectionId: 's1' };
  const section = f.run(f.author, 'siac42DeadlineGet', scope);
  const request = f.make({ ...scope, expectedAssignmentId: section.assignmentId,
    expectedDueDate: section.dueDate, newDueDate: '2028-03-10', justification: 'Insumo pendiente' });
  const count = f.events.length;
  f.failNextCommit();
  const result = f.rpc(f.author, 'siac42DeadlineRequest', request);
  assert.equal(result.ok, false);
  assert.equal(result.data, undefined);
  assert.equal(f.events.length, count);
  assert.deepEqual(f.run(f.author, 'siac42DeadlineGet', scope), section);
});

test('Planeación regulariza una asignación legada sin cambiar su generación', () => {
  const f = fixture();
  f.assign();
  Object.assign(f.events.at(-1), { v: 2 });
  f.events.at(-1).data.command.input.dueDate = null;
  const scope = { programId: f.programId, reportId: f.reportId, editionId: f.current().editionId, sectionId: 's1' };
  const get = () => f.run(f.admin, 'siac42DeadlineGet', scope);
  const initial = get();
  assert.equal(initial.needsRegularization, true);
  assert.equal(initial.dueDate, null);
  const command = f.make({ ...scope, expectedAssignmentId: initial.assignmentId, expectedDueDate: null, dueDate: '2028-03-01' });
  assert.equal(f.rpc(f.author, 'siac42DeadlineRegularize', command).error?.code, 'NOT_FOUND');
  const receipt = f.run(f.admin, 'siac42DeadlineRegularize', command);
  assert.equal(receipt.eventId, f.events.at(-1).id);
  assert.deepEqual(f.run(f.admin, 'siac42DeadlineRegularize', command), { ...receipt, replayed: true });
  const current = get();
  assert.equal(current.assignmentId, initial.assignmentId);
  assert.equal(current.needsRegularization, false);
  assert.equal(current.dueDate, '2028-03-01');
  const count = f.events.length;
  assert.equal(f.rpc(f.coord, 'siac42DeadlineRegularize', f.make({ ...scope, expectedAssignmentId: current.assignmentId,
    expectedDueDate: current.dueDate, dueDate: '2028-03-02' })).error?.code, 'CONFLICT');
  assert.equal(f.events.length, count);
});

test('la bandeja de Planeación deriva un solo aviso saneado por solicitud accionable', () => {
  const f = fixture();
  f.assign();
  const scope = { programId: f.programId, reportId: f.reportId, editionId: f.current().editionId, sectionId: 's1' };
  const inbox = () => f.run(f.admin, 'siac42DeadlineInbox');
  for (const nonAdmin of [f.coord, f.author, f.approver]) {
    assert.equal(f.rpc(nonAdmin, 'siac42DeadlineInbox').error?.code, 'NOT_FOUND');
  }
  assert.deepEqual(inbox(), { items: [] });
  assert.equal(f.rpc(f.admin, 'siac42DeadlineInbox', scope).error?.code, 'INVALID_INPUT');
  const initial = f.run(f.author, 'siac42DeadlineGet', scope);
  const request = f.make({ ...scope, expectedAssignmentId: initial.assignmentId,
    expectedDueDate: initial.dueDate, newDueDate: '2028-03-10', justification: 'No divulgar en bandeja' });
  const { requestId } = f.run(f.author, 'siac42DeadlineRequest', request);
  f.run(f.author, 'siac42DeadlineRequest', request);
  const { items } = inbox();
  assert.equal(items.length, 1);
  const { programLabel, reportLabel, sectionLabel, ...ref } = items[0];
  assert.deepEqual(ref, { ...scope, requestId, newDueDate: '2028-03-10' });
  assert.equal(programLabel, 'Programa sintético');
  assert.equal(reportLabel, 'Informe de integración');
  assert.equal(typeof sectionLabel, 'string');
  assert.ok(sectionLabel);
  f.run(f.admin, 'siac42DeadlineDecide', f.make({ ...scope, expectedAssignmentId: initial.assignmentId,
    expectedDueDate: initial.dueDate, requestId, decision: 'reject' }));
  assert.deepEqual(inbox(), { items: [] });
});

test('el paquete compuesto enruta Planning exacto y no admite sub en bind de navegador', () => {
  const f = fixture();
  assert.equal(f.rpc(f.author, 'siac42PlanningReports').error?.code, 'NOT_FOUND');
  assert.deepEqual(f.run(f.admin, 'siac42PlanningHistory'), { items: [] });
  const { reports } = f.run(f.admin, 'siac42PlanningReports');
  assert.ok(reports.some(report => report.id === f.reportId));
  assert.equal(f.rpc(f.admin, 'siac42PlanningOtro').error?.code, 'INVALID_ACTION');
  f.author.status = 'pending';
  f.author.observation = { sub: 'must-not-leave-server' };
  const roster = f.run(f.admin, 'registryList');
  assert.equal(roster.principals.find(person => person.id === f.author.id).canBind, true);
  assert.doesNotMatch(JSON.stringify(roster), /must-not-leave-server|pendingSub/);
  assert.equal(f.rpc(f.admin, 'registryMutate', { action: 'bind', principalId: f.author.id,
    requestId: 'operation-1', sub: 'browser-sub' }).error?.code, 'INVALID_INPUT');
});

test('doGet admite /exec?pli=1 con authuser opcional y rechaza entradas o callbacks parciales (fail-closed)', () => {
  const handoff = token(9);
  const callbackCalls = [];
  const html = content => ({ getContent: () => content, addMetaTag() { return this; } });
  const gas = vm.createContext({
    HtmlService: {
      createHtmlOutput: html,
      createTemplateFromFile: name => ({ evaluate: () => html(name) }),
    },
  });
  for (const { name, bytes } of staged()) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  gas.siacGmailRuntime_ = () => ({
    requireConfig() {},
    auth: {
      callback(input) {
        callbackCalls.push(plain(input));
        return { handoff };
      },
    },
  });

  for (const event of [
    undefined,
    {},
    { parameters: { pli: ['1'] }, parameter: { pli: '1' }, queryString: 'pli=1' },
    { parameters: { pli: ['1'], authuser: ['0'] }, parameter: { pli: '1', authuser: '0' }, queryString: 'pli=1&authuser=0' },
  ]) {
    const content = gas.doGet(event).getContent();
    assert.equal(content, 'GmailIndex', JSON.stringify(event));
  }
  assert.equal(callbackCalls.length, 0);

  const validState = token(44);
  const validCode = 'synthetic-code-do-not-render';
  for (const event of [
    { parameters: { authuser: ['0'] }, parameter: { authuser: '0' }, queryString: 'authuser=0' },
    { parameters: { pli: ['01'] }, parameter: { pli: '01' }, queryString: 'pli=01' },
    { parameters: { pli: ['100'] }, parameter: { pli: '100' }, queryString: 'pli=100' },
    { parameters: { pli: ['-1'] }, parameter: { pli: '-1' }, queryString: 'pli=-1' },
    { parameters: { pli: ['1', '2'] }, parameter: { pli: '1' }, queryString: 'pli=1&pli=2' },
    { parameters: { pli: ['1'], error: ['access_denied'] }, parameter: { pli: '1', error: 'access_denied' }, queryString: 'pli=1&error=access_denied' },
    { parameters: { pli: ['1'], state: [validState] }, parameter: { pli: '1', state: validState }, queryString: `pli=1&state=${validState}` },
    { parameters: { pli: ['1'], code: [validCode] }, parameter: { pli: '1', code: validCode }, queryString: `pli=1&code=${validCode}` },
    { parameters: { pli: ['1'], scope: ['openid'] }, parameter: { pli: '1', scope: 'openid' }, queryString: 'pli=1&scope=openid' },
    { parameters: { pli: ['1'], extra: ['1'] }, parameter: { pli: '1', extra: '1' }, queryString: 'pli=1&extra=1' },
    { pathInfo: 'extra', parameters: { pli: ['1'] }, parameter: { pli: '1' }, queryString: 'pli=1' },
    { parameters: { pli: ['1'] }, parameter: { pli: '1' }, queryString: 'pli=2' },
    { parameters: { pli: ['1'] }, parameter: { pli: '1' }, queryString: 'pli=1&pli=1' },
    { parameters: { pli: ['1'] }, parameter: { pli: '1' }, queryString: 'pli=1&extra=1' },
    { parameters: { pli: ['1'] }, parameter: { pli: '1' }, queryString: '' },
    { queryString: 'pli=1' },
    { parameters: { state: [validState] }, parameter: { state: validState }, queryString: `state=${validState}` },
    { parameters: { code: [validCode] }, parameter: { code: validCode }, queryString: `code=${validCode}` },
    { parameters: { error: ['access_denied'] }, parameter: { error: 'access_denied' }, queryString: 'error=access_denied' },
    { parameters: { state: [validState], code: [validCode], error: ['access_denied'] }, parameter: { state: validState, code: validCode, error: 'access_denied' } },
  ]) {
    const content = gas.doGet(event).getContent();
    assert.match(content, /No se pudo continuar/, JSON.stringify(event));
    assert.doesNotMatch(content, /GmailIndex|siac-gmail-handoff/, JSON.stringify(event));
  }
  assert.equal(callbackCalls.length, 0);

  const callbackHtml = gas.doGet({
    parameters: { code: [validCode], state: [validState], scope: ['openid email'] },
    parameter: { code: validCode, state: validState, scope: 'openid email' },
    queryString: `code=${validCode}&state=${validState}&scope=openid%20email`,
  }).getContent();
  assert.deepEqual(callbackCalls, [{ code: validCode, state: validState }]);
  assert.match(callbackHtml, new RegExp(`<code id="siac-gmail-handoff">${handoff}</code>`));
  assert.doesNotMatch(callbackHtml, new RegExp(`GmailIndex|No se pudo continuar|${validCode}|${validState}`));
});
