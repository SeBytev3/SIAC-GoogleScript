'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { docx, rich, rel, p, w, wordMime, image, png } = require('./fixtures/siac42-word.cjs');

const source = join(__dirname, '../profiles/gmail42/src/Siac42Word.gs');
const digest = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const gasBytes = bytes => Array.from(bytes, byte => byte << 24 >> 24);
const plain = value => JSON.parse(JSON.stringify(value));
function moduleUnderTest() {
  let digests = 0;
  const sandbox = vm.createContext({
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest(algorithm, bytes) {
        digests++;
        assert.equal(algorithm, 'sha256');
        assert.ok(Array.isArray(bytes) && bytes.every(byte => Number.isInteger(byte) && byte >= -128 && byte <= 127));
        return gasBytes(Buffer.from(digest(bytes), 'hex'));
      }
    }
  });
  assert.ok(existsSync(source), 'falta el módulo Word GAS V8');
  vm.runInContext(readFileSync(source, 'utf8'), sandbox, { filename: source });
  return { api: vm.runInContext('Siac42Word_', sandbox), digestCalls: () => digests };
}

test('extrae DOCX deflate real: encabezado, lista, tabla, ancla e imágenes en orden sin bytes públicos', () => {
  const { api } = moduleUnderTest();
  const bytes = rich();
  const view = plain(api.inspect(gasBytes(bytes)));
  assert.equal(view.digest, digest(bytes));
  assert.equal(view.schemaVersion, 1);
  const [heading, list, table, paragraph] = view.blocks;
  assert.equal(view.blocks.length, 4);
  assert.equal(heading.kind, 'heading');
  assert.equal(heading.level, 2);
  assert.deepEqual(heading.inlines, [{ kind: 'bookmark', name: 'Inicio' }, { kind: 'text', text: 'Autoevaluación & 𝄞' }]);
  assert.equal(list.kind, 'listItem');
  assert.deepEqual(list.list, { id: '2', level: 1, format: 'decimal', label: '%2.', start: 2 });
  assert.deepEqual(list.inlines, [{ kind: 'text', text: 'Dato\tfinal\n' }]);
  assert.equal(table.kind, 'table');
  assert.equal(table.rows[0].cells[1].blocks[0].inlines[0].text, 'B');
  assert.deepEqual(paragraph.inlines[0], { kind: 'reference', anchor: 'Inicio', inlines: [{ kind: 'text', text: 'Regresar' }] });
  assert.deepEqual(paragraph.inlines.slice(1).map(item => [item.kind, item.imageId, item.alt, item.widthEmu, item.heightEmu]),
    [['image', 'i2', 'Gráfica', 1000, 2000], ['image', 'i3', 'Gráfica', 1000, 2000]]);
  assert.deepEqual(view.images.map(item => [item.id, item.mimeType, item.widthPx, item.heightPx]),
    [['i2', 'image/png', 1, 1], ['i3', 'image/jpeg', 1, 1]]);
  for (const media of view.images) {
    assert.match(media.digest, /^[a-f0-9]{64}$/);
    assert.equal(media.bytes, undefined);
    assert.equal(media.target, undefined);
  }
  assert.equal(api.inspect(Array.from(docx({ stored: true }))).blocks[0].inlines[0].text, 'Síntesis');
});

test('rechaza relaciones externas, locales irresolubles, duplicidades y formatos activos sin acceso a red', () => {
  const { api } = moduleUnderTest();
  for (const sample of [
    docx({ documentRels: rel('r2', 'hyperlink', 'https://example.invalid/doc', 'External') }),
    docx({ documentRels: rel('r2', 'image', 'https://example.invalid/plot.png') }),
    docx({ documentRels: rel('r2', 'image', '../word/media/plot.png'), extra: [['word/media/plot.png', png]] }),
    docx({ documentRels: rel('r2', 'image', 'media/plot.png') + rel('r2', 'image', 'media/plot.png'),
      extra: [['word/media/plot.png', png]] }),
    docx({ body: '<w:p><w:hyperlink w:anchor="missing"><w:r><w:t>x</w:t></w:r></w:hyperlink></w:p>' }),
    docx({ body: '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:p>' }),
    docx({ body: '<w:p><w:r><w:object/></w:r></w:p>' }),
    docx({ body: '<w:p><w:ins><w:r><w:t>Cambio</w:t></w:r></w:ins></w:p>' }),
    docx({ editMain: text => text.replace('<w:document', '<!DOCTYPE document [<!ENTITY x SYSTEM "https://example.invalid">]><w:document') }),
    docx({ extra: [['word/vbaProject.bin', 'synthetic']] }),
    docx({ body: `<w:p>${image('i2')}</w:p>`, documentRels: rel('i2', 'image', 'media/plot.png'),
      extra: [['word/media/plot.png', Buffer.from('not a png')]] }),
    docx({ extra: [['WORD/DOCUMENT.XML', '<duplicate/>']] }),
    docx({ overrides: `<Override PartName="/word/styles.xml" ContentType="${wordMime}.styles+xml"/>`,
      extra: [['word/styles.xml', `<w:styles xmlns:w="${w}"/>`]] })
  ]) assert.throws(() => api.inspect(gasBytes(sample)), { code: 'WORD_FORMAT' });
});

test('rechaza límites de bytes, miembro, XML y CRC antes de entregar vista o SHA original', () => {
  const { api, digestCalls } = moduleUnderTest();
  const corrupted = docx({ stored: true });
  corrupted[corrupted.indexOf(Buffer.from('Síntesis'))] ^= 1; // ZIP CRC no coincide
  assert.throws(() => api.inspect(gasBytes(corrupted)), { code: 'WORD_FORMAT' });
  assert.throws(() => api.inspect(new Array(api.limits.archiveBytes + 1)), { code: 'WORD_LIMIT' });
  assert.throws(() => api.inspect(gasBytes(docx({ body: p('x'.repeat(api.limits.memberBytes + 1)) }))), { code: 'WORD_LIMIT' });
  assert.throws(() => api.inspect(gasBytes(docx({ body: p('x'.repeat(api.limits.documentXmlBytes + 1)) }))), { code: 'WORD_LIMIT' });
  assert.throws(() => api.inspect(gasBytes(docx({ body: p('x'.repeat(api.limits.textUnits + 1)) }))), { code: 'WORD_LIMIT' });
  assert.equal(digestCalls(), 0);
});

const target = { reportId: 'r-1', sectionId: 's-1' };
const stage = { ...target, stageId: 'stage-2' };
const user = { id: 'owner' };
function storage(initialBytes = gasBytes(rich())) {
  let revision = 7, bytes = initialBytes, writes = 0, transaction = false, stageReads = 0;
  const existing = [{ id: 'old', block: { kind: 'paragraph', inlines: [{ kind: 'text', text: 'No reemplazar' }] } }];
  const receipts = new Map(), plans = [];
  function auth(actor, key) {
    if (actor !== user || key.reportId !== target.reportId || key.sectionId !== target.sectionId) {
      throw Object.assign(new Error('No autorizado'), { code: 'DENIED' });
    }
  }
  const ports = {
    readTarget(actor, key) {
      auth(actor, key);
      return { revision };
    },
    readStage(actor, key) {
      auth(actor, key);
      stageReads++;
      if (key.stageId === stage.stageId && bytes) return { ...stage, bytes };
      return null;
    },
    withAppendTransaction(actor, key, work) {
      auth(actor, key);
      assert.equal(transaction, false);
      transaction = true;
      try {
        return work({
          revision, receipt: receipts.get(key.operationId),
          appendBlocks(plan) {
            assert.equal(transaction, true);
            assert.equal(plan.binding.expectedRevision, revision);
            writes++;
            plans.push(plan);
            existing.push(...plan.blocks);
            revision++;
            const receipt = { binding: plan.binding, revision, blockCount: plan.blocks.length, imageCount: plan.images.length };
            receipts.set(key.operationId, receipt);
            return receipt;
          }
        });
      } finally {
        transaction = false;
      }
    }
  };
  return { ports, existing, plans, writes: () => writes, stageReads: () => stageReads,
    setStage(value) { bytes = value; }, advance() { revision++; } };
}

test('preview lee sin escribir; confirm exige append explícito y produce un recibo idempotente sin imágenes crudas', () => {
  const { api } = moduleUnderTest();
  const data = storage();
  const preview = api.preview(data.ports, user, stage);
  assert.equal(preview.expectedRevision, 7);
  assert.equal(preview.mode, 'append');
  assert.equal(preview.stageId, stage.stageId);
  assert.equal(data.writes(), 0);
  assert.equal(preview.images[0].bytes, undefined);
  const req = { ...stage, mode: 'append', digest: preview.digest, expectedRevision: 7, operationId: 'op-1' };
  assert.throws(() => api.confirm(data.ports, user, { ...req, mode: 'replace' }), { code: 'WORD_INPUT' });
  const applied = plain(api.confirm(data.ports, user, req));
  assert.deepEqual(applied, { ...req, revision: 8, blockCount: 4, imageCount: 2 });
  assert.equal(data.existing[0].id, 'old');
  assert.deepEqual(data.existing.slice(1).map(item => item.id), ['op-1:0', 'op-1:1', 'op-1:2', 'op-1:3']);
  assert.deepEqual(Buffer.from(data.plans[0].images[0].bytes), png);
  data.setStage(null); // recibo persistido, permite expirar los bytes del staging
  const readsBeforeRetry = data.stageReads();
  assert.deepEqual(plain(api.confirm(data.ports, user, req)), applied);
  assert.equal(data.stageReads(), readsBeforeRetry);
  assert.equal(data.writes(), 1);
  assert.throws(() => api.confirm(data.ports, user, { ...req, digest: '0'.repeat(64) }), { code: 'WORD_OPERATION_CONFLICT' });
  assert.throws(() => api.confirm(data.ports, user, { ...req, expectedRevision: 8 }), { code: 'WORD_OPERATION_CONFLICT' });
  assert.throws(() => api.confirm(data.ports, user, { ...req, stageId: 'stage-different' }), { code: 'WORD_OPERATION_CONFLICT' });
  assert.throws(() => api.confirm(data.ports, {}, req), { code: 'DENIED' });
});

test('al confirmar, no incorpora staging cambiado o inexistente, revisión obsoleta, ni acceso revocado', () => {
  const { api } = moduleUnderTest();
  const data = storage();
  assert.throws(() => api.preview(data.ports, {}, stage), { code: 'DENIED' });
  assert.equal(data.stageReads(), 0);
  const { digest: sha, expectedRevision } = api.preview(data.ports, user, stage);
  const req = { ...stage, mode: 'append', digest: sha, expectedRevision, operationId: 'op-1' };
  data.setStage(gasBytes(docx()));
  assert.throws(() => api.confirm(data.ports, user, req), { code: 'WORD_DIGEST' });
  data.setStage(null);
  assert.throws(() => api.confirm(data.ports, user, req), { code: 'WORD_STAGE' });
  const reads = data.stageReads();
  data.advance();
  assert.throws(() => api.confirm(data.ports, user, req), { code: 'WORD_REVISION' });
  assert.equal(data.stageReads(), reads);
  assert.equal(data.writes(), 0);
});

test('incorpora íntegro un párrafo de más de 6.000 unidades UTF-16 sin pasar por el guardado histórico', () => {
  const { api } = moduleUnderTest();
  const text = 'á'.repeat(3999) + '📘' + 'B'.repeat(6000);
  const data = storage(gasBytes(docx({ body: p(text) })));
  const preview = api.preview(data.ports, user, stage);
  const projected = Array.from(preview.blocks[0].inlines);
  assert.equal(projected.map(x => x.text).join(''), text);
  assert.ok(projected.every(x => x.kind === 'text' && x.text.length <= api.limits.textRunUnits &&
    !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(x.text)));
  api.confirm(data.ports, user, { ...stage, mode: 'append', digest: preview.digest, expectedRevision: preview.expectedRevision,
    operationId: 'long' });
  assert.equal(data.existing[1].id, 'long:0');
  assert.equal(data.existing[1].block.inlines.map(x => x.text).join(''), text);
});
