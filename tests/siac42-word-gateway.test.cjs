'use strict';

const assert = require('node:assert/strict');
const { createHmac, createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { packageFiles } = require('../scripts/stage-siac41-gmail.cjs');
const { transform } = require('../profiles/gmail42/integration/staging.cjs');
const { docx, rich, p } = require('./fixtures/siac42-word.cjs');

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const signed = bytes => Array.from(bytes, byte => byte << 24 >> 24);
const plain = value => JSON.parse(JSON.stringify(value));
const documentBytes = body => signed(docx({ body }));
const structuredDoc = () => documentBytes(
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr>' +
  '<w:bookmarkStart w:id="0" w:name="Inicio"/><w:r><w:t>Título</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>' +
  `<w:tbl><w:tr><w:tc>${p('Celda')}</w:tc></w:tr></w:tbl>` +
  '<w:p><w:hyperlink w:anchor="Inicio"><w:r><w:t>Volver</w:t></w:r></w:hyperlink></w:p>'
);

function staged() {
  const { transformWord } = require('../profiles/gmail42/integration/word.cjs');
  const base = packageFiles().map(({ name, source }) => ({ name, bytes: readFileSync(source) }));
  return transformWord([...transform(base),
    ...['Siac42Bridge', 'Siac42Deadlines', 'Siac42Hierarchy', 'Siac42Word', 'Siac42WordGateway'].map(stem => {
      const name = `${stem}.gs`;
      return { name, bytes: readFileSync(join(__dirname, '../profiles/gmail42/src', name)) };
    })]);
}

function fixture() {
  const gas = vm.createContext({});
  for (const { name, bytes } of staged()) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  let next = 1, held = false, failCommit = false, inspections = 0, afterDigest;
  const events = [], people = new Map(), store = {};
  const secret = '5a'.repeat(32);
  gas.Utilities = {
    getUuid: () => uuid(next++),
    DigestAlgorithm: { SHA_256: 'sha256' },
    Charset: { UTF_8: 'utf8' },
    computeDigest(algorithm, bytes) {
      assert.equal(held, false, 'no analizar el Word bajo ScriptLock');
      inspections++;
      const result = signed(createHash(algorithm).update(Buffer.from(bytes)).digest());
      const callback = afterDigest;
      afterDigest = undefined;
      callback?.();
      return result;
    },
    computeHmacSha256Signature: (value, key, charset) =>
      signed(createHmac('sha256', key).update(value, charset).digest()),
    base64Encode: bytes => Buffer.from(bytes).toString('base64'),
    base64Decode: str => Array.from(Buffer.from(str, 'base64'), b => b << 24 >> 24),
  };
  const runtime = {
    config: { secret, docsExport: true, eventCapacity: 3000,
      workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: ['s1'] } },
    requireConfig() {},
    auth: { session(id, scoped) { assert.equal(scoped, store); assert.equal(held, true); return people.get(id); } },
    registry: { state(scoped) { assert.equal(scoped, store); assert.equal(held, true); return { principals: people }; } },
    journalTransaction(work) {
      assert.equal(held, false);
      held = true;
      let pending;
      try {
        const response = work(plain(events), event => {
          assert.equal(pending, undefined);
          pending = plain(gas.siacEventFromRow_(gas.siacEventToRow_(event)));
          gas.siacReplay_([...plain(events), pending]);
        }, store);
        if (pending && failCommit) {
          failCommit = false;
          throw new Error('Fallo sintético de commit');
        }
        if (pending) events.push(pending);
        return response;
      } finally { held = false; }
    },
  };
  const add = (n, grants) => {
    const id = Buffer.alloc(32, n).toString('base64url');
    const person = { id, grants, epoch: 1, active: true, email: `test${n}@gmail.com`, journalActorKey: `actor${n}@siac.invalid` };
    people.set(id, person);
    return person;
  };
  const rpc = (person, action, payload) => plain(gas.siacEnvelope_(() => gas.siacGmailRpc_(runtime, action, payload, person?.id)));
  const run = (person, action, payload) => {
    const result = rpc(person, action, payload);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const admin = add(1, [{ role: 'admin' }]), coord = add(2, []);
  const programId = run(admin, 'createProgram', { name: 'Programa sintético' }).id;
  coord.grants.push({ role: 'coordination', programId });
  const reportId = run(coord, 'createReport', {
    programId, macrostructureId: 'piloto-situacional-v1', title: 'Informe sintético', period: '2026-2', reportYear: 2026,
  }).id;
  const grant = (role, sectionId) => ({ role, programId, reportId, ...(sectionId ? { sectionId } : {}) });
  const author = add(3, [grant('author', 's1')]), reviewer = add(4, [grant('reviewer')]);
  const approver = add(5, [grant('approver')]), other = add(6, [grant('author', 's1')]);
  const ancestor = add(7, [grant('author', 's1')]);
  const entry = () => gas.siacReplay_(plain(events)).reports.get(reportId);
  const command = fields => ({ reportId, editionId: entry().workflow.editionId, expectedRevision: entry().workflow.revision,
    operationId: uuid(next++), ...fields });
  const { editionId } = run(coord, 'workflowActivate', { reportId, reviewerId: reviewer.id, operationId: uuid(next++) });
  function assign(people = [author], sectionId = 's1') {
    return run(coord, 'workflowAssign', command({ sectionId, assignees: people.map(person => person.id), dueDate: '2028-02-29' }));
  }
  assign([author, ancestor]);
  const target = { programId, reportId, editionId, sectionId: 's1' };
  const preview = (bytes, person = author) => run(person, 'siac42WordPreview', { ...target, bytes });
  const confirmation = ({ expectedRevision, expectedSectionRevision, digest, previewProof }, bytes) => ({
    ...target, mode: 'append', expectedRevision, expectedSectionRevision, digest, previewProof, operationId: uuid(next++), bytes,
  });
  return { gas, events, secret, rpc, run, command, entry, assign, author, reviewer, approver, coord, admin, other, ancestor,
    target, preview, confirmation, inspections: () => inspections,
    afterNextDigest(callback) { afterDigest = callback; }, failNextCommit() { failCommit = true; } };
}

test('preview y confirmación versionada conservan la estructura y no sustituyen el contenido previo', () => {
  const f = fixture(), bytes = structuredDoc();
  f.run(f.author, 'saveContent', f.command({ sectionId: 's1', revision: 1, content: 'Anterior' }));
  const before = f.events.length;
  const view = f.preview(bytes);
  assert.equal(f.events.length, before);
  assert.equal(view.canConfirm, true);
  assert.equal(view.expectedSectionRevision, 2);
  assert.equal(view.digest, createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
  assert.ok(view.warnings.length);
  assert.deepEqual(view.blocks.map(b => b.kind), ['heading', 'table', 'paragraph']);
  const cmd = f.confirmation(view, bytes);
  const receipt = f.run(f.author, 'siac42WordConfirm', cmd);
  assert.equal(receipt.sectionRevision, 3);
  assert.equal(receipt.revision, view.expectedRevision + 1);
  assert.equal(receipt.blockCount, 3);
  assert.equal(f.events.length, before + 1);
  const event = f.events.at(-1);
  assert.equal(event.v, 3);
  assert.equal(event.actor.email, f.author.journalActorKey);
  assert.equal(JSON.stringify(event).includes('previewProof'), false);
  assert.equal(JSON.stringify(event).includes('"bytes"'), false);
  const live = f.run(f.author, 'getReport', { reportId: f.target.reportId }).sections.find(s => s.id === 's1');
  assert.equal(live.content, 'Anterior');
  assert.deepEqual(live.wordImports[0].blocks, view.blocks);
  assert.equal(live.wordImports[0].blocks[1].rows[0].cells[0].blocks[0].inlines[0].text, 'Celda');
  assert.equal(live.wordImports[0].blocks[2].inlines[0].anchor, 'Inicio');
  assert.equal(live.wordImports[0].author, undefined);
});

test('la autoría Word exige permiso exacto y asignación directa incluso para ver la vista previa', () => {
  const f = fixture(), bytes = documentBytes(p('Dato'));
  for (const person of [f.admin, f.coord, f.other]) {
    assert.equal(f.rpc(person, 'siac42WordPreview', { ...f.target, bytes }).error?.code, 'NOT_FOUND');
  }
  assert.equal(f.rpc(f.ancestor, 'siac42WordPreview', { ...f.target, sectionId: 's2', bytes }).error?.code, 'NOT_FOUND');
  assert.equal(f.inspections(), 0);
  f.assign([f.author], 's2');
  assert.equal(f.rpc(f.author, 'siac42WordPreview', { ...f.target, sectionId: 's2', bytes }).error?.code, 'NOT_FOUND');
  f.author.grants.push({ ...f.author.grants[0], sectionId: 's2' });
  assert.equal(f.run(f.author, 'siac42WordPreview', { ...f.target, sectionId: 's2', bytes }).canConfirm, true);
});

test('el HMAC vincula vista, autor, digest, sección y revisiones; confirmación es de solo append', () => {
  const f = fixture(), bytes = documentBytes(p('Original')), view = f.preview(bytes);
  const cmd = f.confirmation(view, bytes);
  const before = f.events.length;
  assert.equal(f.rpc(f.ancestor, 'siac42WordConfirm', cmd).error?.code, 'CONFLICT');
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', { ...cmd, mode: 'replace' }).error?.code, 'INVALID_INPUT');
  for (const fields of [{ expectedRevision: cmd.expectedRevision + 1 }, { expectedSectionRevision: 0 }, { digest: '0'.repeat(64) }]) {
    assert.equal(f.rpc(f.author, 'siac42WordConfirm', { ...cmd, ...fields }).error?.code, 'CONFLICT');
  }
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', { ...cmd, bytes: documentBytes(p('Distinto')) }).error?.code, 'CONFLICT');
  assert.equal(f.events.length, before);
  f.run(f.author, 'siac42WordConfirm', cmd);
});

test('reintentos exactos se autorizan de nuevo y no repiten append ni reservan un ID si falla el commit', () => {
  const f = fixture(), bytes = documentBytes(p('Uno'));
  const cmd = f.confirmation(f.preview(bytes), bytes);
  const before = f.events.length;
  f.failNextCommit();
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', cmd).error?.code, 'INTERNAL');
  assert.equal(f.events.length, before);
  const first = f.run(f.author, 'siac42WordConfirm', cmd);
  assert.deepEqual(f.run(f.author, 'siac42WordConfirm', cmd), first);
  const bytes2 = documentBytes(p('Dos'));
  const second = f.confirmation(f.preview(bytes2), bytes2);
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', { ...second, operationId: cmd.operationId }).error?.code, 'CONFLICT');
  f.run(f.author, 'siac42WordConfirm', second);
  assert.deepEqual(f.entry().sections.get('s1').wordImports.map(item => item.blocks[0].inlines[0].text).join(','), 'Uno,Dos');
  assert.equal(f.events.length, before + 2);
  f.assign([f.other]);
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', cmd).error?.code, 'NOT_FOUND');
});

test('la segunda transacción detecta CAS de edición y revocaciones ocurridas durante la inspección', () => {
  const f = fixture(), bytes = documentBytes(p('Dato'));
  const cmd = f.confirmation(f.preview(bytes), bytes);
  f.afterNextDigest(() => f.assign([f.author], 's2'));
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', cmd).error?.code, 'CONFLICT');
  const fresh = f.confirmation(f.preview(bytes), bytes);
  f.afterNextDigest(() => { f.author.grants = []; });
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', fresh).error?.code, 'NOT_FOUND');
  assert.ok(!f.entry().sections.get('s1').wordImports);
});

test('muestra imágenes sin binarios, bloquea incorporaciones con pérdida y limita el tamaño del evento', () => {
  const f = fixture(), bytes = signed(rich());
  const view = f.preview(bytes);
  assert.equal(view.canConfirm, false);
  assert.equal(view.images.length, 2);
  assert.ok(view.images.every(image => !('bytes' in image)));
  assert.ok(view.warnings.some(warning => /custodia/i.test(warning)));
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', f.confirmation(view, bytes)).error?.code, 'WORD_IMAGES_UNAVAILABLE');
  const large = documentBytes(p('x'.repeat(159900)));
  const bigView = f.preview(large);
  assert.equal(bigView.canConfirm, false);
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', f.confirmation(bigView, large)).error?.code, 'LIMIT_REACHED');
  assert.equal(f.rpc(f.author, 'siac42WordPreview', { ...f.target, bytes: [1, 2, 3] }).error?.code, 'WORD_FORMAT');
  assert.ok(!f.entry().sections.get('s1').wordImports);
});

test('estructura congelada en el envío; la exportación anterior se bloquea antes de omitirla', () => {
  const f = fixture(), bytes = structuredDoc();
  f.run(f.author, 'siac42WordConfirm', f.confirmation(f.preview(bytes), bytes));
  const submitted = f.run(f.coord, 'workflowTransition', f.command({ transition: 'submit' }));
  const request = { reportId: f.target.reportId, editionId: submitted.editionId };
  const frozen = f.run(f.reviewer, 'workflowReadEdition', request).sections.find(s => s.id === 's1');
  assert.equal(frozen.wordImports[0].blocks[1].rows[0].cells[0].blocks[0].inlines[0].text, 'Celda');
  assert.ok(f.entry().workflow.editions.get(submitted.editionId).authors.has(f.author.journalActorKey));
  assert.equal(f.rpc(f.author, 'siac42WordPreview', { ...f.target, bytes }).error?.code, 'INVALID_STATE');
  assert.equal(f.rpc(f.coord, 'exportDocument', { ...request, format: 'docx' }).error?.code, 'EXPORT_UNAVAILABLE');
  f.run(f.reviewer, 'workflowTransition', f.command({ transition: 'return', observation: 'Revisar' }));
  const extra = documentBytes(p('Sólo después'));
  f.run(f.author, 'siac42WordConfirm', f.confirmation(f.preview(extra), extra));
  assert.equal(f.run(f.coord, 'workflowReadEdition', request).sections.find(s => s.id === 's1').wordImports.length, 1);
});

test('replay no admite añadir bytes, suplantar al autor o cambiar CAS de sección en un evento v3', () => {
  const f = fixture(), bytes = documentBytes(p('Dato'));
  f.run(f.author, 'siac42WordConfirm', f.confirmation(f.preview(bytes), bytes));
  for (const tamper of [
    event => { event.data.bytes = [0]; },
    event => { event.actor.email = f.other.journalActorKey; },
    event => { event.data.command.input.expectedSectionRevision = 0; },
    event => { event.data.blocks[0].inlines[0] = { kind: 'image', imageId: 'i1' }; },
  ]) {
    const journal = plain(f.events);
    tamper(journal.at(-1));
    assert.throws(() => f.gas.siacReplay_(journal), /Evento inválido/);
  }
});

test('acepta base64 canónico en preview y confirm; rechaza ambos, ninguno o base64 inválido', () => {
  const f = fixture(), bytes = structuredDoc();
  const base64 = Buffer.from(bytes.map(b => b & 255)).toString('base64');
  assert.equal(f.rpc(f.author, 'siac42WordPreview', { ...f.target, bytes, base64 }).error?.code, 'INVALID_INPUT');
  assert.equal(f.rpc(f.author, 'siac42WordPreview', { ...f.target }).error?.code, 'INVALID_INPUT');
  assert.equal(f.rpc(f.author, 'siac42WordPreview', { ...f.target, base64: 'not-base64!' }).error?.code, 'WORD_FORMAT');
  const view = f.run(f.author, 'siac42WordPreview', { ...f.target, base64 });
  assert.equal(view.canConfirm, true);
  assert.equal(view.digest, createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
  const confirmPayload = {
    ...f.target, mode: 'append',
    expectedRevision: view.expectedRevision,
    expectedSectionRevision: view.expectedSectionRevision,
    digest: view.digest, previewProof: view.previewProof,
    operationId: uuid(999),
  };
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', { ...confirmPayload, bytes, base64 }).error?.code, 'INVALID_INPUT');
  assert.equal(f.rpc(f.author, 'siac42WordConfirm', confirmPayload).error?.code, 'INVALID_INPUT');
  const receipt = f.run(f.author, 'siac42WordConfirm', { ...confirmPayload, base64 });
  assert.equal(receipt.blockCount, 3);
  assert.equal(f.entry().sections.get('s1').wordImports.length, 1);
});
