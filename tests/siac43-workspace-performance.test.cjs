'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = name => readFileSync(path.join(__dirname, '..', 'profiles', 'gmail43', 'src', name), 'utf8');
const client = read('Siac43Client.html');
const domain = read('Siac43Domain.gs');

test('el historial y la jerarquía se recorren una vez por informe', () => {
  const box = vm.createContext({ assert });
  vm.runInContext(domain, box);
  vm.runInContext(`
    function counted(items) {
      let reads = 0;
      return { get reads() { return reads; }, *entries() { for (const item of items) { reads++; yield item; } } };
    }
    const sections = new Map([
      ['a', { id: 'a', parentId: null }], ['b', { id: 'b', parentId: null }],
      ['c', { id: 'c', parentId: 'a' }], ['d', { id: 'd', parentId: 'a' }],
      ['e', { id: 'e', parentId: 'c' }], ['f', { id: 'f', parentId: 'b' }],
    ]);
    const source = counted(sections.values());
    sections.values = () => source.entries();
    const children = siac43SectionChildren_(sections);
    assert.deepEqual(siac43FactorSubtreeIds_({ sections }, 'a', children), ['a', 'c', 'd', 'e']);
    assert.deepEqual(siac43FactorSubtreeIds_({ sections }, 'b', children), ['b', 'f']);
    assert.equal(source.reads, sections.size);

    const history = [{sectionId:'a', observation:'Primera', actor:'p'}, {sectionId:'b', observation:'Otra', actor:'p'},
      {sectionId:'a', observation:'Segunda', status:'requiere_ajustes', actor:'p'}, {sectionId:'a', actor:'p'}];
    const events = counted(history);
    const comments = siac43IndexSectionComments_({history:events.entries()},
      new Map([['p',{fullName:'Persona',email:'p@example.test'}]]), value => value);
    assert.deepEqual(comments.get('a').map(item => item.observation), ['Primera', 'Segunda']);
    assert.equal(comments.get('b')[0].actorName, 'Persona');
    assert.equal(comments.get('a')[1].status, 'requiere_ajustes');
    assert.equal(events.reads, history.length);
  `, box);
});

test('Mi espacio muestra el inicio sin renderizar Administración ni la matriz', async () => {
  const calls = [];
  const requests = [];
  const elements = new Map();
  const node = id => {
    if (!elements.has(id)) elements.set(id, { hidden: id === 'workspace', dataset: {}, focus() {}, setAttribute() {} });
    return elements.get(id);
  };
  let moduleRead;
  const context = {
    $: node, session: {}, workspaceLoadGen: 1, activeTab: 'workspace', currentReportId: '',
    matrixRenderPending: false, adminRenderPending: false, document: {
      body: node('body'), querySelector: node, querySelectorAll: () => [],
    },
    rpc: async (action, payload) => {
      requests.push({ action, payload });
      if (payload.scope === 'administration') return { users: { principals: [{ id: 'gestor' }] } };
      return { profile: { isAdmin: true }, bundle: { reportBundle: true } };
    },
    runAction({ execute }) { moduleRead = execute(); },
    setStatus() {}, renderReportsFilters() {},
    switchAdminSubtab() {}, adminSubtab: 'users', window: { addEventListener() {} },
    reviewQueueRead: null, refreshReviewQueue() {},
    renderNotifications() {}, isDirty: () => false, renderSeparatedDraft() {}, reportNavigationGen: 0,
    renderWorkspaceTab: () => calls.push('workspace'), renderMatrixTab: () => calls.push('matrix'),
    renderAdminTab: () => calls.push('users'), renderAdminModelPanel: () => calls.push('model'),
    renderProgramGovernance: () => calls.push('programs'), renderAdministrativeHistory: () => calls.push('history'),
  };
  const start = client.indexOf('  function renderPendingWorkspaceTab(');
  const from = start === -1 ? client.indexOf('  function switchTab(') : start;
  const end = client.indexOf('  async function refreshAll(', from);
  vm.runInNewContext(client.slice(from, end), context);
  await context.loadWorkspaceGeneration(1);
  assert.deepEqual(calls, ['workspace']);
  assert.equal(requests[0].action, 'siac43MyWorkspace');
  assert.equal(requests[0].payload.includeModel, false);
  assert.equal(requests[0].payload.includeAdministration, false);
  assert.equal(node('body').dataset.siacReady, '1');
  assert.equal(node('tab-admin').inert, true);
  context.switchTab('matrix');
  await moduleRead;
  assert.equal(requests[1].payload.scope, 'administration');
  assert.equal(node('tab-admin').inert, false);
  context.switchTab('workspace');
  context.switchTab('matrix');
  context.switchTab('admin');
  assert.deepEqual(calls, ['workspace', 'matrix', 'users', 'model', 'programs', 'history']);
  assert.equal(requests.length, 2);
});

test('cada informe se carga en una sola llamada al seleccionarlo', async () => {
  const calls = [];
  const flow = { editionId: 'e', source: 'live', active: true };
  const report = { report: { id: 'r' }, editionId: 'e', source: 'live', sections: [{ id: 'a' }] };
  const evidence = [{ title: 'Anexo' }];
  const context = {
    $: () => ({}), session: { expiresAt: Date.now() + 60000 },
    currentReportId: 'r', currentEditionId: '', currentSectionId: 'a', loadReportGen: 0, workspaceLoadGen: 1,
    reportBundleSupported: true, reportWriteRechecks: new Map(),
    setStatus() {}, reportEditionKey: () => 'r:e', isDirty: () => false,
    rpc: async (action, payload) => {
      calls.push([action, payload.reportId]);
      return { flow, report: payload.reportId === 'r' ? report : { ...report, report: { id: 'r2' } }, evidence };
    },
    clearReportView() {},
    renderReportView() {},
  };
  const start = client.indexOf('  async function loadReport(');
  const end = client.indexOf('  function statusInfoForSection(', start);
  vm.runInNewContext(client.slice(start, end), context);
  assert.equal(await context.loadReport('r', '', { silent: true, keepSection: true, throwOnError: true }), true);
  assert.deepEqual(calls, [['reportBundle', 'r']]);
  assert.equal(context.currentFlow, flow);
  assert.equal(context.currentReport, report);
  assert.equal(context.currentEvidence, evidence);
  assert.equal(await context.loadReport('r2', '', { silent: true, throwOnError: true }), true);
  assert.deepEqual(calls, [['reportBundle', 'r'], ['reportBundle', 'r2']]);
  assert.equal(context.currentReport.report.id, 'r2');
});

test('guardar usa la sección confirmada y conserva lo escrito durante la espera', async () => {
  const field = { value: 'Texto enviado' };
  const section = { id: 's', revision: 2, content: 'Anterior', reviewStatus: 'pendiente' };
  const flow = { editionId: 'e', revision: 4, source: 'live' };
  const report = { report: { programId: 'p' }, capabilities: { revision: 4 }, sections: [section] };
  const calls = [];
  let action;
  let save;
  const context = {
    $: id => id === 'content' ? field : { addEventListener: (_name, handler) => { save = handler; } },
    currentReport: report, currentFlow: flow, currentSectionId: 's', currentReportId: 'r', currentEditionId: '',
    editorBase: {}, baselineContent: 'Anterior', reportBundleSupported: true,
    editorCanEdit: true, editorContextKey: () => 'editor', reportRevalidationPending: () => false,
    isSavingCurrentSection: () => false, sendingForReview: new Set(), liveSectionReviewKey: () => 'scope',
    runAction: value => { action = value; },
    makeEditorBase: (w, s, content) => ({ workflowRevision: w, sectionRevision: s, content }),
    renderSectionList: () => calls.push('index'),
    renderSelectedSectionStatus: () => calls.push('status'),
    updateDirtyBanner() {},
    loadReport: async () => calls.push('reload'),
    activeTab: 'reports',
  };
  const start = client.indexOf("  $('content-form').addEventListener('submit'");
  const end = client.indexOf("  $('btn-send-review').addEventListener", start);
  vm.runInNewContext(client.slice(start, end), context);
  save({ preventDefault() {} });
  field.value = 'Borrador más reciente';
  await action.onSuccess({
    reportId: 'r', editionId: 'e', sectionId: 's', revision: 5, sectionRevision: 3,
    savedSection: { content: 'Texto confirmado', status: 'en_elaboracion' },
  }, true);
  assert.equal(field.value, 'Borrador más reciente');
  assert.equal(context.baselineContent, 'Texto confirmado');
  assert.equal(section.content, 'Texto confirmado');
  assert.equal(section.reviewStatus, 'en_elaboracion');
  assert.equal(flow.revision, 5);
  assert.equal(report.capabilities.revision, 5);
  assert.deepEqual(calls, ['index', 'status']);

  save({ preventDefault() {} });
  await action.onSuccess({ reportId: 'r', editionId: 'e', sectionId: 's', revision: 6, sectionRevision: 4 }, true);
  assert.equal(calls.at(-1), 'reload');
});

test('el servidor solo devuelve el texto filtrado de la revisión confirmada', () => {
  const section = { id: 's', revision: 3, content: 'Texto con identificador privado' };
  const entry = {
    workflow: { revision: 5, sectionStatuses: new Map([['s', { status: 'requiere_ajustes' }]]) },
    sections: new Map([['s', section]]),
  };
  const receipt = { reportId: 'r', editionId: 'e', sectionId: 's', revision: 5, sectionRevision: 3 };
  const context = {
    siacGmailText_: () => value => value.replace('identificador privado', '[omitido]'),
  };
  vm.runInNewContext(domain, context);
  const project = () => context.siac43SavedSection_(entry, receipt, {});
  assert.equal(project().content, 'Texto con [omitido]');
  assert.equal(project().status, 'requiere_ajustes');
  section.revision++;
  assert.equal(project(), null);
  entry.workflow.revision++;
  section.revision--;
  assert.equal(project(), null);
});

test('el acuse de invitación actualiza el directorio sin recargar Mi espacio', () => {
  const existing = { id: 'old', fullName: 'Anterior', status: 'bound' };
  const invited = { id: 'new', fullName: 'Invitada', areaId: 'PLA', status: 'pending' };
  const context = {
    adminUsers: [existing], matrixRenderPending: false,
    wsData: { assignableUsers: [existing] },
    renderAdminUsersList() {},
    renderAdminGovernancePanel() { throw new Error('No cambió el titular'); },
    refreshAdminDirectory() { throw new Error('Se esperaba usar el acuse'); },
  };
  const start = client.indexOf('  function updateAdminDirectoryUser(');
  const end = client.indexOf("  $('invite-add-grant')", start);
  vm.runInNewContext(client.slice(start, end), context);
  context.updateAdminDirectoryUser({ principalId: 'new', user: invited });
  assert.deepEqual(Array.from(context.adminUsers), [existing, invited]);
  assert.equal(context.wsData.assignableUsers[1].status, 'pending');
  assert.equal(context.matrixRenderPending, true);
});

test('Actualizar un informe abierto comprueba su revisión sin cargarlo si no cambió ni tocar borradores', async () => {
  const calls = [];
  const context = {
    document: { hidden: false },
    reportBundleSupported: true,
    session: { expiresAt: Date.now() + 60_000 },
    activeTab: 'reports',
    currentFlow: { source: 'live', active: true, editionId: 'edicion', revision: 3 },
    currentReportId: 'informe',
    reportRevisionRead: null,
    reportRefreshes: new Map(),
    inFlightKeys: new Set(),
    reportNavigationGen: 1,
    isDirty: () => false,
    $: () => ({ open: false }),
    rpc: async (action, payload) => {
      calls.push([action, payload.scope, payload.reportId]);
      return { source: 'live', editionId: 'edicion', revision: context.serverRevision };
    },
    serverRevision: 3,
    loadReport: async (reportId, edition, options) => {
      calls.push(['load', reportId, options.deferredNavigation]);
    },
    refreshReviewQueue: () => calls.push(['queue']),
  };
  vm.runInNewContext(client.slice(
    client.indexOf('  async function refreshOpenReportStatus('),
    client.indexOf("  window.addEventListener('focus'"),
  ), context);
  await context.refreshOpenReportStatus();
  assert.deepEqual(calls, [['siac43MyWorkspace', 'revision', 'informe']]);

  context.serverRevision = 4;
  context.isDirty = () => true;
  await context.refreshOpenReportStatus();
  assert.equal(calls.length, 1);

  context.isDirty = () => false;
  await context.refreshOpenReportStatus();
  assert.deepEqual(calls.slice(1), [
    ['siac43MyWorkspace', 'revision', 'informe'],
    ['load', 'informe', 1],
    ['queue'],
  ]);
});

test('Las notificaciones se actualizan sin repetir avisos ni sobrescribir una lectura confirmada', async () => {
  const notice = { dedupeKey: 'aviso', read: false, summary: 'Nuevo envío' };
  const result = { notifications: [notice], unreadCount: 1 };
  let finish;
  let renders = 0;
  const context = {
    document: { hidden: false }, wsData: {}, session: { expiresAt: Date.now() + 10_000 },
    notificationsRead: null, notificationsList: [], unreadCount: 0, inFlightKeys: new Set(),
    rpc() { return new Promise(resolve => { finish = resolve; }); },
    renderNotifications() { renders++; },
  };
  vm.runInNewContext(client.slice(client.indexOf('  async function refreshNotifications('),
    client.indexOf('  function restoreReplacedFocus(')), context);
  let read = context.refreshNotifications();
  finish(result);
  await read;
  assert.equal(context.unreadCount, 1);
  assert.equal(renders, 1);
  read = context.refreshNotifications();
  finish(result);
  await read;
  assert.equal(renders, 1);

  read = context.refreshNotifications();
  context.notificationsList = [{ ...notice, read: true }];
  context.unreadCount = 0;
  finish(result);
  await read;
  assert.equal(context.unreadCount, 0);
  assert.equal(context.notificationsList[0].read, true);
  assert.equal(renders, 1);
});

test('Las consultas periódicas esperan a que termine la lectura previa y no se ejecutan en segundo plano', async () => {
  let focus = true;
  let finish;
  const calls = [];
  const context = {
    document: { hidden: false, hasFocus: () => focus }, wsData: {},
    session: { expiresAt: Date.now() + 10_000 }, activeTab: 'workspace',
    inFlightKeys: new Set(), backgroundRefresh: null,
    refreshReviewQueue() { calls.push('review'); return new Promise(resolve => { finish = resolve; }); },
    async refreshNotifications() { calls.push('notify'); },
  };
  vm.runInNewContext(client.slice(client.indexOf('  async function refreshVisibleSession('),
    client.indexOf("  window.addEventListener('focus'")), context);

  const first = context.refreshVisibleSession();
  await context.refreshVisibleSession();
  assert.deepEqual(calls, ['review']);
  finish();
  await first;
  assert.deepEqual(calls, ['review', 'notify']);
  focus = false;
  await context.refreshVisibleSession();
  assert.deepEqual(calls, ['review', 'notify']);
});

test('El índice conserva la numeración oficial en vistas parciales y ediciones fijas', () => {
  const root = path.join(__dirname, '..');
  const box = vm.createContext({ assert });
  for (const name of ['src/Domain.gs', 'src/Documents.gs', 'src/Journal.gs', 'profiles/gmail/src/GmailProjection.gs']) {
    vm.runInContext(readFileSync(path.join(root, name), 'utf8'), box);
  }
  vm.runInContext(`
    siacGmailText_ = () => value => value;
    siacGmailReportDto_ = () => ({ id: 'informe' });
    const source = {
      sections: new Map([
        ['intro', { id: 'intro', title: 'Introducción', parentId: null }],
        ['general', { id: 'general', title: 'Aspectos generales', parentId: null }],
        ['results', { id: 'results', title: 'Resultado de la autoevaluación', parentId: null }],
        ['factor', { id: 'factor', title: '2.2 Factor', parentId: 'results' }],
        ['detail', { id: 'detail', title: 'Detalle', parentId: 'factor' }],
      ]),
      documentLayout: { intro: { number: '' }, results: { number: '2' }, factor: { number: '2.2' }, detail: { number: '2.2.1' } },
    };
    const entry = { report: { macrostructureId: 'modelo' }, documentLayout: source.documentLayout };
    const bundle = { evidence: [], capabilities: { writableSectionIds: [] } };
    const view = (ids, frozen) => siacGmailReportViewDto_(
      { source, sectionIds: new Set(ids), frozen, entry }, {}, {}, {}, bundle,
    ).sections.map(section => section.heading);
    assert.deepEqual(view(['intro', 'results', 'factor'], false),
      ['Introducción', '2 Resultado de la autoevaluación', '2.2 Factor']);
    assert.deepEqual(view(['factor', 'detail'], true), ['2.2 Factor', '2.2.1 Detalle']);
  `, box);
});
