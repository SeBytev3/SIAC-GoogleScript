const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const charts = 'profiles/gmail42';
const preview = 'siac42ChartPreview', insert = 'siac42ChartInsert';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plain = value => JSON.parse(JSON.stringify(value));

function ok(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function load() {
  const gateway = path.join(root, charts, 'src/Siac42ChartGateway.gs');
  const integration = path.join(root, charts, 'integration/charts.cjs');
  assert.ok(existsSync(gateway), 'Falta el gateway de gráficos');
  assert.ok(existsSync(integration), 'Falta la transformación de gráficos');
  const { integrateCharts } = require(integration);
  const base = name => ({ name, bytes: readFileSync(path.join(root, 'src', name)) });
  const [workflow] = integrateCharts([base('Workflow.gs')]);
  const gas = vm.createContext({});
  const run = (name, code) => vm.runInContext(code, gas, { filename: name });
  for (const name of ['Validation.gs', 'Domain.gs', 'Documents.gs', 'GoogleExport.gs', 'Sheets.gs', 'Workspace.gs']) {
    run(name, base(name).bytes.toString());
  }
  run('Workflow.gs', workflow.bytes.toString());
  // This test owns no stage/bridge integration. Route only the explicitly
  // allowed chart event in the genuine baseline journal for this fixture.
  run('Journal.gs', base('Journal.gs').bytes.toString().replace('![1, 2].includes(event.v)', '![1, 2, 3].includes(event.v)')
    .replace('else siacProjectWorkflowEvent_(state, event);', 'else if (event.v === 3) siac42ProjectChartEvent_(state, event);\n' +
      '      else siacProjectWorkflowEvent_(state, event);'));
  for (const name of ['GmailPolicy.gs', 'GmailProjection.gs', 'GmailWorkflow.gs']) {
    run(name, readFileSync(path.join(root, 'profiles/gmail/src', name), 'utf8'));
  }
  for (const name of ['Siac42Charts.gs', 'Siac42DocumentMedia.gs', 'Siac42ChartGateway.gs']) {
    run(name, readFileSync(path.join(root, charts, 'src', name), 'utf8'));
  }
  return gas;
}

function fixture() {
  const gas = load(), events = [], store = {};
  const coord = 'coord@example.test', approver = 'approver@example.test', reviewer = 'reviewer@example.test', author = 'author@example.test';
  let serial = 0, locked = false, checks = 0, expiresAt = Infinity, attempts = 0;
  const id = () => uuid(++serial);
  gas.Utilities = { getUuid: id };
  const append = (list, event) => {
    const stable = plain(gas.siacEventFromRow_(gas.siacEventToRow_(event)));
    gas.siacReplay_([...list, stable]);
    return stable;
  };
  const ctx = {
    actors: { [coord]: 'coordinator', [approver]: 'coordinator', [reviewer]: 'contributor', [author]: 'contributor' },
    workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: [] },
    id, now: () => '2026-11-22T12:00:00.000Z',
    catalog: [{ id: 'example', title: 'Estructura sintética', nodes: [
      { id: 's1', parentId: null, title: 'Origen', kind: 'section' },
      { id: 's2', parentId: 's1', title: 'Destino', kind: 'section' },
      { id: 's3', parentId: null, title: 'Otra sección', kind: 'section' },
    ] }],
    documentLayouts: { example: {
      s1: { tables: [{ id: 't1', title: 'Indicadores', headers: ['Grupo', 'Total'], anchorId: 's2' }] },
      s3: { tables: [{ id: 't2', title: 'Otra tabla', headers: ['Grupo', 'Total'] }] },
    } },
    transaction(work) { return work(plain(events), event => events.push(append(events, event))); },
  };
  const core = (action, payload, email = coord) => ok(gas.siacDispatch_(action, payload, { ...ctx, email }));
  const programId = core('createProgram', { name: 'Programa sintético' }).id;
  const reportId = core('createReport', { programId, macrostructureId: 'example', title: 'Informe sintético', period: '2026-2', reportYear: 2026 }).id;
  core('workflowActivate', { reportId, operationId: id(), reviewerEmail: reviewer });
  const state = () => gas.siacReplay_(plain(events));
  const entry = () => state().reports.get(reportId);
  const keys = () => ({ reportId, editionId: entry().workflow.editionId, expectedRevision: entry().workflow.revision });
  const mutate = (action, more, email) => core(action, { ...keys(), operationId: id(), ...more }, email);
  const assign = (sectionId, assignees = [author]) => mutate('workflowAssign', {
    sectionId, assignees, dueDate: assignees.length ? '2026-11-30' : null,
  });
  const save = (value, sectionId = 's1') => mutate('saveMaterials', { sectionId, revision: entry().sections.get(sectionId).revision,
    tables: [{ templateId: sectionId === 's1' ? 't1' : 't2', rows: [['custody-id', String(value)], ['Otro', '5']] }], references: [] }, author);
  ['s1', 's2', 's3'].forEach(sectionId => assign(sectionId));
  save(4);
  save(900, 's3');
  const grant = sectionId => ({ role: 'author', programId, reportId, sectionId });
  const principal = { id: 'author-id', journalActorKey: author, active: true, epoch: 1, grants: ['s1', 's2', 's3'].map(grant) };
  const runtime = {
    config: { eventCapacity: 60, evidenceFolderId: 'custody-id' },
    auth: { session(token, scope) {
      assert.equal(locked, true);
      assert.equal(scope, store);
      return token === principal.id && ++checks < expiresAt ? principal : null;
    } },
    registry: { state(scope) {
      assert.equal(locked, true);
      assert.equal(scope, store);
      return { principals: new Map([[principal.id, principal]]) };
    } },
    journalTransaction(work) {
      assert.equal(locked, false);
      locked = true;
      let pending;
      try {
        const result = work(plain(events), event => {
          assert.equal(locked, true);
          assert.equal(pending, undefined);
          attempts++;
          pending = append(events, event);
        }, store);
        if (pending) events.push(pending);
        return result;
      } finally { locked = false; }
    },
  };
  const input = more => ({ ...keys(), programId, sectionId: 's1', anchorId: 's2', revision: entry().sections.get('s1').revision,
    kind: 'bar', source: { kind: 'table', tableId: 't1' }, columns: { label: 0, series: [{ column: 1 }] }, ...more });
  const rpc = (action, args, token = principal.id) => plain(gas.siacEnvelope_(() => {
    assert.equal(typeof gas.siac42ChartGateway_, 'function');
    return gas.siac42ChartGateway_(runtime, action, args, token);
  }));
  const edition = (editionId = entry().workflow.editionId) => entry().workflow.editions.get(editionId);
  const transition = (transition, actor) => mutate('workflowTransition', { transition, ...(transition === 'return' ? { observation: 'Revisar.' } : {}) }, actor);
  const attachBlob = (payload, email = author) => {
    const storageCtx = { ...ctx, email, deriveEvidenceStorageId: ({ operationId }) => operationId };
    const { sha256, byteLength, mimeType, ...commandFields } = payload;
    const cmd = { ...keys(), operationId: id(), ...commandFields };
    const prep = ok(gas.siacEvidencePrepare_(cmd, { sha256, byteLength, mimeType }, storageCtx));
    return ok(gas.siacEvidenceCommit_(prep.intent, { storageId: prep.intent.storageId, sha256, byteLength, mimeType }, storageCtx));
  };
  return { gas, state, events, entry, principal, grant, input, assign, save, mutate, attachBlob, rpc, id, reviewer, author, edition, transition,
    attempts: () => attempts, expireOnCheck: n => { expiresAt = checks + n; } };
}

test('preview devuelve el gráfico redactado de la tabla guardada sin anexar eventos', () => {
  const f = fixture(), count = f.events.length;
  const result = ok(f.rpc(preview, f.input({ options: { title: 'custody-id' } })));
  assert.deepEqual(result.preview.rows.map(row => row[1]), [4, 5]);
  assert.deepEqual(result.preview.headers, ['Grupo', 'Total']);
  assert.doesNotMatch(JSON.stringify(result), /custody-id|author@example|source.*rows/);
  assert.equal(f.events.length, count);
  assert.equal(f.attempts(), 0);
});

test('preview/insert niegan datos de tabla inyectados, sección ajena y ancla suplantada', () => {
  const f = fixture();
  const cases = [
    [{ source: { kind: 'table', tableId: 't1', headers: ['Falso', 'Falso'], rows: [['Falso', 500]] } }, 'INVALID_INPUT'],
    [{ source: { kind: 'table', tableId: 't2' } }, 'NOT_FOUND'],
    [{ anchorId: 's1' }, 'NOT_FOUND'],
    [{ editionId: f.id() }, 'NOT_FOUND'],
    [{ programId: f.id() }, 'NOT_FOUND'],
    [{ columns: { label: 0, series: [{ column: 3 }] } }, 'INVALID_INPUT'],
  ];
  for (const [args, code] of cases) {
    assert.equal(f.rpc(preview, f.input(args)).error?.code, code);
    assert.equal(f.rpc(insert, f.input({ operationId: f.id(), ...args })).error?.code, code);
  }
  assert.equal(f.attempts(), 0);
});

test('preview/insert exigen grant y asignación directos tanto en la sección como en su destino', () => {
  const f = fixture(), cmd = f.input({ operationId: f.id() });
  f.principal.grants = [f.grant('s1')]; // el grant padre no habilita este anclaje
  assert.equal(f.rpc(insert, cmd).error?.code, 'NOT_FOUND');
  f.principal.grants.push(f.grant('s2'));
  f.assign('s2', []);
  assert.equal(f.rpc(preview, f.input()).error?.code, 'NOT_FOUND');
  f.assign('s2');
  f.principal.grants = [f.grant('s2')];
  assert.equal(f.rpc(preview, f.input()).error?.code, 'NOT_FOUND');
  assert.equal(f.attempts(), 0);
});

test('el CAS exige la revisión exacta y no admite preview ni insert en ediciones enviadas', () => {
  const f = fixture(), cmd = f.input();
  assert.equal(f.rpc(preview, { ...cmd, expectedRevision: cmd.expectedRevision - 1 }).error?.code, 'CONFLICT');
  assert.equal(f.rpc(insert, { ...cmd, operationId: f.id(), revision: cmd.revision - 1 }).error?.code, 'CONFLICT');
  f.transition('submit');
  assert.equal(f.rpc(preview, f.input()).error?.code, 'INVALID_STATE');
  assert.equal(f.rpc(insert, f.input({ operationId: f.id() })).error?.code, 'INVALID_STATE');
  assert.equal(f.attempts(), 0);
});

test('insert escribe un delta v3 y reintenta exactamente con autorización vigente bajo el lock', () => {
  const f = fixture(), cmd = f.input({ operationId: f.id() }), count = f.events.length;
  const result = ok(f.rpc(insert, cmd)), event = f.events.at(-1);
  assert.equal(event.v, 3);
  assert.equal(event.action, insert);
  assert.deepEqual(event.data.command.input.source, { kind: 'table', tableId: 't1' });
  assert.equal(result.chartId, event.id);
  assert.equal(result.revision, cmd.expectedRevision + 1);
  assert.equal(result.sectionRevision, cmd.revision);
  assert.equal(f.events.length, count + 1);
  assert.equal(f.edition().snapshot, undefined);
  assert.deepEqual(ok(f.rpc(insert, cmd)), result);
  const before = f.entry().workflow.charts.get(result.chartId);
  assert.deepEqual(plain(before.chart.source.rows[0]), ['custody-id', '4']);
  f.save(900);
  assert.deepEqual(ok(f.rpc(insert, cmd)), result);
  assert.equal(f.rpc(insert, { ...cmd, options: { title: 'Distinto' } }).error?.code, 'CONFLICT');
  const { source, ...differentOrder } = cmd;
  assert.deepEqual(ok(f.rpc(insert, { source, ...differentOrder })), result);
  assert.equal(f.rpc(insert, { ...cmd, columns: { label: 0, series: [{ column: 1 }, ,] } }).error?.code, 'CONFLICT');
  f.principal.grants = [f.grant('s1')];
  assert.equal(f.rpc(insert, cmd).error?.code, 'NOT_FOUND');
  assert.equal(f.attempts(), 1);
});

test('ni el resultado ni el evento se confirman si la sesión caduca dentro del lock', () => {
  const f = fixture(), count = f.events.length;
  f.expireOnCheck(3);
  const cmd = f.input({ operationId: f.id() });
  assert.equal(f.rpc(insert, cmd).error?.code, 'UNAUTHENTICATED');
  assert.equal(f.attempts(), 1);
  assert.equal(f.events.length, count);
});

test('replay niega cambios de ámbito, rol o tabla en el evento v3 y detecta la operación duplicada', () => {
  const f = fixture(), cmd = f.input({ operationId: f.id() });
  ok(f.rpc(insert, cmd));
  const updates = [
    event => { event.v = 2; },
    event => { event.actor.role = 'coordinator'; },
    event => { event.data.command.input.anchorId = 's1'; },
    event => { event.data.command.input.source.rows = [['Falso', 50]]; },
    event => { event.data.command.expectedRevision++; },
  ];
  for (const update of updates) {
    const copy = plain(f.events);
    update(copy.at(-1));
    assert.throws(() => f.gas.siacReplay_(copy), /Evento inválido/);
  }
  const copy = plain(f.events), duplicated = plain(copy.at(-1));
  duplicated.id = f.id();
  duplicated.data.command.expectedRevision++;
  assert.throws(() => f.gas.siacReplay_([...copy, duplicated]), /Evento inválido/);
});

test('submit congela gráficos y autores; una entrega posterior no cambia la primera', () => {
  const f = fixture(), first = ok(f.rpc(insert, f.input({ operationId: f.id() })));
  f.save(80);
  f.transition('submit');
  assert.deepEqual(Array.from(f.edition().snapshot.charts, chart => [chart.chartId, chart.sectionId, chart.source.rows[0][1]]),
    [[first.chartId, 's2', '4']]);
  assert.ok(f.edition().authors.has(f.author));
  f.transition('return', f.reviewer);
  const second = ok(f.rpc(insert, f.input({ operationId: f.id() })));
  assert.deepEqual(Array.from(f.edition().snapshot.charts, chart => chart.chartId), [first.chartId]);
  f.transition('submit');
  assert.deepEqual(Array.from(f.edition(first.editionId).snapshot.charts, chart => chart.chartId), [first.chartId]);
  assert.deepEqual(Array.from(f.edition().snapshot.charts, chart => [chart.chartId, chart.source.rows[0][1]]),
    [[first.chartId, '4'], [second.chartId, '80']]);
});

test('los autores de gráficos manuales quedan registrados incluso si no han guardado texto ni tablas', () => {
  const f = fixture(), contributor = { ...f.principal, journalActorKey: f.reviewer, grants: [f.grant('s2')] };
  f.assign('s2', [f.reviewer]);
  Object.assign(f.principal, contributor);
  const args = f.input({ sectionId: 's2', revision: f.entry().sections.get('s2').revision, operationId: f.id(),
    source: { kind: 'manual', headers: ['Grupo', 'Total'], rows: [['A', 7]] } });
  ok(f.rpc(insert, args));
  f.assign('s2');
  assert.ok(f.gas.siacWorkflowAuthors_(f.entry(), f.author).has(f.reviewer));
});

test('el puerto de medios usa gráficos congelados y exige el original verificado de la edición', () => {
  const f = fixture(), chart = ok(f.rpc(insert, f.input({ operationId: f.id() })));
  const bytes = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 2, 128, 0, 0, 1, 104];
  const manifest = { mimeType: 'image/png', byteLength: bytes.length, sha256: createHash('sha256').update(Buffer.from(bytes)).digest('hex') };
  f.gas.siacWorkspaceDriveVerifiedBytes_ = (actual, expected, code) => {
    if (createHash('sha256').update(Buffer.from(actual)).digest('hex') !== expected.sha256) f.gas.siacFail_(code, 'Digest inválido');
    return actual;
  };
  f.gas.siac42ChartPng_ = (snapshot, redact) => {
    assert.equal(snapshot.chartId, chart.chartId);
    assert.equal(snapshot.source.rows[0][1], '4');
    assert.doesNotMatch(redact('custody-id'), /custody-id/);
    return 'gráfico.png';
  };
  f.gas.Utilities.newBlob = (_, mimeType, name) => ({ mimeType, name });
  const evidence = f.attachBlob({ ...manifest, title: 'Imagen', sectionIds: ['s2'] }, f.author);
  f.save(80);
  f.transition('submit');
  const state = f.state(), entry = state.reports.get(chart.reportId), edition = f.gas.siacWorkflowCurrent_(entry.workflow);
  const model = f.gas.siacWorkflowDocumentModel_(state, entry, edition, () => ({}));
  const reads = [];
  const ports = { privateIdentifiers: ['custody-id'], reauthorize() {},
    readEvidence(key) { reads.push(plain(key)); return { bytes, manifest }; } };
  const plan = f.gas.siac42PrepareEditionMedia_(edition, model, ports);
  assert.deepEqual(plain(plan.bySection[1]).map(({ image }) => image.name ?? image), ['gráfico.png', 'anexo-001.png']);
  assert.deepEqual(reads, [{ editionId: edition.editionId, evidenceId: evidence.evidenceId, versionId: evidence.versionId, sectionId: 's2' }]);
  assert.throws(() => f.gas.siac42PrepareEditionMedia_(edition, model, { ...ports,
    readEvidence: () => ({ bytes: bytes.map(byte => byte ^ 1), manifest }) }), { code: 'EVIDENCE_UNAVAILABLE' });
});

test('la transformación se limita a Workflow.gs y falla si falta el ancla exacta', () => {
  const { integrateCharts } = require(`../${charts}/integration/charts.cjs`);
  const before = readFileSync(path.join(root, 'src/Workflow.gs'), 'utf8').replace(/\r?\n/g, '\r\n');
  const untouched = { name: 'Domain.gs', bytes: Buffer.from('otro archivo') };
  const [result, same] = integrateCharts([{ name: 'Workflow.gs', bytes: Buffer.from(before) }, untouched]);
  assert.equal(same, untouched);
  assert.doesNotMatch(result.bytes.toString().replace(/\r\n/g, ''), /\n/);
  assert.throws(() => integrateCharts([untouched]), /Workflow\.gs/);
  assert.throws(() => integrateCharts([{ name: 'Workflow.gs', bytes: result.bytes }]), /ancla/i);
});
