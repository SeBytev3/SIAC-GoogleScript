'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');
const vm = require('node:vm');

const read = name => readFileSync(join(__dirname, '..', 'src', name), 'utf8');
const client = vm.runInNewContext(`${read('Client.html').replace(/^<script>\s*|\s*<\/script>\s*$/g, '')}\nSiacClient`);
const json = value => JSON.parse(JSON.stringify(value));
const active = { active: true, editionId: 'e1', revision: 12, state: 'Devuelto', editable: true,
  reviewerEmail: 'revisor@example.test', transitions: ['submit'], canAssign: false, canExport: false };

test('solo loopback sin puente GAS usa SIAC3 y ofrece la identidad sintética del revisor', () => {
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) assert.equal(client.isDemo({ location: { hostname, protocol: 'http:' } }), true);
  assert.equal(client.isDemo({ location: { hostname: 'localhost.example.test', protocol: 'https:' } }), false);
  assert.equal(client.isDemo({ location: { hostname: 'localhost', protocol: 'http:' }, google: { script: { run: {} } } }), false);
  const html = read('Index.html');
  assert.match(html, /<option value="revisor@example\.test">Revisor de prueba<\/option>/);
  assert.deepEqual([...html.matchAll(/include_\('([^']+)'\)/g)].map(match => match[1]), ['Styles', 'Client']);
});

test('arma revisión de edición y sección sin agregar campos nuevos al guardado legado', () => {
  const section = { sectionId: 's1', revision: 3, content: 'Texto' };
  assert.deepEqual(json(client.workflowCommand(active, 'r1', section)), {
    reportId: 'r1', editionId: 'e1', expectedRevision: 12, sectionId: 's1', revision: 3, content: 'Texto',
  });
  assert.deepEqual(json(client.workflowCommand(null, 'r1', section)), { reportId: 'r1', ...section });
});

test('reusa UUID únicamente para solicitud incierta con mismo actor, revisión y datos', async () => {
  let index = 0;
  const write = client.workflowWriter(() => `op-${++index}`);
  const seen = [];
  const payload = { reportId: 'r1', editionId: 'e1', expectedRevision: 12, sectionId: 's1', revision: 3, content: 'Texto' };
  const attempt = async request => {
    seen.push(request.operationId);
    if (seen.length === 1) throw Error('sin respuesta');
    if (seen.length === 2) throw Object.assign(Error('revisión desactualizada'), { code: 'CONFLICT' });
    return { operationId: request.operationId, sectionRevision: 4 };
  };
  await assert.rejects(write('actor-a', 'saveContent', payload, attempt), /sin respuesta/);
  await assert.rejects(write('actor-a', 'saveContent', { ...payload }, attempt), { code: 'CONFLICT' });
  await write('actor-a', 'saveContent', payload, attempt);
  await write('actor-b', 'saveContent', payload, attempt);
  assert.deepEqual(seen, ['op-1', 'op-1', 'op-2', 'op-3']);
});

test('al recargar el guardado de texto, conserva solo los campos de tabla modificados por ID', () => {
  const state = {
    baselineText: 'Anterior', text: 'Nuevo',
    baseline: { tables: ['antes A', 'antes B'], references: 'guardadas' },
    materials: { tables: ['editar A', 'antes B'], references: '' },
    templates: [{ id: 'a' }, { id: 'b' }],
  };
  assert.deepEqual(json(client.editorOverlay(state, 'text')), { tables: [['a', 'editar A']], references: '' });
  assert.deepEqual(json(client.editorOverlay(state, 'materials')), { text: 'Nuevo', tables: [] });
});

test('el revisor abre el identificador del snapshot enviado y nunca la edición de trabajo viva', () => {
  const review = { ...active, state: 'Enviado', editable: false, transitions: ['return', 'validate'],
    editions: [{ editionId: 'e0', state: 'Devuelto', submittedAt: '2026-11-19' }, { editionId: 'e1', state: 'Enviado', submittedAt: '2026-11-20' }] };
  const reviewer = { email: 'revisor@example.test' };
  assert.deepEqual(json(client.editionView(review, reviewer, 'e0')), { showLive: false, snapshotId: 'e0', editionId: 'e0' });
  assert.deepEqual(json(client.editionView(review, reviewer, 'e1')), { showLive: false, snapshotId: 'e1', editionId: 'e1' });
  assert.deepEqual(json(client.editionView(review, { email: 'responsable@example.test' }, 'e0')), { showLive: false, snapshotId: null, editionId: 'e0' });
  assert.deepEqual(json(client.editionView({ ...review, editions: [] }, reviewer)), { showLive: false, snapshotId: null, editionId: 'e1' });
  assert.deepEqual(json(client.editionView(review, { role: 'coordinator', email: 'coordinacion@example.test' }, 'e1')), { showLive: false, snapshotId: 'e1', editionId: 'e1' });
});

test('el transporte binario usa UTF-8 base64url, cuerpo crudo y descarga mediada por edición e identidad', async () => {
  const seen = [];
  const current = () => 'revisor@example.test';
  const file = new File([Uint8Array.of(2, 7, 9)], 'Anexo á.pdf', { type: 'application/pdf' });
  const evidence = client.createEvidenceClient({
    location: { hostname: 'localhost', protocol: 'http:' }, TextEncoder, btoa, crypto: webcrypto,
    async fetch(url, request) {
      seen.push({ url, request });
      return url.endsWith('/upload') ? { json: async () => ({ ok: true, data: { operationId: 'op-1' } }) } :
        new Response(file, { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''Anexo%20%C3%A1.pdf" } });
    },
  }, current);
  const payload = { ...client.workflowCommand(active, 'r1', {
    title: 'Evaluación á', sectionIds: ['s1', 's2'], metadata: { origin: 'Síntesis' },
  }), operationId: 'op-1' };
  assert.equal((await evidence.upload(file, payload)).operationId, 'op-1');
  const [{ url, request }] = seen;
  assert.equal(url, '/api/evidence/upload');
  assert.equal(request.method, 'POST');
  assert.equal(request.body, file);
  assert.equal(request.headers['Content-Type'], 'application/pdf');
  assert.match(request.headers['X-SIAC-Evidence'], /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(request.headers['X-SIAC-Evidence'], 'base64url').toString('utf8')),
    { ...payload, fileName: 'Anexo á.pdf' });
  const query = { reportId: 'r1', evidenceId: 'ev', versionId: 'v', editionId: 'e0' };
  const downloaded = await evidence.download(query);
  assert.deepEqual(seen.map(row => row.request.headers['X-SIAC-Demo-Actor']), [current(), current()]);
  assert.equal(seen[1].url, '/api/evidence/download');
  assert.deepEqual(JSON.parse(seen[1].request.body), query);
  assert.equal(downloaded.filename, 'Anexo á.pdf');
  assert.deepEqual([...new Uint8Array(await downloaded.blob.arrayBuffer())], [2, 7, 9]);
});

const uploadActor = 'responsable@example.test';
const uploadCommand = { reportId: 'r1', editionId: 'e1', expectedRevision: 12, title: 'Anexo A',
  sectionIds: ['s1'], evidenceId: 'ev1', metadata: { origin: 'Origen inicial' } };
const uploadStatusKey = { reportId: 'r1', operationId: 'op-1', editionId: 'e1', expectedRevision: 12 };
const uploadFile = new File(['bytes originales'], 'anexo.pdf', { type: 'application/pdf' });
const apiError = code => Object.assign(new Error(code), { code });
const refreshAccess = (workflow = active, writableSectionIds = ['s1']) => async () => ({ workflow, writableSectionIds });

function uploadHarness({ upload, status }) {
  let issued = 0;
  const records = new Map();
  const storage = { getItem: key => records.get(key), setItem: (key, value) => records.set(key, value) };
  return { reopen: () => client.createUploadRecovery({ uuid: () => `op-${++issued}`, storage, crypto: webcrypto, upload, status }),
    issued: () => issued };
}

test('tras actualizar y cambiar de identidad, se consulta el UUID original incluso sin acceso al informe', async () => {
  const queried = [];
  const h = uploadHarness({
    upload: async () => { throw Error('acuse perdido'); },
    status: async (query, actor) => {
      queried.push({ query, actor });
      return { committed: true, storageId: 'privada', versionId: 'no-devuelta' };
    },
  });
  await assert.rejects(h.reopen().start(uploadActor, uploadCommand, uploadFile), /acuse perdido/);
  const reloaded = h.reopen();
  assert.equal(reloaded.pending('otra@example.test').length, 0);
  assert.equal(await reloaded.check('otra@example.test', 'r1'), null);
  assert.equal(await reloaded.check(uploadActor, 'r2'), null);
  assert.deepEqual(json(await reloaded.check(uploadActor, 'r1')), { committed: true });
  assert.deepEqual(json(queried), [{ query: uploadStatusKey, actor: uploadActor }]);
  assert.equal(reloaded.pending(uploadActor).length, 0);
  assert.equal(h.issued(), 1);
});

test('NOT_FOUND no descarta una carga ambigua ni autoriza otra al cambiar la revisión', async () => {
  const queried = [];
  let writes = 0;
  const h = uploadHarness({
    upload: async () => { writes++; throw apiError('EVIDENCE_COMMIT_UNCERTAIN'); },
    status: async query => { queried.push(query); throw apiError('NOT_FOUND'); },
  });
  const recovery = h.reopen();
  await assert.rejects(recovery.start(uploadActor, uploadCommand, uploadFile), { code: 'EVIDENCE_COMMIT_UNCERTAIN' });
  assert.equal(await recovery.check(uploadActor, 'r1'), null);
  await assert.rejects(recovery.retry(uploadActor, 'r1', refreshAccess({ ...active, revision: 13 })), { code: 'PENDING_UPLOAD' });
  await assert.rejects(recovery.start(uploadActor, { ...uploadCommand, expectedRevision: 13 }, uploadFile), { code: 'PENDING_UPLOAD' });
  assert.deepEqual(json(queried), [uploadStatusKey, uploadStatusKey]);
  assert.equal(recovery.pending(uploadActor).length, 1);
  assert.equal(writes, 1);
  assert.equal(h.issued(), 1);
});

test('un acuse de expiración libera la carga sin reenviar ni tratarla como confirmada', async () => {
  const writes = [];
  const h = uploadHarness({
    upload: async (_, command) => {
      writes.push(command.operationId);
      if (writes.length === 1) throw Error('acuse perdido');
      return { operationId: command.operationId };
    },
    status: async query => {
      assert.deepEqual(json(query), uploadStatusKey);
      return { committed: false, expired: true };
    },
  });
  await assert.rejects(h.reopen().start(uploadActor, uploadCommand, uploadFile), /acuse perdido/);
  const recovery = h.reopen();
  assert.deepEqual(json(await recovery.retry(uploadActor, 'r1', async () => {
    assert.fail('La expiración resuelve la consulta sin llegar al reenvío');
  })), { committed: false, expired: true });
  assert.deepEqual(writes, ['op-1']);
  const reloaded = h.reopen();
  assert.equal(reloaded.has(uploadActor, 'r1'), false);
  await reloaded.start(uploadActor, { ...uploadCommand, expectedRevision: 13 }, uploadFile);
  assert.deepEqual(writes, ['op-1', 'op-2']);
});

test('solo el reintento explícito autorizado reenvía exactamente el comando y bytes iniciales', async () => {
  const requests = [];
  const h = uploadHarness({
    upload: async (file, command) => {
      requests.push({ file, command });
      if (requests.length === 1) throw Error('acuse perdido');
      return { operationId: 'op-1', revision: 13 };
    },
    status: async () => { throw apiError('NOT_FOUND'); },
  });
  await assert.rejects(h.reopen().start(uploadActor, uploadCommand, uploadFile), /acuse perdido/);
  const recovery = h.reopen();
  await assert.rejects(recovery.retry(uploadActor, 'r1', refreshAccess(active, []), uploadFile), { code: 'PENDING_UPLOAD' });
  assert.equal(requests.length, 1);
  await assert.rejects(recovery.retry(uploadActor, 'r1', refreshAccess(),
    new File(['bytes distintos'], 'anexo.pdf', { type: 'application/pdf' })), { code: 'INVALID_INPUT' });
  assert.equal(requests.length, 1);
  await recovery.retry(uploadActor, 'r1', refreshAccess(), uploadFile);
  assert.deepEqual(json(requests.map(item => item.command)), [uploadCommand, uploadCommand].map(command => ({ ...command, operationId: 'op-1' })));
  assert.equal(await requests[1].file.text(), 'bytes originales');
  assert.equal(recovery.pending(uploadActor).length, 0);
});

test('un acuse recuperado impide volver a enviar bytes, aunque el servidor no revele la evidencia', async () => {
  let uploads = 0;
  const h = uploadHarness({
    upload: async () => { uploads++; throw Error('acuse perdido'); },
    status: async () => ({ committed: true }),
  });
  const recovery = h.reopen();
  await assert.rejects(recovery.start(uploadActor, uploadCommand, uploadFile), /acuse perdido/);
  const result = await recovery.retry(uploadActor, 'r1', async () => {
    assert.fail('El acuse mínimo no requiere consultar ni restaurar el acceso al archivo');
  });
  assert.deepEqual(json(result), { committed: true });
  assert.equal(uploads, 1);
});

test('un error definitivo de un reintento no invalida retroactivamente la primera respuesta ambigua', async () => {
  let requests = 0;
  let visible = false;
  const h = uploadHarness({
    upload: async () => { if (++requests === 1) throw Error('acuse perdido'); throw apiError('CONFLICT'); },
    status: async () => { if (!visible) throw apiError('NOT_FOUND'); return { committed: true }; },
  });
  const recovery = h.reopen();
  await assert.rejects(recovery.start(uploadActor, uploadCommand, uploadFile), /acuse perdido/);
  await assert.rejects(recovery.retry(uploadActor, 'r1', refreshAccess()), { code: 'CONFLICT' });
  assert.equal(recovery.pending(uploadActor).length, 1);
  visible = true;
  assert.deepEqual(json(await recovery.check(uploadActor, 'r1')), { committed: true });
  assert.equal(requests, 2);
  assert.equal(h.issued(), 1);
});

test('la activación usa únicamente las identidades candidatas del flujo inactivo', () => {
  assert.deepEqual(json(client.workflowReviewerChoices({ active: false, canActivate: true,
    reviewerCandidates: ['elegible@example.test'] })), [{ value: 'elegible@example.test', label: 'elegible@example.test' }]);
  assert.deepEqual(json(client.workflowReviewerChoices({ active: false, canActivate: true })), []);
});

test('vincular una versión vigente no ofrece destinos ocupados y emite solo los campos admitidos', () => {
  const version = { versionId: 'v1', currentSectionIds: ['s1'], storageId: 'privada-v' };
  const item = { evidenceId: 'ev1', storageId: 'privada', versions: [version, { versionId: 'v2', currentSectionIds: ['s2'] }] };
  const targetIds = client.evidenceAttachmentTargets(item, version, ['s1', 's2', 's3', 's4']);
  assert.deepEqual(json(targetIds), ['s3', 's4']);
  assert.deepEqual(json(client.evidenceAttachmentCommand(active, 'r1', item, version, ['s4', 's3'], targetIds)), {
    reportId: 'r1', editionId: 'e1', expectedRevision: 12, evidenceId: 'ev1', versionId: 'v1', sectionIds: ['s3', 's4'],
  });
  assert.throws(() => client.evidenceAttachmentCommand(active, 'r1', item, version, ['s2'], targetIds), { code: 'INVALID_INPUT' });
  assert.throws(() => client.evidenceAttachmentCommand(active, 'r1', item, version, ['s3', 's3'], targetIds), { code: 'INVALID_INPUT' });
  assert.deepEqual(json(client.evidenceAttachmentTargets(item, { ...version, currentSectionIds: [] }, ['s3'])), []);
});

test('el TXT usa solo el modelo de la edición y omite URL y custodia de anexos', () => {
  const text = client.editionText({ title: 'Informe congelado', notice: 'SOLO PILOTO — NO INSTITUCIONAL',
    status: 'SOLO PILOTO — NO INSTITUCIONAL · Consolidado', editionId: 'e0', editionState: 'Consolidado',
    sections: [{ id: 's1', heading: '1. Evidencias', content: 'Instantánea', incomplete: true, references: [
      { title: 'Referencia anterior', url: 'https://privado.example.test/' },
    ], evidenceReferences: [{ evidenceId: 'ev', versionId: 'v1' }], tables: [] }],
    evidenceIndex: [{ evidenceId: 'ev', versionId: 'v1', title: 'Prueba histórica', sectionIds: ['s1'],
      storageId: 'custodia-privada', url: 'https://privado.example.test/' }],
  });
  assert.match(text, /NO INSTITUCIONAL · Consolidado/);
  assert.match(text, /Edición: e0/);
  assert.match(text, /Pendientes: 1 sección/);
  assert.match(text, /1\. Evidencias[\s\S]+Instantánea[\s\S]+Prueba histórica \(versión v1\)/);
  assert.match(text, /Índice de anexos[\s\S]+Prueba histórica \(versión v1\) — 1\. Evidencias/);
  assert.doesNotMatch(text, /privado/);
});
