const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const test = require('node:test');

const profile = join(__dirname, '../profiles/gmail/src');
const chromium = { skip: process.env.SIAC4_CHROMIUM ? false : 'Requiere SIAC4_CHROMIUM ya instalado.' };

function fixture() {
  const requests = [], deferred = new Map(), downloads = [], revoked = [];
  const token = 'B'.repeat(42) + 'A', attemptId = 'A'.repeat(43), handoff = 'C'.repeat(42) + 'A';
  const admissionCode = 'D'.repeat(42) + 'A';
  const issuer = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code';
  const paper = id => ({ id, title: `Informe <img src=x> ${id}`, programId: 'p' });
  const reader = { id: 'pid-author', email: 'persona@gmail.com' };
  const view = (params, report = paper(params.reportId)) => {
    const source = params.editionId ? params.source || 'frozen' : fixedOnly && params.reportId === 'r' ? 'frozen' : 'live';
    return { report, source, editionId: params.editionId || (params.reportId === 'r2' ? null : 'draft'),
      state: params.reportId === 'r2' ? null : source === 'frozen' ? 'Enviado' : 'Borrador', full: true, sectionIds: ['a'] };
  };
  const scope = (v, active = true) => ({
    canAssign: active && v.source === 'live', canExport: v.source === 'frozen',
    transitions: active ? [v.source === 'live' ? 'submit' : 'return'] : [],
    writableSectionIds: v.source === 'live' ? ['a'] : [], evidenceWritableSectionIds: v.source === 'live' ? ['a'] : [],
    revision: 7,
  });
  const model = v => ({
    ...v, capabilities: scope(v),
    sections: [{ id: 'a', title: 'Sección <svg onload=alert(1)>', content: `Contenido <img src=x> ${v.report.id}/${v.editionId}`,
      canEdit: v.source === 'live', canEditMaterials: v.source === 'live', revision: 4,
      assignees: [reader], assigneeCandidates: [reader], references: [{ title: 'Referencia de prueba' }],
      tableTemplates: [
        { id: 't', title: 'Tabla editable', headers: ['Valor'], anchorId: 'a', canEdit: true },
        { id: 'x', title: 'Tabla no editable', headers: ['Valor'], anchorId: 'otro', canEdit: false },
      ],
      savedTables: [{ templateId: 't', rows: [['Fila permitida\r\nLínea siguiente']] },
        { templateId: 'x', rows: [['Fila no editable']] }],
      tables: [], annexes: [] }],
  });
  const responses = {
    list: () => ({ actor: { principalId: 'pid' }, programs: [{ id: 'p', name: 'Programa <i>p</i>', canCreateReport: true }],
      macrostructures: [{ id: 'm', title: 'Estructura piloto' }], reports: ['r', 'r2'].map(id =>
        ({ ...paper(id), scope: { source: 'live', editionId: 'draft' } })),
      capabilities: { registry: true, createProgram: true, uploadMimeTypes: ['application/pdf'],
        maxUploadBytes: 1024, maxDownloadBytes: 1024, maxExportBytes: 1024 } }),
    workflowGet: params => {
      const v = view(params), active = params.reportId !== 'r2';
      if (!active) { v.editionId = null; v.state = null; }
      return { reportId: v.report.id, ...v, ...scope(v, active), active, canActivate: !active, reviewerCandidates: [reader],
        editions: active ? [{ editionId: sameEdition ? 'draft' : 'sent', state: 'Enviado', submittedAt: '2026-11-20' }] : [] };
    },
    getReport: params => model(view(params, paper(params.reportId))),
    workflowReadEdition: params => model(view(params, paper(params.reportId))),
    evidenceList: params => ({ ...view(params), items: [{ evidenceId: 'e', versionId: 'v', title: 'Anexo de prueba',
      sectionIds: ['a'], canDownload: true, kind: 'blob', mimeType: 'application/pdf', byteLength: evidenceLength }] }),
    evidenceDownload: () => ({ filename: 'evidencia.pdf', mimeType: 'application/pdf', byteLength: 3, base64: 'AQID' }),
    exportDocument: () => ({ filename: 'edicion-siac.pdf', mimeType: 'application/pdf', base64: 'AQID' }),
    registryList: () => ({ principals: [{ ...reader, status: 'pending', pendingSub: 'sub-pendiente', grants: [] }] }),
    registryMutate: params => params.action === 'issueAdmission' ? { admissionCode, expiresAt: Date.now() + 60000 } : {},
    createProgram: () => ({ id: 'p-2' }),
    createReport: () => ({ id: 'r2' }),
    workflowAssign: () => ({}), workflowActivate: () => ({}), saveContent: () => ({}), saveMaterials: () => ({}),
    evidenceUpload: ({ command }) => ({
      reportId: command.reportId, editionId: command.editionId, operationId: command.operationId,
      revision: command.expectedRevision + 1, evidenceId: 'e', versionId: 'v',
    }),
    evidenceOperationStatus: () => ({ committed: true }), workflowTransition: () => ({}),
  };
  let authorizationUrl = issuer, now = Date.now(), available = ['r', 'r2'], principal = 'pid', evidenceLength = 3;
  let sameEdition = false, fixedOnly = false;
  const list = responses.list;
  responses.list = () => {
    const dto = list();
    dto.actor.principalId = principal;
    dto.reports = dto.reports.filter(report => available.includes(report.id));
    return dto;
  };
  Date.now = () => now;
  window.google = { script: { run: { withSuccessHandler(success) { return { withFailureHandler(failure) {
    const reply = data => success({ ok: true, data });
    return {
      authBegin(input) { requests.push(['authBegin', input]); reply({ attemptId, authorizationUrl }); },
      authRedeem(input) { requests.push(['authRedeem', input]); reply({ session: token, expiresAt: now + 90000 }); },
      authLogout(input) { requests.push(['authLogout', input]); reply({ loggedOut: true }); },
      rpc(action, params, session) {
        requests.push([action, params, session]);
        const send = () => reply(responses[action](params));
        if (deferred.get(action) === true) deferred.set(action, { send, succeedAs: reply, lost: () => failure(new Error('fixture network loss')),
          fail: code => success({ ok: false, error: { code, message: '<img src=x> server details' } }) });
        else send();
      },
    };
  } }; } } } };
  let serial = 0;
  URL.createObjectURL = () => `blob:synthetic-${++serial}`;
  URL.revokeObjectURL = url => revoked.push(url);
  HTMLAnchorElement.prototype.click = function () { downloads.push([this.href, this.download]); };
  const $ = id => document.getElementById(id);
  const insist = (value, message) => { if (!value) throw new Error(message); };
  const turn = () => new Promise(resolve => setTimeout(resolve, 5));
  const wait = async (check, message) => {
    for (let i = 0; i < 60; i++) { if (check()) return; await turn(); }
    insist(false, message);
  };
  const submit = (id, fields = {}) => {
    const f = $(id);
    for (const [name, value] of Object.entries(fields)) f.elements.namedItem(name).value = value;
    f.requestSubmit();
  };
  const begin = () => submit('admission-form', { admissionCode });
  const enter = async () => {
    begin();
    await wait(() => $('google-oauth').hasAttribute('href'), 'Google link missing');
    const link = $('google-oauth');
    insist(link.target === '_blank' && link.rel === 'noopener noreferrer', 'OAuth opener');
    insist(link.href === issuer && location.protocol === 'file:', 'OAuth did not stay in original tab');
    insist($('admission-form').elements.admissionCode.value === '', 'admission left in DOM');
    submit('handoff-form', { handoff });
    await wait(() => !$('workspace').hidden && $('report-picker').options.length > 1, 'dashboard missing');
    const redeem = requests.filter(([name]) => name === 'authRedeem').at(-1)[1];
    const sent = requests.filter(([name]) => name === 'authBegin').at(-1)[1];
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(redeem.proof));
    const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    insist(atob(redeem.proof.replaceAll('-', '+').replaceAll('_', '/') + '=').length === 32 &&
      base64(new Uint8Array(digest)) === sent.challenge && sent.admissionCode === admissionCode &&
      redeem.handoff === handoff && redeem.attemptId === attemptId && Object.keys(sent).length === 2, 'tab-binding proof mismatch');
    insist(!document.body.innerHTML.includes(token) && !document.body.innerHTML.includes(handoff), 'credentials in DOM');
    insist(localStorage.length === 0 && sessionStorage.length === 0 && !location.hash && !location.search, 'persistent credentials');
  };
  const change = (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event('change')); };
  const open = async id => {
    change('report-picker', id);
    await wait(() => $('report-view').textContent.includes(`Informe <img src=x> ${id}`), 'report missing: ' + id);
  };
  const request = name => requests.filter(([action]) => action === name).at(-1);
  async function beginEvidenceUpload() {
    deferred.set('evidenceUpload', true);
    const transfer = new DataTransfer();
    transfer.items.add(new File(['%PDF-test'], 'fixture.pdf', { type: 'application/pdf' }));
    $('upload-a').elements.file.files = transfer.files;
    submit('upload-a', { title: 'Carga de prueba' });
    await wait(() => deferred.get('evidenceUpload')?.lost, 'upload did not reach RPC');
  }
  const enablePendingEvidence = async () => {
    await beginEvidenceUpload();
    const { reportId, editionId, expectedRevision, operationId } = request('evidenceUpload')[1].command;
    deferred.get('evidenceUpload').lost();
    await wait(() => $('check-evidence-upload') && !$('workspace').hasAttribute('aria-busy'), 'lost response erased recovery');
    return { reportId, editionId, expectedRevision, operationId };
  };
  return { $, enter, open, begin, change, submit, request, requests, deferred, downloads, revoked, wait, insist, turn,
    beginEvidenceUpload, enablePendingEvidence, sameEdition: () => { sameEdition = true; },
    freezeOnly: () => { sameEdition = fixedOnly = true; },
    token, principal: id => { principal = id; }, evidenceLength: length => { evidenceLength = length; },
    evidenceResponse: data => { responses.evidenceDownload = () => data; },
    removeReportOnDecision() {
      responses.workflowTransition = () => { available = ['r2']; return {}; };
      const get = responses.workflowGet;
      responses.workflowGet = params => {
        if (!available.includes(params.reportId)) throw Error('must refresh visible reports after decision');
        return get(params);
      };
    }, setUrl: url => { authorizationUrl = url; }, advance: ms => { now += ms; } };
}

async function browserCase(body, input = null) {
  const html = readFileSync(join(profile, 'GmailIndex.html'), 'utf8');
  const client = readFileSync(join(profile, 'GmailClient.html'), 'utf8');
  const root = await mkdtemp(join(tmpdir(), 'siac41-chromium-'));
  const initial = `<script>const h = (${fixture})();</script>`;
  const check = `<script>window.addEventListener('load', () => (${body})(h, ${JSON.stringify(input)}).then(() => {
    document.documentElement.dataset.result = 'passed';
  }).catch(error => { document.documentElement.dataset.result = error.message; }));</script>`;
  try {
    const file = join(root, 'fixture.html');
    await writeFile(file, html.replace(/<\?!=\s*siacGmailIncludeClient_\(\);?\s*\?>/, () => initial + client + check));
    const { stdout } = await promisify(execFile)(process.env.SIAC4_CHROMIUM, [
      '--headless', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(root, 'profile')}`,
      '--virtual-time-budget=9000', '--dump-dom', pathToFileURL(file).href,
    ], { timeout: 30000 });
    assert.equal(/data-result="([^"]*)"/.exec(stdout)?.[1], 'passed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('Chromium: only exact Google OAuth link, memory-bound ticket and text-only capabilities UI', chromium, () => browserCase(async h => {
  const { $, insist, wait, change, request, submit } = h;
  for (const url of [
    'https://accounts.google.com.evil.invalid/o/oauth2/v2/auth',
    'https://accounts.google.com@evil.invalid/o/oauth2/v2/auth',
    'https://accounts.google.com/o/oauth2/v2/auth/extra',
    'https://accounts.google.com:444/o/oauth2/v2/auth',
    'http://accounts.google.com/o/oauth2/v2/auth',
    'https://accounts.google.com/other/../o/oauth2/v2/auth',
  ]) {
    h.setUrl(url);
    h.begin();
    await wait(() => !$('admission-form').querySelector('button').disabled, 'invalid link left app busy');
    insist(!$('google-oauth').hasAttribute('href') && $('handoff-form').hidden, 'unsafe OAuth link');
  }
  h.setUrl('https://accounts.google.com/o/oauth2/v2/auth?response_type=code');
  await h.enter();
  await h.open('r');
  insist(!$('workspace').querySelector('img,svg,i') && $('report-view').textContent.includes('Trabajo vivo'), 'DTO not escaped');
  submit('content-a', { content: 'Cambio piloto' });
  await wait(() => request('saveContent'), 'saveContent absent');
  const [, text, token] = request('saveContent');
  insist(text.expectedRevision === 7 && text.revision === 4 && text.sectionId === 'a' &&
    text.content === 'Cambio piloto' && text.editionId === 'draft' && token === h.token && !('email' in text), 'text write contract');
  await wait(() => $('materials-a'), 'materials form absent');
  submit('materials-a');
  await wait(() => request('saveMaterials'), 'saveMaterials absent');
  const replacement = request('saveMaterials')[1];
  insist(JSON.stringify(replacement.tables) === JSON.stringify([{ templateId: 't', rows: [['Fila permitida\nLínea siguiente']] }]),
    'materials sent unauthorized table or removed multiline cell');
  insist(JSON.stringify(replacement.origins) === '{"tables":[{"templateId":"t","rowIndices":[0]}],"references":[0]}',
    'materials did not preserve source rows and references');
  await wait(() => $('assign-a'), 'assign form absent');
  submit('assign-a');
  await wait(() => request('workflowAssign'), 'assign not sent');
  insist(request('workflowAssign')[1].assignees[0] === 'pid-author', 'assignment used email instead of principal ID');
  change('edition-picker', 'sent');
  await wait(() => $('report-view').textContent.includes('Envío fijo'), 'fixed edition absent');
  insist(!$('content-a') && !$('assign-a') && !!$('export-pdf'), 'frozen permissions');
  $('download-e-v').click();
  await wait(() => h.downloads.length === 1, 'download not delivered');
  const download = request('evidenceDownload')[1];
  insist(download.source === 'frozen' && download.editionId === 'sent' && download.versionId === 'v' && download.sectionId === 'a',
    'download not scoped to fixed edition and section');
  await h.open('r2');
  submit('activate-form', { reviewerId: 'pid-author' });
  await wait(() => request('workflowActivate'), 'activation absent');
  insist(request('workflowActivate')[1].reviewerId === 'pid-author', 'reviewer not a registry ID');
}));

test('Chromium: late view/bytes lose to navigation, revocation, logout or expiry', chromium, () => browserCase(async h => {
  const { $, insist, wait, change, request, deferred, downloads, revoked, turn } = h;
  await h.enter();
  await h.open('r');
  deferred.set('workflowReadEdition', true);
  change('edition-picker', 'sent');
  await wait(() => deferred.get('workflowReadEdition')?.send, 'fixed request missing');
  await h.open('r2');
  deferred.get('workflowReadEdition').send();
  await turn();
  insist(!$('report-view').textContent.includes('r/sent'), 'old edition repainted after navigation');
  await h.open('r');
  deferred.set('evidenceDownload', true);
  $('download-e-v').click();
  await wait(() => deferred.get('evidenceDownload')?.send, 'download not delayed');
  const late = deferred.get('evidenceDownload');
  await h.open('r2');
  late.send();
  await turn();
  insist(downloads.length === 0, 'bytes delivered after report change');
  await h.open('r');
  deferred.delete('evidenceDownload');
  $('download-e-v').click();
  await wait(() => downloads.length === 1, 'accepted bytes not delivered');
  deferred.set('list', true);
  $('refresh').click();
  await wait(() => deferred.get('list')?.fail, 'refresh missing');
  deferred.get('list').fail('UNAUTHENTICATED');
  await wait(() => $('workspace').hidden, 'revocation did not close');
  insist(!$('workspace').textContent.includes('Contenido') && $('report-picker').options.length <= 1 &&
    revoked.includes(downloads[0][0]), 'revocation did not clear DOM/object URL');
  deferred.delete('list');
  await h.enter();
  await h.open('r');
  deferred.set('evidenceDownload', true);
  $('download-e-v').click();
  $('logout').click();
  await wait(() => request('authLogout'), 'logout missing');
  deferred.get('evidenceDownload').send();
  await turn();
  insist(downloads.length === 1 && $('workspace').hidden, 'logout delivered late bytes');
  await h.enter();
  await h.open('r');
  deferred.set('evidenceDownload', true);
  $('download-e-v').click();
  h.advance(91000);
  document.dispatchEvent(new Event('visibilitychange'));
  deferred.get('evidenceDownload').send();
  await wait(() => $('workspace').hidden, 'expiry did not clear workspace');
  insist(downloads.length === 1 && !$('workspace').textContent.includes('Contenido'), 'expiry delivered data');
}));

test('Chromium: confirmed forms use server IDs for padrón, creation, upload and fixed-edition decisions', chromium, () => browserCase(async h => {
  const { $, insist, wait, change, request, submit } = h;
  await h.enter();
  submit('preregister-form', { email: 'fixture@gmail.com' });
  await wait(() => request('registryMutate')?.[1]?.action === 'preregister', 'preregistration missing');
  insist(request('registryMutate')[1].email === 'fixture@gmail.com', 'wrong preregistration');
  await wait(() => $('setup').querySelector('select[name="action"]'), 'roster missing');
  const rosterAct = action => {
    const selector = $('setup').querySelector('select[name="action"]');
    selector.value = action;
    selector.form.elements.confirm.checked = true;
    selector.form.requestSubmit();
  };
  rosterAct('issueAdmission');
  await wait(() => $('setup').querySelector('.secret'), 'fresh code not presented to administrator');
  insist(request('registryMutate')[1].principalId === 'pid-author', 'admission selected by email');
  await wait(() => !$('workspace').hasAttribute('aria-busy'), 'issue still busy');
  rosterAct('bind');
  await wait(() => request('registryMutate')?.[1]?.action === 'bind', 'bind missing');
  insist(request('registryMutate')[1].sub === 'sub-pendiente', 'bind missed observed identity');
  await wait(() => !$('workspace').hasAttribute('aria-busy'), 'bind still busy');
  insist(!$('setup').querySelector('.secret'), 'old code present after further registry action');
  const grant = $('setup').querySelector('[name="confirmGrants"]').form;
  [...grant.querySelectorAll('button')].find(btn => btn.textContent === 'Agregar permiso').click();
  grant.elements.role.value = 'reader';
  grant.elements.programId.value = 'p';
  grant.elements.reportId.value = 'r';
  grant.elements.sectionId.value = 'a';
  grant.elements.confirmGrants.checked = true;
  grant.requestSubmit();
  await wait(() => request('registryMutate')?.[1]?.action === 'setGrants', 'grant missing');
  insist(JSON.stringify(request('registryMutate')[1].grants) === '[{"role":"reader","programId":"p","reportId":"r","sectionId":"a"}]',
    'grant not scoped to real parent IDs');
  await wait(() => !$('workspace').hasAttribute('aria-busy'), 'grant still busy');
  rosterAct('revoke');
  await wait(() => request('registryMutate')?.[1]?.action === 'revoke', 'revoke missing');
  await wait(() => !$('workspace').hasAttribute('aria-busy'), 'revoke still busy');
  submit('create-program', { name: 'Programa nuevo' });
  await wait(() => request('createProgram'), 'createProgram missing');
  await wait(() => $('create-report') && !$('workspace').hasAttribute('aria-busy'), 'createProgram still busy');
  submit('create-report', { programId: 'p', macrostructureId: 'm', title: 'Informe creado', period: '2026-2', reportYear: '2026' });
  await wait(() => $('activate-form') && !$('workspace').hasAttribute('aria-busy'), 'new report not presented');
  insist(request('createReport')[1].reportYear === 2026 && request('createReport')[1].macrostructureId === 'm', 'wrong creation DTO');
  await h.open('r');
  const form = $('upload-a');
  const transfer = new DataTransfer();
  transfer.items.add(new File(['%PDF-synthetic'], 'fixture.pdf', { type: 'application/pdf' }));
  form.elements.file.files = transfer.files;
  submit('upload-a', { title: 'Evidencia piloto' });
  await wait(() => request('evidenceUpload'), 'upload missing');
  const upload = request('evidenceUpload')[1];
  insist(upload.base64 === btoa('%PDF-synthetic') && upload.command.sectionIds[0] === 'a' &&
    upload.command.editionId === 'draft' && !upload.command.actor, 'wrong evidence command');
  await wait(() => $('edition-picker').options.length > 1 && !$('workspace').hasAttribute('aria-busy'), 'upload still busy');
  change('edition-picker', 'sent');
  await wait(() => $('export-pdf'), 'export missing for permitted fixed edition');
  $('export-pdf').click();
  await wait(() => h.downloads.length === 1, 'export not delivered');
  insist(request('exportDocument')[1].editionId === 'sent', 'export not pinned');
  h.removeReportOnDecision();
  submit('transition-form', { transition: 'return', observation: 'Observación de piloto' });
  await wait(() => request('workflowTransition'), 'transition missing');
  await wait(() => $('status').textContent.includes('confirmada'), 'transition did not refresh accessible reports');
  const decision = request('workflowTransition')[1];
  insist(decision.editionId === 'sent' && decision.observation === 'Observación de piloto' &&
    !$('workspace').hidden && !$('report-view').textContent.includes('Contenido') &&
    ![...$('report-picker').options].some(option => option.value === 'r'), 'UI retained withdrawn report after decision');
}));

test('Chromium: uncertain evidence keeps only the exact receipt query in the same scope and session', chromium, () => browserCase(async h => {
  const { $, insist, wait, change, request, requests, deferred } = h;
  await h.enter();
  await h.open('r');
  const upload = await h.enablePendingEvidence();
  insist($('upload-a').querySelector('fieldset').disabled, 'uncertain upload can be repeated');
  deferred.set('evidenceOperationStatus', true);
  $('check-evidence-upload').click();
  await wait(() => deferred.get('evidenceOperationStatus')?.fail, 'missing exact lookup');
  const key = request('evidenceOperationStatus')[1];
  insist(Object.keys(key).sort().join(',') === 'editionId,expectedRevision,operationId,reportId' &&
    Object.keys(key).every(name => key[name] === upload[name]), 'receipt lookup widened or changed the tuple');
  deferred.get('evidenceOperationStatus').fail('NOT_FOUND');
  await wait(() => $('status').textContent.includes('no demuestra'), 'NOT_FOUND was not presented as uncertain');
  insist(!$('workspace').hidden && $('upload-a').querySelector('fieldset').disabled &&
    requests.filter(([action]) => action === 'evidenceUpload').length === 1, 'unknown receipt allowed another upload');
  change('edition-picker', 'sent');
  await wait(() => $('report-view').textContent.includes('Envío fijo'), 'wrong edition not opened');
  insist(!$('check-evidence-upload'), 'pending receipt spilled into a different edition');
  await h.open('r2');
  insist(!$('check-evidence-upload'), 'pending receipt spilled into a different report');
  await h.open('r');
  await wait(() => $('check-evidence-upload'), 'pending receipt did not survive returning to exact scope');
  deferred.delete('evidenceOperationStatus');
  $('check-evidence-upload').click();
  await wait(() => !$('check-evidence-upload') && $('upload-a') && !$('upload-a').querySelector('fieldset').disabled,
    'confirmed receipt did not unblock the form');
  insist(requests.filter(([action]) => action === 'evidenceUpload').length === 1, 'status lookup repeated upload');
  await h.beginEvidenceUpload();
  deferred.get('evidenceUpload').fail('EVIDENCE_COMMIT_UNCERTAIN');
  await wait(() => $('check-evidence-upload') && !$('workspace').hasAttribute('aria-busy'), 'server ambiguity did not retain tuple');
  $('logout').click();
  h.principal('another-person');
  await h.enter();
  await h.open('r');
  insist(!$('check-evidence-upload') && !$('upload-a').querySelector('fieldset').disabled && !document.body.innerHTML.includes(upload.operationId),
    'another principal inherited an old pending tuple');
  await h.beginEvidenceUpload();
  deferred.get('evidenceUpload').succeedAs({ operationId: upload.operationId });
  await wait(() => $('status').textContent.includes('no demuestra'), 'unrelated acknowledgement was treated as commit');
  insist($('upload-a').querySelector('fieldset').disabled, 'unrelated acknowledgement allowed a retry');
  deferred.set('evidenceOperationStatus', true);
  $('check-evidence-upload').click();
  await wait(() => deferred.get('evidenceOperationStatus')?.fail, 'revocation check did not reach server');
  deferred.get('evidenceOperationStatus').fail('UNAUTHENTICATED');
  await wait(() => $('workspace').hidden, 'revocation did not clear recovery panel');
  await h.enter();
  await h.open('r');
  insist(!$('check-evidence-upload'), 'revoked session left a pending tuple');
}));

for (const action of ['list', 'workflowGet']) {
  test(`Chromium: a BUSY ${action} access probe clears unverified data but keeps the exact pending receipt`, chromium,
    () => browserCase(async (h, action) => {
      // Identify the held probe by the exact request sent during focus.
      const { $, insist, wait, request, requests, deferred, downloads, revoked } = h;
      await h.enter();
      await h.open('r');
      const tuple = await h.enablePendingEvidence();
      $('download-e-v').click();
      await wait(() => downloads.length === 1, 'valid download missing before BUSY');
      deferred.set(action, true);
      window.dispatchEvent(new Event('focus'));
      await wait(() => deferred.get(action)?.fail, 'focus did not trigger access probe');
      if (action === 'workflowGet') insist(request(action)[1].editionId === 'draft', 'not the exact report probe');
      deferred.get(action).fail('BUSY');
      await wait(() => !$('report-heading'), 'unverified report stayed visible');
      insist(!$('workspace').hidden, 'BUSY closed the session');
      insist(!$('download-e-v') && revoked.includes(downloads[0][0]), 'BUSY left binary controls or URLs');
      insist((action === 'list') === ($('setup').childElementCount === 0), 'BUSY cleared the wrong scope');
      deferred.delete(action);
      $('refresh').click();
      await wait(() => $('report-picker').options.length > 1, 'refresh did not revalidate the report list');
      await h.open('r');
      await wait(() => $('check-evidence-upload'), 'refresh lost the pending receipt');
      insist($('upload-a').querySelector('fieldset').disabled, 'BUSY allowed another upload');
      $('check-evidence-upload').click();
      await wait(() => request('evidenceOperationStatus'), 'pending receipt lookup not sent');
      const key = request('evidenceOperationStatus')[1];
      insist(Object.keys(key).sort().join(',') === 'editionId,expectedRevision,operationId,reportId' &&
        Object.keys(key).every(name => key[name] === tuple[name]), 'BUSY changed the receipt query');
      await wait(() => !$('check-evidence-upload') && $('upload-a'), 'confirmed lookup did not restore controls');
      insist(requests.filter(([name]) => name === 'evidenceUpload').length === 1 &&
        requests.filter(([name]) => name === 'authRedeem').length === 1, 'BUSY resent a write or restarted login');
    }, action));
}

test('Chromium: pending receipt distinguishes live from frozen even for the same edition ID', chromium, () => browserCase(async h => {
  const { $, insist, wait, change, request, requests, deferred } = h;
  h.sameEdition();
  await h.enter();
  await h.open('r');
  const tuple = await h.enablePendingEvidence();
  change('edition-picker', tuple.editionId);
  await wait(() => $('report-view').textContent.includes('Envío fijo'), 'same edition did not open as frozen');
  insist(request('workflowReadEdition')[1].editionId === tuple.editionId, 'frozen and live test edition IDs differ');
  insist(!$('check-evidence-upload') && !$('upload-a'), 'a frozen view exposed the live recovery panel or upload');
  change('edition-picker', '');
  await wait(() => $('check-evidence-upload') && $('report-view').textContent.includes('Trabajo vivo'), 'live receipt was lost');
  deferred.set('evidenceOperationStatus', true);
  $('check-evidence-upload').click();
  await wait(() => deferred.get('evidenceOperationStatus')?.fail, 'live exact receipt lookup missing');
  const key = request('evidenceOperationStatus')[1];
  insist(Object.keys(key).sort().join(',') === 'editionId,expectedRevision,operationId,reportId' &&
    Object.keys(key).every(field => key[field] === tuple[field]), 'local source leaked into the RPC query');
  deferred.get('evidenceOperationStatus').fail('NOT_FOUND');
  await wait(() => $('status').textContent.includes('no demuestra'), 'lookup did not retain ambiguity');
  h.freezeOnly();
  $('refresh').click();
  await wait(() => $('report-view').textContent.includes('Envío fijo'), 'refresh did not select the remaining frozen view');
  insist(!$('check-evidence-upload') && !$('upload-a') &&
    requests.filter(([name]) => name === 'evidenceUpload').length === 1, 'frozen-only report allowed upload or scope spill');
}));

test('Chromium: binary downloads reject non-canonical bytes, inconsistent length and unrelated MIME or filename', chromium, () => browserCase(async h => {
  const { $, insist, wait } = h;
  await h.enter();
  await h.open('r');
  for (const data of [
    { base64: 'AQID', filename: 'evidencia.xlsx' },
    { base64: 'AQID', byteLength: 4 },
    { base64: 'AQID', mimeType: 'image/png' },
    { base64: 'AQI', byteLength: 2 },
  ]) {
    h.evidenceResponse({ base64: 'AQID', byteLength: 3, mimeType: 'application/pdf', filename: 'evidencia.pdf', ...data });
    $('download-e-v').click();
    await wait(() => $('status').textContent !== 'Preparando descarga de custodia privada…', 'invalid download never settled');
    insist(h.downloads.length === 0, 'bytes delivered for inconsistent binary');
  }
  h.evidenceResponse({ base64: 'AQID', byteLength: 3, mimeType: 'application/pdf', filename: 'evidencia.pdf' });
  $('download-e-v').click();
  await wait(() => h.downloads.length === 1, 'valid bytes were not delivered');
  h.evidenceLength(2);
  await h.open('r');
  h.evidenceResponse({ base64: 'AQJ=', byteLength: 2, mimeType: 'application/pdf', filename: 'evidencia.pdf' });
  $('download-e-v').click();
  await wait(() => $('status').textContent !== 'Preparando descarga de custodia privada…', 'noncanonical padding never settled');
  insist(h.downloads.length === 1, 'noncanonical padding bits were accepted');
  h.evidenceResponse({ base64: 'AQI=', byteLength: 2, mimeType: 'application/pdf', filename: 'evidencia.pdf' });
  $('download-e-v').click();
  await wait(() => h.downloads.length === 2, 'canonical padding was incorrectly refused');
}));
