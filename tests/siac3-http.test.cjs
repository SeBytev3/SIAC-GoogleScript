'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createDemoServer } = require('../scripts/dev.cjs');

const author = 'responsable@example.test';
const reviewer = 'revisor@example.test';
const other = 'colaborador@example.test';
const catalog = [{ id: 'example', title: 'Macroestructura ficticia', nodes: [
  { id: 'a', parentId: null, title: 'Sección A', kind: 'section' },
  { id: 'b', parentId: null, title: 'Sección B', kind: 'section' }
] }];
const pdf = Buffer.from('%PDF-1.4\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n');
const nextPdf = Buffer.from('%PDF-1.5\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n');
const encode = metadata => Buffer.from(JSON.stringify(metadata), 'utf8').toString('base64url');
const operation = () => randomUUID();

function ok(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function fails(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, code);
}

async function start(t, options = {}) {
  const server = createDemoServer({ catalog, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close(error => error ? reject(error) : resolve());
  });
  t.after(stop);

  function post(path, body, contentType, email, headers = {}) {
    return fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': contentType, ...(email ? { 'X-SIAC-Demo-Actor': email } : {}), ...headers },
      body
    });
  }
  async function rpc(action, payload, email) {
    const result = await post('/api', JSON.stringify({ action, payload }), 'application/json', email);
    assert.equal(result.status, 200);
    return result.json();
  }
  const call = async (...args) => ok(await rpc(...args));
  const upload = (metadata, bytes = pdf, email = author, type = 'application/pdf', headers) =>
    post('/api/evidence/upload', bytes, type, email, { 'X-SIAC-Evidence': encode(metadata), ...headers });
  const download = (ids, email = author, headers) =>
    post('/api/evidence/download', JSON.stringify(ids), 'application/json', email, headers);
  const reconcile = (email, payload = {}) => rpc('evidenceReconcile', payload, email);
  return { server, origin, stop, post, rpc, call, upload, download, reconcile };
}

async function fixture(t, options) {
  const app = await start(t, options);
  const { id: programId } = await app.call('createProgram', { name: 'Programa sintético de transporte' });
  const newReport = () => app.call('createReport', {
    programId, macrostructureId: 'example', title: 'Informe sintético', period: '2026-2', reportYear: 2026
  });
  const { id: reportId } = await newReport();
  const { editionId } = await app.call('workflowActivate', { reportId, reviewerEmail: reviewer, operationId: operation() });
  async function command() {
    const view = await app.call('workflowGet', { reportId });
    return { reportId, editionId: view.editionId, expectedRevision: view.revision, operationId: operation() };
  }
  async function assign(sectionId, assignees) {
    return app.call('workflowAssign', { ...await command(), sectionId, assignees });
  }
  await assign('a', [author]);
  await assign('b', [other]);
  async function metadata(extra = {}) {
    return { ...await command(), title: 'Acta de revisión 🔹', fileName: 'acta.pdf', sectionIds: ['a'], ...extra };
  }
  return { ...app, reportId, editionId, newReport, command, assign, metadata };
}

function identifiers({ reportId, evidenceId, versionId }) {
  return { reportId, evidenceId, versionId };
}

async function uploadOk(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return ok(body);
}

async function errorResponse(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  fails(body, code);
  assert.doesNotMatch(JSON.stringify(body), /storageId|\.sqlite|\.blob|sha256/i);
}

test('carga y reemplaza bytes, con acuse idempotente y descarga privada por versión', async t => {
  const f = await fixture(t);
  const metadata = await f.metadata({ metadata: { code: 'ACT-4', origin: 'Comité sintético' } });
  const first = await uploadOk(await f.upload(metadata));
  assert.equal(first.revision, metadata.expectedRevision + 1);
  assert.deepEqual(Object.keys(first).sort(),
    ['editionId', 'evidenceId', 'operationId', 'reportId', 'revision', 'state', 'versionId']);
  assert.deepEqual(await uploadOk(await f.upload(metadata, pdf, 'RESPONSABLE@EXAMPLE.TEST')), first);
  await errorResponse(await f.upload(metadata, nextPdf), 409, 'CONFLICT');
  const replacement = await f.metadata({ evidenceId: first.evidenceId });
  const second = await uploadOk(await f.upload(replacement, nextPdf));
  assert.equal(second.evidenceId, first.evidenceId);
  assert.notEqual(second.versionId, first.versionId);

  for (const [version, bytes] of [[first, pdf], [second, nextPdf]]) {
    const download = await f.download(identifiers(version), reviewer);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    assert.equal(download.headers.get('content-disposition'), 'attachment; filename="evidencia-Acta-de-revision.pdf"');
    assert.equal(download.headers.get('cache-control'), 'no-store');
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  }
  const listed = await f.call('evidenceList', { reportId: f.reportId }, author);
  assert.equal(listed.items[0].versions[1].metadata.code, 'ACT-4');
  assert.doesNotMatch(JSON.stringify(listed), /storageId|sha256|\.blob/);
  const cross = await f.newReport();
  await errorResponse(await f.download(identifiers({ ...first, reportId: cross.id }), reviewer), 404, 'NOT_FOUND');
  await errorResponse(await f.download(identifiers(first), other), 404, 'NOT_FOUND');
  assert.equal((await fetch(`${f.origin}/custody/${first.versionId}.blob`)).status, 404);
  assert.deepEqual(ok(await f.reconcile()),
    { confirmed: 2, missing: 0, corrupt: 0, orphans: 0, staging: 0, unexpected: 0 });
  fails(await f.reconcile(reviewer), 'FORBIDDEN');
  for (const action of ['evidenceBlob', 'siacEvidenceResolve_', 'siacEvidenceCommit_', 'siacEvidenceInventory_']) {
    fails(await f.rpc(action, identifiers(first)), 'INVALID_ACTION');
  }
});

test('preadmite con identidad y revisión antes de 100 Continue o leer bytes', async t => {
  const f = await fixture(t);
  const good = await f.metadata();
  for (const [metadata, email, status, code] of [
    [good, other, 404, 'NOT_FOUND'],
    [{ ...good, expectedRevision: 0 }, author, 409, 'CONFLICT'],
  ]) {
    let continued = false;
    const [actual, result] = await new Promise((resolve, reject) => {
      const req = http.request(f.origin + '/api/evidence/upload', {
        method: 'POST', headers: {
          Expect: '100-continue', 'Content-Length': pdf.length, 'Content-Type': 'application/pdf',
          'X-SIAC-Evidence': encode(metadata), 'X-SIAC-Demo-Actor': email
        }
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))]));
      });
      req.setTimeout(2500, () => req.destroy(new Error('no respondió a la preadmisión')));
      req.on('error', reject);
      req.on('continue', () => { continued = true; req.end(pdf); });
      req.flushHeaders();
    });
    assert.equal(continued, false);
    assert.equal(actual, status);
    fails(result, code);
  }
});

test('separación entre límite binario, RPC, hints y controles de origen', async t => {
  const f = await fixture(t);
  const metadata = await f.metadata();
  await errorResponse(await f.upload(metadata, pdf, author, 'image/png'), 415, 'UNSUPPORTED_MEDIA_TYPE');
  await errorResponse(await f.upload(metadata, Buffer.from('texto')), 415, 'UNSUPPORTED_MEDIA_TYPE');
  await errorResponse(await f.upload({ ...metadata, fileName: 'acta.png' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  await errorResponse(await f.upload(metadata, pdf, author, 'application/pdf', { 'X-SIAC-Evidence': '--_' }), 400, 'INVALID_INPUT');
  await errorResponse(await f.upload({ ...metadata, storageId: operation() }), 400, 'INVALID_INPUT');
  await errorResponse(await f.upload(metadata, pdf, author, 'application/pdf', { Origin: 'http://example.test' }),
    403, 'FORBIDDEN_ORIGIN');
  await errorResponse(await f.download({ ...identifiers(metadata), extra: true }), 400, 'INVALID_INPUT');
  await errorResponse(await f.post('/api', ' '.repeat(49 * 1024), 'application/json'), 413, 'PAYLOAD_TOO_LARGE');
  // No Content-Length: the transport must enforce the byte budget as data arrives.
  const [status, body] = await new Promise((resolve, reject) => {
    const req = http.request(f.origin + '/api/evidence/upload', {
      method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-SIAC-Evidence': encode(metadata),
        'X-SIAC-Demo-Actor': author, 'Transfer-Encoding': 'chunked' }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))]));
    });
    req.on('error', reject);
    req.write(Buffer.alloc(8 * 1024 * 1024));
    req.end('x');
  });
  assert.equal(status, 413);
  fails(body, 'PAYLOAD_TOO_LARGE');
  const padding = Buffer.alloc(64 * 1024, 0x20);
  const large = Buffer.concat([pdf.subarray(0, 9), padding, Buffer.from('\n'), Buffer.from(pdf.subarray(9)
    .toString().replace('startxref\n9', 'startxref\n65546'))]);
  const result = await uploadOk(await f.upload(metadata, large, author, 'application/octet-stream'));
  assert.equal((await f.download(identifiers(result))).headers.get('content-length'), String(large.length));
});

test('al revocar alcance el acuse propio no expone identificadores ni restituye descarga', async t => {
  const f = await fixture(t);
  const metadata = await f.metadata();
  const receipt = await uploadOk(await f.upload(metadata));
  await f.assign('a', [other]);
  const key = { reportId: f.reportId, operationId: metadata.operationId };
  const revisionKey = { ...key, editionId: metadata.editionId, expectedRevision: metadata.expectedRevision };
  assert.deepEqual(await f.call('evidenceOperationStatus', key, author), { committed: true });
  assert.deepEqual(await f.call('evidenceOperationStatus', revisionKey, author), { committed: true });
  fails(await f.rpc('evidenceOperationStatus', key, other), 'NOT_FOUND');
  assert.deepEqual(await f.call('evidenceOperationStatus', revisionKey, other), { committed: false, expired: true });
  assert.deepEqual(await f.call('evidenceOperationStatus', { ...revisionKey, operationId: operation() }, other),
    { committed: false, expired: true });
  assert.deepEqual(await uploadOk(await f.upload(metadata)), { committed: true });
  await errorResponse(await f.download(identifiers(receipt)), 404, 'NOT_FOUND');
});

test('una carga interrumpida antes de anexar al diario solo expira cuando avanza la revisión del informe accesible', async t => {
  const f = await fixture(t, { evidenceCheckpoint(phase) {
    if (phase === 'blob-published') throw new Error('interrupción sintética antes de anexar al diario');
  } });
  const metadata = await f.metadata();
  const { reportId, operationId, editionId, expectedRevision } = metadata;
  const key = { reportId, operationId, editionId, expectedRevision };
  await errorResponse(await f.upload(metadata), 503, 'EVIDENCE_UNAVAILABLE');
  fails(await f.rpc('evidenceOperationStatus', key, author), 'NOT_FOUND');
  fails(await f.rpc('evidenceOperationStatus', { reportId, operationId, editionId }, author), 'INVALID_INPUT');
  fails(await f.rpc('evidenceOperationStatus', { reportId, operationId, expectedRevision }, author), 'INVALID_INPUT');

  const advanced = await f.assign('b', [author]);
  assert.deepEqual(await f.call('evidenceOperationStatus', key, author), { committed: false, expired: true });
  fails(await f.rpc('evidenceOperationStatus', { ...key, expectedRevision: advanced.revision }, author), 'NOT_FOUND');
  fails(await f.rpc('evidenceOperationStatus', { reportId, operationId }, author), 'NOT_FOUND');
  fails(await f.rpc('evidenceOperationStatus', { ...key, reportId: operation() }, author), 'NOT_FOUND');
  fails(await f.rpc('evidenceOperationStatus', key, other), 'NOT_FOUND');
  await errorResponse(await f.upload(metadata), 409, 'CONFLICT');
});

test('recupera el huérfano y la clave tras reinicio; un fallo posconfirmación no duplica eventos', async t => {
  const dataDirectory = join(mkdtempSync(join(tmpdir(), 'siac3-http-test-')), 'profile');
  let phase;
  function journalCheckpoint(value) {
    if (value === phase) {
      phase = null;
      throw new Error('interrupción sintética: no se debe divulgar');
    }
  }
  const first = await fixture(t, { dataDirectory, journalCheckpoint });
  const metadata = await first.metadata();
  phase = 'before-commit';
  await errorResponse(await first.upload(metadata), 503, 'EVIDENCE_COMMIT_UNCERTAIN');
  fails(await first.rpc('evidenceOperationStatus', { reportId: first.reportId, operationId: metadata.operationId }, author), 'NOT_FOUND');
  assert.equal(ok(await first.reconcile()).orphans, 1);
  await first.stop();

  const second = await start(t, { dataDirectory, journalCheckpoint });
  assert.equal(ok(await second.reconcile()).orphans, 1);
  await errorResponse(await second.upload(metadata, nextPdf), 409, 'CONFLICT');
  phase = 'after-commit';
  const receipt = await uploadOk(await second.upload(metadata));
  const { reportId, operationId, editionId, expectedRevision } = metadata;
  assert.deepEqual(await second.call('evidenceOperationStatus', { reportId, operationId, editionId, expectedRevision }, author),
    { committed: true });
  assert.deepEqual(await uploadOk(await second.upload(metadata)), receipt);
  assert.equal(ok(await second.reconcile()).orphans, 0);
  assert.equal(ok(await second.reconcile()).confirmed, 1);
  await second.stop();

  const third = await start(t, { dataDirectory });
  assert.deepEqual(await uploadOk(await third.upload(metadata)), receipt);
  assert.deepEqual(Buffer.from(await (await third.download(identifiers(receipt))).arrayBuffer()), pdf);
  const view = await third.call('workflowGet', { reportId: first.reportId });
  assert.equal(view.history.filter(event => event.action === 'evidenceBlob').length, 1);
});

test('el blob publicado antes de rollback solo se recupera con el mismo comando normalizado tras reiniciar', async t => {
  const fs = require('node:fs');
  const dataDirectory = join(mkdtempSync(join(tmpdir(), 'siac3-http-intent-test-')), 'profile');
  let interrupt = false;
  const first = await fixture(t, { dataDirectory, journalCheckpoint(phase) {
    if (interrupt && phase === 'before-commit') throw new Error('rollback sintético');
  } });
  t.after(() => fs.rmSync(join(dataDirectory, '..'), { recursive: true, force: true }));
  await first.assign('b', [author]);
  const metadata = await first.metadata({ sectionIds: ['b', 'a'], metadata: { origin: 'Comité sintético', code: 'ACT-4' } });
  interrupt = true;
  await errorResponse(await first.upload(metadata), 503, 'EVIDENCE_COMMIT_UNCERTAIN');
  await first.stop();

  const second = await start(t, { dataDirectory });
  try {
    assert.equal(ok(await second.reconcile()).orphans, 1);
    for (const change of [
      { title: 'Otro título' },
      { sectionIds: ['a'] },
      { metadata: { ...metadata.metadata, code: 'ACT-5' } }
    ]) {
      const response = await second.upload({ ...metadata, ...change });
      assert.doesNotMatch(await response.clone().text(), /commandFingerprint|ACT-[45]/i);
      await errorResponse(response, 409, 'CONFLICT');
    }
    fails(await second.rpc('evidenceOperationStatus', { reportId: first.reportId, operationId: metadata.operationId },
      author), 'NOT_FOUND');
    const receipt = await uploadOk(await second.upload({
      ...metadata, title: ` ${metadata.title} `, sectionIds: ['a', 'b'], fileName: 'otro-nombre.pdf',
      metadata: { code: ' ACT-4 ', origin: metadata.metadata.origin }
    }));
    assert.deepEqual(await uploadOk(await second.upload(metadata)), receipt);
    assert.equal(ok(await second.reconcile()).confirmed, 1);
    const view = await second.call('workflowGet', { reportId: first.reportId });
    assert.equal(view.history.filter(event => event.action === 'evidenceBlob').length, 1);
  } finally {
    await second.stop();
  }
});

test('reconciliación no publica totales mientras hay una carga admitida en vuelo', async t => {
  let release, published;
  const ready = new Promise(resolve => { published = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { evidenceCheckpoint: async phase => {
    if (phase === 'blob-published') {
      published();
      await blocked;
    }
  } });
  const pending = f.upload(await f.metadata());
  try {
    const early = await Promise.race([ready, pending]);
    if (early) assert.fail(`Terminó antes del punto de control: ${await early.text()}`);
    fails(await f.reconcile(), 'BUSY');
  } finally {
    release();
  }
  await uploadOk(await pending);
  assert.equal(ok(await f.reconcile()).confirmed, 1);
});

test('exportación editionId usa el modelo fijo aun después de una corrección', async t => {
  let rendered;
  const f = await fixture(t, { exportRenderer(model, format) {
    rendered = model;
    assert.equal(format, 'docx');
    return { bytes: Buffer.from('representación de prueba'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  } });
  const transition = async (name, email) => f.call('workflowTransition', { ...await f.command(), transition: name }, email);
  const edit = async (content, revision) => f.call('saveContent', {
    ...await f.command(), sectionId: 'a', content, revision
  }, author);
  await edit('Contenido del envío sintético', 1);
  await transition('submit', author);
  await transition('validate', reviewer);
  await transition('approve');
  await transition('consolidate');
  await transition('correct');
  const live = await f.call('getReport', { reportId: f.reportId }, author);
  await edit('Contenido posterior', live.sections[0].revision);
  const base = { reportId: f.reportId, format: 'docx' };
  fails(await f.rpc('exportDocument', base), 'FORBIDDEN');
  const artifact = await f.call('exportDocument', { ...base, editionId: f.editionId });
  assert.equal(artifact.filename, 'borrador-siac.docx');
  assert.equal(rendered.editionId, f.editionId);
  assert.equal(rendered.editionState, 'Consolidado');
  assert.match(rendered.notice, /NO INSTITUCIONAL/);
  assert.equal(rendered.sections[0].content, 'Contenido del envío sintético');
});
