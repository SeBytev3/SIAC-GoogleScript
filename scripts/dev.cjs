'use strict';

const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const vm = require('node:vm');
const { createMemoryJournal, openLocalJournal } = require('./local-journal.cjs');
const { createEvidenceTransport, storageIdDeriver } = require('./siac3-http.cjs');

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 48 * 1024;
const SRC = resolve(__dirname, '../src');
const DEFAULT_ACTOR = 'coordinacion@example.test';
const DEMO_ACTORS = Object.freeze({
  [DEFAULT_ACTOR]: 'coordinator',
  'responsable@example.test': 'contributor',
  'colaborador@example.test': 'contributor',
  'revisor@example.test': 'contributor'
});
const DEMO_WORKFLOW_POLICY = Object.freeze({
  separateDuties: true, allowCoassignment: true, requiredSectionIds: Object.freeze([])
});
const MEDIA_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const EXPORT_TYPES = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
};
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
};

const readSource = name => readFileSync(resolve(SRC, name), 'utf8');

function loadDomain({ catalog, programSeed, documentLayouts }) {
  const vmContext = vm.createContext({});
  const useDefaultAssets = catalog == null;
  const files = ['Validation.gs', 'Journal.gs', 'Domain.gs', 'Documents.gs', 'Workflow.gs', 'DocumentAssets.gs'];
  if (useDefaultAssets) files.push('Catalog.gs');
  if (useDefaultAssets && programSeed === undefined) files.push('Programs.gs');
  for (const name of files) {
    vm.runInContext(readSource(name), vmContext, { filename: name });
  }
  if (programSeed === undefined) programSeed = useDefaultAssets ? vmContext.siacProgramSeed_() : [];
  return {
    dispatch: vmContext.siacDispatch_,
    evidence: {
      admit: vmContext.siacEvidenceAdmit_,
      prepare: vmContext.siacEvidencePrepare_,
      commit: vmContext.siacEvidenceCommit_,
      resolve: vmContext.siacEvidenceResolve_,
      inventory: vmContext.siacEvidenceInventory_,
      status: vmContext.siacEvidenceOperationStatus_
    },
    catalog: catalog ?? vmContext.siacCatalog_(),
    programSeed,
    documentLayouts: documentLayouts ?? (useDefaultAssets ? vmContext.siacDocumentLayouts_() : {}),
    logoBase64: vmContext.siacDocumentLogoBase64_(),
  };
}

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { ...HEADERS, ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function rejectRequest(request, response, status, code, message, headers) {
  request.resume();
  sendJson(response, status, { ok: false, error: { code, message } }, headers);
}

function loopbackHost(request) {
  const port = request.socket.localPort;
  return request.socket.localAddress === HOST &&
    (request.headers.host === `${HOST}:${port}` || request.headers.host === `localhost:${port}`);
}

function sameOrigin(request) {
  const { origin, 'sec-fetch-site': fetchSite } = request.headers;
  return (origin === undefined || origin === `http://${request.headers.host}`) &&
    (fetchSite === undefined || fetchSite === 'same-origin');
}

function renderSharedPage(readHtml) {
  return readHtml('Index.html').replace(/<\?!= include_\('(Styles|Client)'\); \?>/g,
    (_, fragment) => readHtml(`${fragment}.html`));
}

function handleApi(request, response, call) {
  const fail = (status, code, message) => rejectRequest(request, response, status, code, message);
  if (!sameOrigin(request)) {
    return fail(403, 'FORBIDDEN_ORIGIN', 'La demo solo acepta solicitudes desde su mismo origen local.');
  }
  if (!MEDIA_TYPE.test(request.headers['content-type'] ?? '')) {
    return fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type application/json.');
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    return fail(413, 'PAYLOAD_TOO_LARGE', 'La solicitud excede el tamaño permitido.');
  }
  let bytes = 0;
  const chunks = [];
  request.on('error', () => response.destroy());
  request.on('data', chunk => {
    if (response.writableEnded) return;
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      chunks.length = 0;
      return fail(413, 'PAYLOAD_TOO_LARGE', 'La solicitud excede el tamaño permitido.');
    }
    chunks.push(chunk);
  });
  request.on('end', async () => {
    if (response.writableEnded) return;
    let body;
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    } catch {
      return fail(400, 'INVALID_INPUT', 'El cuerpo no es JSON válido.');
    }
    if (!body || Array.isArray(body) || typeof body !== 'object' ||
        Object.keys(body).length !== 2 || !Object.hasOwn(body, 'action') || !Object.hasOwn(body, 'payload')) {
      return fail(400, 'INVALID_INPUT', 'Envíe el cuerpo como {action, payload}.');
    }
    const email = request.headers['x-siac-demo-actor'] ?? DEFAULT_ACTOR;
    try {
      const result = await call(body.action, body.payload, email);
      if (!response.destroyed) sendJson(response, 200, result);
    } catch {
      if (!response.destroyed) fail(500, 'INTERNAL', 'No se pudo completar la operación.');
    }
  });
}

function createDemoServer({
  catalog, programSeed, documentLayouts, exportRenderer, readHtml = readSource,
  workflowPolicy = DEMO_WORKFLOW_POLICY, dataDirectory, journalCheckpoint, evidenceCheckpoint
} = {}) {
  const domain = loadDomain({ catalog, programSeed, documentLayouts });
  const journal = dataDirectory === undefined ? createMemoryJournal() : openLocalJournal(dataDirectory, { checkpoint: journalCheckpoint });
  const deriveEvidenceStorageId = storageIdDeriver(journal.secret);
  const contextFor = email => ({
    catalog: domain.catalog, programSeed: domain.programSeed, documentLayouts: domain.documentLayouts, actors: DEMO_ACTORS, email,
    id: randomUUID, now: () => new Date().toISOString(), workflowPolicy, deriveEvidenceStorageId,
    transaction: journal.transaction
  });
  const call = (action, payload, email) => domain.dispatch(action, payload, contextFor(email));
  const sync = call('syncPrograms', {}, DEFAULT_ACTOR);
  if (!sync.ok) {
    journal.close();
    throw new Error(`No se pudo sincronizar la lista de programas: ${sync.error.message}`);
  }
  const transport = createEvidenceTransport({
    evidence: domain.evidence, contextFor, getWatermark: journal.watermark,
    root: journal.directory ? join(journal.directory, 'custody') : join(tmpdir(), `siac3-evidence-${randomUUID()}`),
    checkpoint: evidenceCheckpoint, defaultActor: DEFAULT_ACTOR, sendJson, sameOrigin, headers: HEADERS, maxJsonBytes: MAX_BODY_BYTES
  });
  let pdfInProgress = false;
  const error = (code, message) => ({ ok: false, error: { code, message } });
  async function rpc(action, payload, email) {
    if (action === 'evidenceOperationStatus') return transport.status(payload, contextFor(email));
    if (action === 'evidenceReconcile') return transport.reconcile(payload, contextFor(email));
    if (action !== 'exportDocument') return call(action, payload, email);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).some(key => !['reportId', 'editionId', 'format'].includes(key)) ||
        !Object.hasOwn(payload, 'reportId') || !Object.hasOwn(payload, 'format') ||
        typeof payload.format !== 'string' || !Object.hasOwn(EXPORT_TYPES, payload.format)) {
      return error('INVALID_INPUT', 'Indique el informe y un formato DOCX o PDF.');
    }
    const { reportId, format, editionId } = payload;
    const model = Object.hasOwn(payload, 'editionId')
      ? call('workflowDocumentModel', { reportId, editionId }, email)
      : call('documentModel', { reportId }, email);
    if (!model.ok) return model;
    if (format === 'pdf' && pdfInProgress) return error('BUSY', 'Hay otra exportación PDF en curso.');
    if (format === 'pdf') pdfInProgress = true;
    try {
      const render = exportRenderer ?? require('./export-local.cjs').renderDocument;
      const artifact = await render(model.data, format, { logoBase64: domain.logoBase64 });
      if (!Buffer.isBuffer(artifact.bytes) || !artifact.bytes.length || artifact.mimeType !== EXPORT_TYPES[format]) {
        return error('EXPORT_FAILED', 'El archivo generado no corresponde al formato solicitado.');
      }
      if (artifact.bytes.length > MAX_EXPORT_BYTES) return error('LIMIT_REACHED', 'El archivo generado supera 8 MiB.');
      return { ok: true, data: { mimeType: artifact.mimeType, filename: `borrador-siac.${format}`, base64: artifact.bytes.toString('base64') } };
    } catch {
      return error('EXPORT_FAILED', format === 'pdf'
        ? 'No se pudo generar el PDF local. Compruebe la configuración de Chromium.'
        : 'No se pudo generar el archivo DOCX local.');
    } finally {
      if (format === 'pdf') pdfInProgress = false;
    }
  }

  function route(request, response, expectContinue = false) {
    if (!loopbackHost(request)) {
      if (expectContinue) {
        return sendJson(response, 403, error('FORBIDDEN_ORIGIN', 'La demo solo acepta conexiones locales.'), { Connection: 'close' });
      }
      return rejectRequest(request, response, 403, 'FORBIDDEN_ORIGIN', 'La demo solo acepta conexiones locales.');
    }
    if (request.url === '/api/evidence/upload' || request.url === '/api/evidence/download') {
      return transport.handle(request, response, expectContinue);
    }
    if (expectContinue) response.writeContinue();
    if (request.url === '/api') {
      if (request.method === 'POST') return handleApi(request, response, rpc);
      return rejectRequest(request, response, 405, 'METHOD_NOT_ALLOWED', 'Use POST en esta ruta.', { Allow: 'POST' });
    }
    if (request.url === '/') {
      if (request.method !== 'GET') {
        return rejectRequest(request, response, 405, 'METHOD_NOT_ALLOWED', 'Use GET en esta ruta.', { Allow: 'GET' });
      }
      try {
        const page = renderSharedPage(readHtml);
        response.writeHead(200, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
        return response.end(page);
      } catch {
        return rejectRequest(request, response, 500, 'INTERNAL', 'No se pudo cargar la página local.');
      }
    }
    return rejectRequest(request, response, 404, 'NOT_FOUND', 'Ruta no disponible.');
  }
  const server = http.createServer({ headersTimeout: 10000, requestTimeout: 15000 }, route);
  server.on('checkContinue', (request, response) => route(request, response, true));
  server.once('close', () => journal.close());
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Puerto local no válido.');
  const dataDirectory = process.env.SIAC_LOCAL_DATA_DIR;
  createDemoServer({ dataDirectory }).listen(port, HOST, () => {
    console.log(`Demo SIAC: http://${HOST}:${port} (datos de prueba ${dataDirectory ? 'persistentes' : 'en memoria'})`);
  });
}

module.exports = { createDemoServer };
