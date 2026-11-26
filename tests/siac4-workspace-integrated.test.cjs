'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { makeEvidencePair } = require('../scripts/siac3-example-fixture.cjs');
const { zipStore } = require('../scripts/export-local-zip.cjs');
const { workspaceFixture } = require('./fixtures/siac4-workspace-services.cjs');

const coordinator = 'coord@workspace.example';
const author = 'author@workspace.example';
const reviewer = 'review@workspace.example';
const { original, replacement } = makeEvidencePair();
const mime = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};
const exportBytes = {
  pdf: replacement,
  // Files.export specimen checks the transport signature, not native Google rendering.
  docx: zipStore([['word/document.xml', '<synthetic-export/>']])
};
const sectionId = 'p101';
const originalText = 'Contenido sintético enviado para revisión.';
const correctedText = 'Contenido sintético de la corrección.';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const copy = value => JSON.parse(JSON.stringify(value));

const sources = [
  'Code', 'Workspace', 'WorkspaceEvidence', 'WorkspaceSheets', 'WorkspaceDrive', 'WorkspaceDriveClaims',
  'WorkspaceEvidenceValidation', 'GoogleExport', 'DriveEvidence', 'DocumentAssets', 'Validation',
  'Journal', 'Sheets', 'Domain', 'Documents', 'Workflow', 'Catalog', 'Programs'
].map(name => {
  const filename = `${name}.gs`;
  return new vm.Script(readFileSync(join(__dirname, '../src', filename), 'utf8'), { filename });
});

function fixture() {
  const edge = workspaceFixture({
    actors: { [coordinator]: 'coordinator', [author]: 'contributor', [reviewer]: 'contributor' },
    policy: { separateDuties: true, allowCoassignment: false, requiredSectionIds: [sectionId],
      requiredEvidenceSectionIds: [sectionId] },
    exportFiles: new Map(Object.keys(mime).map(format => [mime[format], exportBytes[format]]))
  });
  const context = vm.createContext(edge.services);
  for (const source of sources) source.runInContext(context);

  // Explicit operator setup, not callable by the simulated browser.
  context.siacWorkspaceInitializeJournal_(edge.config);
  context.siacWorkspaceDriveSetupClaims_(edge.config);

  const replies = [];
  const rpc = (who, action, payload) => {
    edge.session(who);
    const reply = copy(context.rpc(action, payload));
    replies.push(reply);
    return reply;
  };
  const call = (who, action, payload) => {
    const reply = rpc(who, action, payload);
    assert.equal(reply.ok, true, `${action} (${who}): ${JSON.stringify(reply)}`);
    return reply.data;
  };
  const deny = (who, action, payload, expected) => {
    const reply = rpc(who, action, payload);
    assert.equal(reply.ok, false, `${action} (${who}) debió devolver ${expected}`);
    assert.equal(reply.error.code, expected, `${action} (${who}): ${JSON.stringify(reply)}`);
  };
  return { ...edge, replies, call, deny };
}

function draft(f) {
  const { id: programId } = f.call(coordinator, 'createProgram', { name: 'Programa sintético SIAC4' });
  const report = title => f.call(coordinator, 'createReport', {
    programId, title, macrostructureId: 'situacional-2025', reportYear: 2026, period: '2026-2'
  }).id;
  const reportId = report('Informe sintético SIAC4');
  let operation = 1000;
  const activate = (id, reviewerEmail) => f.call(coordinator, 'workflowActivate', {
    reportId: id, reviewerEmail, operationId: uuid(operation++)
  });
  let { editionId, revision } = activate(reportId, reviewer);
  const command = () => ({ reportId, editionId, expectedRevision: revision, operationId: uuid(operation++) });
  const change = (who, action, payload) => {
    const receipt = f.call(who, action, payload);
    ({ editionId, revision } = receipt);
    return receipt;
  };
  const section = model => model.sections.find(item => item.id === sectionId);
  const edit = content => {
    const live = section(f.call(author, 'getReport', { reportId }));
    change(author, 'saveContent', { ...command(), sectionId, revision: live.revision, content });
  };
  const transition = (who, transition, state) => {
    const receipt = change(who, 'workflowTransition', { ...command(), transition });
    assert.equal(receipt.state, state, transition);
    return receipt.editionId;
  };
  const uploadPayload = (bytes = original, evidenceId) => ({
    command: { ...command(), sectionIds: [sectionId], title: 'Acta sintética',
      ...(evidenceId === undefined ? {} : { evidenceId }) },
    fileName: 'acta.pdf', mimeType: mime.pdf, base64: bytes.toString('base64')
  });
  change(coordinator, 'workflowAssign', { ...command(), sectionId, assignees: [author] });
  edit(originalText);
  return { reportId, initialEditionId: editionId, section, edit, transition, uploadPayload,
    otherReport() {
      const id = report('Informe sintético ajeno');
      return { reportId: id, editionId: activate(id, author).editionId };
    },
    upload: payload => change(author, 'evidenceUpload', payload) };
}

function lookup({ reportId, evidenceId, versionId }, editionId) {
  return { reportId, evidenceId, versionId, ...(editionId === undefined ? {} : { editionId }) };
}

function privateResponses(f) {
  const text = JSON.stringify(f.replies);
  assert.doesNotMatch(text, /"(?:storageId|driveId|appProperties|spreadsheetId|commandFingerprint)"\s*:/);
  for (const value of f.privateValues()) {
    assert.ok(value, 'el doble identifica un valor privado real del recorrido');
    assert.ok(!text.includes(value), `un DTO expuso ${value}`);
  }
}

test('SIAC4 offline: snapshot autorizado, custodia versionada y exportación privada de la edición original', () => {
  const f = fixture();
  const w = draft(f);
  const edition = { reportId: w.reportId, editionId: w.initialEditionId };
  const other = w.otherReport();
  const payload = w.uploadPayload();
  f.deny(author, 'evidenceUpload', {
    ...payload, base64: Buffer.from('%PDF-1.4\nSin estructura').toString('base64')
  }, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(f.claims().length, 0, 'el validador real rechaza antes de reservar');
  assert.equal(f.calls.filter(([op]) => op === 'generate').length, 0);

  // Sheets applies the journal batch but its ACK is lost after Drive custody.
  const beforeUpload = f.eventCount();
  f.loseJournalAck();
  const first = w.upload(payload);
  assert.equal(f.lostJournalAcks(), 1);
  const rows = f.eventCount();
  assert.equal(rows, beforeUpload + 1);
  assert.deepEqual(f.call(author, 'evidenceUpload', payload), first);
  assert.equal(f.eventCount(), rows, 'el replay no reanexa ni vuelve a publicar');
  assert.equal(f.claims().length, 1);
  const [{ driveId, storageId }] = f.claims();
  assert.deepEqual(f.fileBytes(driveId), original);
  assert.equal(f.calls.filter(([op, id]) => op === 'create' && id === driveId).length, 1);

  const deniedStart = f.calls.length;
  f.deny(reviewer, 'workflowReadEdition', edition, 'INVALID_STATE');
  f.deny(reviewer, 'workflowReadEdition', other, 'NOT_FOUND');
  assert.deepEqual(f.call(reviewer, 'getReport', { reportId: w.reportId }).sections, []);
  f.deny(reviewer, 'evidenceList', { reportId: w.reportId }, 'NOT_FOUND');
  f.deny(reviewer, 'evidenceDownload', lookup(first, edition.editionId), 'NOT_FOUND');
  assert.ok(!f.calls.slice(deniedStart).some(([op]) => op === 'media'), 'una denegación no lee el binario');

  assert.equal(w.transition(author, 'submit', 'Enviado'), edition.editionId);
  const sent = f.call(reviewer, 'workflowReadEdition', edition);
  assert.equal(w.section(sent).content, originalText);
  assert.deepEqual(w.section(sent).evidenceReferences, [{ evidenceId: first.evidenceId, versionId: first.versionId }]);
  assert.equal(f.call(reviewer, 'evidenceList', edition).items.length, 1);
  f.deny(reviewer, 'evidenceDownload', lookup(first), 'NOT_FOUND');
  const readAt = f.calls.length;
  const download = () => f.call(reviewer, 'evidenceDownload', lookup(first, edition.editionId));
  assert.deepEqual(download(), { filename: 'evidencia-Acta-sintetica.pdf', mimeType: mime.pdf,
    byteLength: original.length, base64: original.toString('base64') });
  const reads = f.calls.slice(readAt);
  for (const id of [f.config.spreadsheetId, f.config.evidenceFolderId, driveId]) {
    assert.ok(reads.some(([op, queried, view]) => op === 'acl' && queried === id && view === 'published'),
      `ACL, incluida la vista published, comprobada para ${id}`);
  }
  assert.ok(reads.some(([op, queried]) => op === 'media' && queried === driveId));
  for (const view of [undefined, 'published']) {
    f.addReader(driveId, view);
    const sharedAt = f.calls.length;
    f.deny(reviewer, 'evidenceDownload', lookup(first, edition.editionId), 'EVIDENCE_UNAVAILABLE');
    assert.ok(!f.calls.slice(sharedAt).some(([op]) => op === 'media'), 'sin bytes con ACL no privada');
  }
  f.removeReader(driveId);

  w.transition(reviewer, 'validate', 'Validado');
  w.transition(coordinator, 'approve', 'Aprobado');
  w.transition(coordinator, 'consolidate', 'Consolidado');
  const consolidated = f.call(reviewer, 'workflowReadEdition', edition);
  assert.equal(consolidated.editionState, 'Consolidado');
  const correctionId = w.transition(coordinator, 'correct', 'Borrador');
  assert.notEqual(correctionId, edition.editionId);
  w.edit(correctedText);
  const updated = w.upload(w.uploadPayload(replacement, first.evidenceId));
  assert.equal(updated.evidenceId, first.evidenceId);
  assert.notEqual(updated.versionId, first.versionId);
  const corrected = f.call(coordinator, 'workflowDocumentModel', { ...edition, editionId: correctionId });
  assert.equal(corrected.predecessorEditionId, edition.editionId);
  assert.equal(w.section(corrected).content, correctedText);
  assert.deepEqual(w.section(corrected).evidenceReferences,
    [{ evidenceId: updated.evidenceId, versionId: updated.versionId }]);
  f.deny(reviewer, 'workflowReadEdition', { ...edition, editionId: correctionId }, 'INVALID_STATE');
  assert.deepEqual(f.call(reviewer, 'workflowReadEdition', edition), consolidated);
  assert.deepEqual(Buffer.from(download().base64, 'base64'), original);
  f.deny(reviewer, 'evidenceDownload', lookup(updated, edition.editionId), 'NOT_FOUND');
  const [preserved, next] = f.claims();
  assert.equal(preserved.storageId, storageId);
  assert.notEqual(next.driveId, driveId);
  assert.deepEqual(f.fileBytes(driveId), original);
  assert.deepEqual(f.fileBytes(next.driveId), replacement);

  f.deny(reviewer, 'exportDocument', { ...edition, format: 'pdf' }, 'FORBIDDEN');
  assert.equal(f.documents.size, 0);
  for (const format of ['pdf', 'docx']) {
    const from = f.calls.length;
    assert.deepEqual(f.call(coordinator, 'exportDocument', { ...edition, format }), {
      filename: `edicion-siac.${format}`, mimeType: mime[format], base64: exportBytes[format].toString('base64')
    });
    const io = f.calls.slice(from);
    const creations = io.filter(([op]) => op === 'create');
    assert.equal(creations.length, 1, 'un único documento nativo por exportación');
    const [, docId, parent] = creations[0];
    const opened = io.findIndex(([op, id]) => op === 'open-doc' && id === docId);
    assert.equal(parent, f.config.docsFolderId);
    assert.ok(opened > 0);
    for (const id of [parent, docId]) {
      assert.ok(io.slice(0, opened).some(([op, queried]) => op === 'acl' && queried === id));
    }
    assert.deepEqual(io.filter(([op]) => op === 'export'), [['export', docId, mime[format]]]);
    const document = f.documents.get(docId);
    assert.ok(document.body.includes(originalText));
    assert.ok(!document.body.includes(correctedText));
    assert.ok(document.body.includes(`Acta sintética (versión ${first.versionId})`));
    assert.deepEqual(document.footer, ['SOLO PILOTO — NO INSTITUCIONAL']);
    const text = document.body.join('\n');
    for (const value of f.privateValues()) assert.ok(!text.includes(value));
  }
  privateResponses(f);
});

test('SIAC4 offline: cambio de sesión durante Drive deja reserva privada sin evento; reintento autorizado la recupera', () => {
  const f = fixture();
  const w = draft(f);
  const payload = w.uploadPayload();
  const rowCount = f.eventCount();
  f.onNextMedia(() => f.session(reviewer));
  f.deny(author, 'evidenceUpload', payload, 'FORBIDDEN');
  assert.equal(f.eventCount(), rowCount, 'no se confirma la evidencia bajo otra identidad');
  assert.deepEqual(f.call(author, 'evidenceList', { reportId: w.reportId }).items, []);
  assert.equal(f.claims().length, 1);
  const [{ driveId }] = f.claims();
  assert.deepEqual(f.fileBytes(driveId), original);

  const receipt = w.upload(payload);
  assert.equal(f.eventCount(), rowCount + 1);
  assert.equal(f.claims().length, 1);
  assert.equal(f.calls.filter(([op]) => op === 'generate').length, 1);
  assert.deepEqual(f.calls.filter(([op]) => op === 'create').map(([, id]) => id), [driveId]);
  assert.deepEqual(Buffer.from(f.call(author, 'evidenceDownload', lookup(receipt)).base64, 'base64'), original);
  privateResponses(f);
});
