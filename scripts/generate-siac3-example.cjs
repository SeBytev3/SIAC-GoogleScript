'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { lstat, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { createDemoServer } = require('./dev.cjs');
const { makeEvidencePair } = require('./siac3-example-fixture.cjs');

const HOST = '127.0.0.1';
const COORDINATOR = 'coordinacion@example.test';
const AUTHOR = 'responsable@example.test';
const PEER = 'colaborador@example.test';
const REVIEWER = 'revisor@example.test';
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const A = 'p101';
const B = 'p283';
const INITIAL = 'Narrativa ficticia inicial. No representa resultados institucionales.';
const REVISED = 'Narrativa ficticia revisada tras la devolución. Ámbito exclusivamente sintético.';
const SECOND_SECTION = 'Texto ficticio de la segunda sección; conserva el soporte original.';
const OBSERVATION = 'Aclarar la narrativa y sustituir la evidencia solo en la sección A.';
const TABLES = [{ templateId: 't002', rows: [['1', 'Persona ficticia SIAC 3', 'Formación de prueba', 'No informado', 'Dato de prueba']] }];
const REFERENCES = [{ title: 'Fuente sintética SIAC 3', url: 'https://example.test/fuente-sintetica' }];
const USAGE = 'Uso: node scripts/generate-siac3-example.cjs <directorio-nuevo>\n' +
  'Ejemplo: node scripts/generate-siac3-example.cjs dist/ejemplo-iteracion-3\n' +
  'Para PDF se requiere un Chromium, Chrome o Edge ya instalado; si hace falta, indique su ruta mediante SIAC_CHROMIUM.';

function createHttpClient(origin) {
  function post(path, email, contentType, body, headers = {}) {
    return fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'X-SIAC-Demo-Actor': email, 'Content-Type': contentType, ...headers },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(40_000),
    });
  }
  const postJson = (path, email, body) => post(path, email, 'application/json', JSON.stringify(body));
  async function envelope(response, label) {
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/i,
      `${label}: se esperaba JSON (HTTP ${response.status})`);
    const result = await response.json();
    return { result, httpOk: response.ok, status: response.status };
  }
  async function rpc(action, payload, email = COORDINATOR, deniedCode) {
    const { result, httpOk, status } = await envelope(await postJson('/api', email, { action, payload }), action);
    if (deniedCode) {
      assert.equal(result.ok, false, `${action}: no debía autorizar a ${email}`);
      assert.equal(result.error?.code, deniedCode, `${action}: rechazo esperado para ${email}`);
      return;
    }
    assert.ok(httpOk && result.ok,
      `${action}: HTTP ${status} ${result.error?.code ?? ''} ${result.error?.message ?? ''}`.trim());
    assert.ok(Object.hasOwn(result, 'data'), `${action}: HTTP ${status} sin data; verifique el adaptador SIAC 3`);
    return result.data;
  }
  async function upload(payload, bytes) {
    const metadata = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const { result, httpOk, status } = await envelope(await post('/api/evidence/upload', AUTHOR, PDF, bytes, {
      'X-SIAC-Evidence': metadata,
    }), 'carga de evidencia');
    assert.ok(httpOk && result.ok,
      `carga de evidencia: HTTP ${status} ${result.error?.code ?? ''} ${result.error?.message ?? ''}`.trim());
    return result.data;
  }
  async function download(payload, email, deniedCode) {
    const response = await postJson('/api/evidence/download', email, payload);
    if (deniedCode) {
      const { result } = await envelope(response, 'descarga denegada');
      assert.equal(result.ok, false);
      assert.equal(result.error?.code, deniedCode);
      return;
    }
    if (!response.ok || !response.headers.get('content-type')?.startsWith(PDF)) {
      const { result } = await envelope(response, 'descarga de evidencia');
      assert.fail(`descarga de evidencia: HTTP ${response.status} ${result.error?.code ?? ''} ${result.error?.message ?? ''}`);
    }
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment\b/i);
    return Buffer.from(await response.arrayBuffer());
  }
  return { rpc, upload, download };
}

async function runWorkflow({ rpc, upload, download }, step) {
  const { original, replacement } = makeEvidencePair();
  const { macrostructures } = await rpc('list', {});
  assert.ok(macrostructures.some(item => item.id === 'situacional-2025'), 'macroestructura situacional disponible');
  const program = await rpc('createProgram', { name: 'Programa ficticio para la aceptación SIAC 3' });
  const { id: reportId } = await rpc('createReport', {
    programId: program.id, macrostructureId: 'situacional-2025',
    title: 'Informe situacional ficticio — SIAC 3', reportYear: 2026, period: '2024–2025',
  });
  const getReport = (email = COORDINATOR) => rpc('getReport', { reportId }, email);
  const view = (email = COORDINATOR) => rpc('workflowGet', { reportId }, email);
  const live = await getReport();
  assert.ok(live.sections.some(section => section.id === A && section.tableTemplates?.some(table => table.id === 't002')));
  assert.ok(live.sections.some(section => section.id === B));
  await rpc('workflowActivate', { reportId, reviewerEmail: REVIEWER, operationId: randomUUID() });
  const activated = await view();
  assert.equal(activated.state, 'Borrador');
  assert.equal(activated.reviewerEmail, REVIEWER);
  await rpc('getReport', { reportId }, PEER, 'NOT_FOUND');
  step('1. Informe situacional ficticio activado; responsable, colaborador, revisor y coordinación de prueba.');

  async function command() {
    const { editionId, revision: expectedRevision } = await view();
    return { reportId, editionId, expectedRevision, operationId: randomUUID() };
  }
  async function editPayload(sectionId) {
    const { sections } = await getReport(AUTHOR);
    const section = sections.find(item => item.id === sectionId);
    assert.ok(section, `El responsable debe ver ${sectionId}`);
    return { ...await command(), sectionId, revision: section.revision };
  }
  async function saveText(sectionId, content) {
    await rpc('saveContent', { ...await editPayload(sectionId), content }, AUTHOR);
    assert.equal((await getReport(AUTHOR)).sections.find(section => section.id === sectionId)?.content, content);
  }
  async function transition(action, actor, state, observation) {
    const receipt = await rpc('workflowTransition', {
      ...await command(), transition: action, ...(observation ? { observation } : {}),
    }, actor);
    assert.equal(receipt.state, state, `transición ${action}`);
    const current = await view();
    assert.equal(current.state, state);
    assert.equal(current.editionId, receipt.editionId);
    return receipt.editionId;
  }
  const readEdition = (editionId, email = REVIEWER) => rpc('workflowReadEdition', { reportId, editionId }, email);
  const evidenceList = (email, editionId) => rpc('evidenceList', { reportId, ...(editionId ? { editionId } : {}) }, email);
  const lookup = (item, editionId) => ({ reportId, evidenceId: item.evidenceId, versionId: item.versionId, editionId });
  const section = (model, id) => {
    const found = model.sections.find(candidate => candidate.id === id);
    assert.ok(found, `Sección ${id} en la edición ${model.editionId}`);
    return found;
  };

  for (const [sectionId, assignees] of [[A, [AUTHOR]], [B, [AUTHOR, PEER]]]) {
    await rpc('workflowAssign', { ...await command(), sectionId, assignees, dueDate: '2026-11-27' });
    const assigned = (await getReport()).sections.find(item => item.id === sectionId);
    assert.deepEqual(assigned.assignees, assignees.slice().sort());
    assert.equal(assigned.dueDate, '2026-11-27');
  }
  assert.deepEqual((await getReport(PEER)).sections.map(item => item.id), [B]);
  const editA = { ...await editPayload(A), content: INITIAL };
  await rpc('saveContent', editA, PEER, 'NOT_FOUND');
  await rpc('saveContent', { ...editA, editionId: randomUUID() }, AUTHOR, 'CONFLICT');
  await saveText(A, INITIAL);
  await saveText(B, SECOND_SECTION);
  await rpc('saveMaterials', { ...await editPayload(A), tables: TABLES, references: REFERENCES }, AUTHOR);
  const first = await upload({
    ...await command(), fileName: 'evidencia-sintetica-original.pdf', title: 'Evidencia sintética original',
    sectionIds: [A, B], metadata: { code: 'EV-SINT-01', description: 'Soporte sintético inicial' },
  }, original);
  const firstList = await evidenceList(AUTHOR);
  assert.deepEqual(firstList.items.find(item => item.evidenceId === first.evidenceId)?.versions
    .find(item => item.versionId === first.versionId)?.currentSectionIds, [A, B]);
  step('2. Secciones A y B asignadas; texto, tabla, referencia y un PDF original compartido. Escritura fuera de alcance y edición incorrecta rechazadas.');

  const firstId = await transition('submit', AUTHOR, 'Enviado');
  const submitted = await readEdition(firstId);
  assert.deepEqual(await readEdition(firstId, COORDINATOR), submitted);
  assert.equal(section(submitted, A).content, INITIAL);
  assert.deepEqual(section(submitted, A).savedTables, TABLES);
  assert.ok(section(submitted, A).references.some(reference => reference.title === REFERENCES[0].title));
  assert.deepEqual(submitted.evidenceIndex.map(item => item.versionId), [first.versionId]);
  const originalDownload = await download(lookup(first, firstId), REVIEWER);
  assert.deepEqual(originalDownload, original);
  await rpc('saveContent', { ...await editPayload(A), content: REVISED }, AUTHOR, 'INVALID_STATE');
  await transition('return', REVIEWER, 'Devuelto', OBSERVATION);
  const firstEdition = (await view(AUTHOR)).editions.find(item => item.editionId === firstId);
  assert.equal(firstEdition.decisions.find(item => item.transition === 'return')?.observation, OBSERVATION);
  step('3. Revisor lee y descarga la versión enviada exacta. La edición enviada rechaza cambios y la devolución deja registrada su observación.');

  await saveText(A, REVISED);
  const second = await upload({
    ...await command(), fileName: 'evidencia-sintetica-reemplazo.pdf', title: 'Evidencia sintética reemplazo',
    evidenceId: first.evidenceId, sectionIds: [A], metadata: { code: 'EV-SINT-02', description: 'Soporte sintético revisado' },
  }, replacement);
  assert.equal(second.evidenceId, first.evidenceId);
  assert.notEqual(second.versionId, first.versionId);
  const { items } = await evidenceList(REVIEWER);
  const versions = items.find(item => item.evidenceId === first.evidenceId)?.versions;
  assert.deepEqual(versions?.find(item => item.versionId === second.versionId)?.currentSectionIds, [A]);
  assert.deepEqual(versions?.find(item => item.versionId === first.versionId)?.currentSectionIds, [B]);
  assert.equal(section(await readEdition(firstId), A).content, INITIAL, 'la edición devuelta mantiene el envío histórico');
  await download(lookup(second, firstId), REVIEWER, 'NOT_FOUND');
  await download(lookup(second), PEER, 'NOT_FOUND');
  step('4. Se guarda la narrativa revisada y se sustituye solo A. B conserva la versión original y no puede descargar el reemplazo.');

  const finalId = await transition('submit', AUTHOR, 'Enviado');
  assert.notEqual(finalId, firstId);
  const finalSubmission = await readEdition(finalId);
  assert.equal(finalSubmission.predecessorEditionId, firstId);
  assert.equal(section(finalSubmission, A).content, REVISED);
  assert.equal(section(finalSubmission, B).content, SECOND_SECTION);
  assert.deepEqual(section(finalSubmission, A).evidenceReferences, [{ evidenceId: second.evidenceId, versionId: second.versionId }]);
  assert.deepEqual(section(finalSubmission, B).evidenceReferences, [{ evidenceId: first.evidenceId, versionId: first.versionId }]);
  const replacementDownload = await download(lookup(second, finalId), REVIEWER);
  assert.deepEqual(replacementDownload, replacement);
  assert.deepEqual(await download(lookup(first, finalId), PEER), original);
  await transition('validate', REVIEWER, 'Validado');
  await transition('approve', COORDINATOR, 'Aprobado');
  await transition('consolidate', COORDINATOR, 'Consolidado');
  const finalEdition = (await view()).editions.find(item => item.editionId === finalId);
  assert.deepEqual(finalEdition.decisions.map(item => [item.transition, item.actor]),
    [['validate', REVIEWER], ['approve', COORDINATOR], ['consolidate', COORDINATOR]]);
  step('5. Reenvío con versiones fijadas por sección; validación, aprobación y consolidación registradas por separado.');

  const modelFor = editionId => rpc('workflowDocumentModel', { reportId, editionId });
  async function exportFile(format, mimeType) {
    const data = await rpc('exportDocument', { reportId, editionId: finalId, format });
    assert.equal(data.mimeType, mimeType);
    assert.ok(data.filename.endsWith(`.${format}`));
    const bytes = Buffer.from(data.base64, 'base64');
    assert.ok(bytes.length > 0, `exportación ${format} vacía`);
    return bytes;
  }
  const model = await modelFor(finalId);
  assert.equal(model.editionState, 'Consolidado');
  assert.match(model.notice, /NO INSTITUCIONAL/);
  assert.doesNotMatch(JSON.stringify(model), /"storageId"|"sha256"/);
  await rpc('exportDocument', { reportId, editionId: finalId, format: 'docx' }, REVIEWER, 'FORBIDDEN');
  await rpc('exportDocument', { reportId, editionId: randomUUID(), format: 'docx' }, COORDINATOR, 'NOT_FOUND');
  const files = new Map([
    ['evidencia-sintetica-original.pdf', originalDownload],
    ['evidencia-sintetica-reemplazo.pdf', replacementDownload],
    ['situacional-siac3-sintetico.docx', await exportFile('docx', DOCX)],
    ['situacional-siac3-sintetico.pdf', await exportFile('pdf', PDF)],
    ['situacional-siac3-sintetico.modelo.json', JSON.stringify(model, null, 2) + '\n'],
  ]);
  step('6. Exportaciones de coordinación de la edición consolidada: Word, PDF y modelo JSON. Sin exportación para el revisor ni para una edición inexistente.');

  const correctionId = await transition('correct', COORDINATOR, 'Borrador', 'Abrir corrección ficticia de aceptación.');
  assert.notEqual(correctionId, finalId);
  await saveText(A, 'Texto nuevo de la corrección; no altera la consolidación previa.');
  const after = await view();
  const correction = after.editions.find(item => item.editionId === correctionId);
  assert.equal(correction.predecessorEditionId, finalId);
  assert.deepEqual(correction.decisions, []);
  assert.deepEqual(after.editions.find(item => item.editionId === finalId), finalEdition);
  assert.notEqual(section(await modelFor(correctionId), A).content, section(model, A).content);
  assert.deepEqual(await modelFor(finalId), model);
  const repeatedDocx = await exportFile('docx', DOCX);
  const repeatedPdf = await exportFile('pdf', PDF);
  step('7. Corrección nueva sin decisiones heredadas; el modelo consolidado permanece idéntico.');
  return { files, firstEdition, finalEdition, correction, repeatedDocx, repeatedPdf };
}

async function runExample({ step = () => {} } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'siac3-example-'));
  let server;
  try {
    server = await createDemoServer({
      programSeed: [],
      dataDirectory: join(temp, 'profile'),
      workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: [A, B] },
    });
    const listening = once(server, 'listening');
    server.listen(0, HOST);
    await listening;
    return await runWorkflow(createHttpClient(`http://${HOST}:${server.address().port}`), step);
  } finally {
    try {
      if (server) {
        await new Promise((done, reject) => server.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else done();
        }));
      }
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }
}

async function main(arg) {
  const output = resolve(arg);
  try {
    await lstat(output);
    throw new Error(`El directorio de salida ya existe: ${output}. Indique uno nuevo.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { files } = await runExample({ step: message => console.log(message) });
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output, { mode: 0o700 });
  for (const [name, contents] of files) {
    const path = join(output, name);
    await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
    console.log(path);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !args[0].trim() || args[0].startsWith('-')) {
    console.error(USAGE);
    process.exitCode = 1;
  } else {
    main(args[0]).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { runExample };
