'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { deflateRawSync } = require('node:zlib');
const { zipStore } = require('../scripts/export-local-zip.cjs');

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const { createEvidenceStore, validateEvidence, validateEvidenceAsync } = require('../scripts/evidence-store.cjs');

function pdf(label = 'A') {
  const header = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Test (${label}) >>\nendobj\n`;
  return Buffer.from(`${header}xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \n` +
    `trailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n${header.length}\n%%EOF\n`);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);

// One frame and one scan; entropy contents are not decoded by this store.
const JPEG = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0011ff0022ffd9', 'hex');

function officeEntries(kind, options = {}) {
  const main = kind === 'word' ? 'word/document.xml' : 'xl/workbook.xml';
  const ns = kind === 'word' ? 'wordprocessingml' : 'spreadsheetml';
  const type = kind === 'word' ? 'wordprocessingml.document' : 'spreadsheetml.sheet';
  const root = kind === 'word' ? 'document' : 'workbook';
  return [
    ['[Content_Types].xml',
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Override PartName="/${main}" ContentType="${options.type || `application/vnd.openxmlformats-officedocument.${type}.main+xml`}"/>` +
      '</Types>'],
    ['_rels/.rels',
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" ` +
      `Target="${options.target || main}"${options.mode ? ` TargetMode="${options.mode}"` : ''}/></Relationships>`],
    [main, options.xml ||
      `<?xml version="1.0" encoding="UTF-8"?><p:${root} xmlns:p="http://schemas.openxmlformats.org/${ns}/2006/main"><p:item/></p:${root}>`],
    ...(options.extra || [])
  ];
}

// Build a DEFLATE ZIP independently from the validator, using CRCs from the existing ZIP writer.
function deflatedZip(entries) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const bytes = Buffer.from(value);
    const data = deflateRawSync(bytes);
    const encoded = Buffer.from(name);
    const base = zipStore([[name, bytes]]);
    const local = Buffer.from(base.subarray(0, 30));
    const central = Buffer.from(base.subarray(30 + encoded.length + bytes.length, -22 - encoded.length));
    local.writeUInt16LE(0x0808, 6);
    local.writeUInt16LE(8, 8);
    local.fill(0, 14, 26);
    central.writeUInt16LE(0x0808, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(offset, 42);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    central.copy(descriptor, 4, 16, 28);
    locals.push(local, encoded, data, descriptor);
    directory.push(central, encoded);
    offset += local.length + encoded.length + data.length + descriptor.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function expected(bytes, mimeType) {
  return { sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length, mimeType };
}

async function testRoot() {
  // Disposable, private fixture outside the worktree; no test touches a configured store.
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'siac3-store-test-')), 'evidence');
  if (process.platform === 'win32') await createEvidenceStore({ root, windowsCreate: true });
  return root;
}

test('detects bounded PDF, PNG, JPEG, DOCX STORE and XLSX DEFLATE independently of hints', () => {
  for (const [fileName, bytes, mimeType] of [
    ['a.PDF', pdf(), PDF], ['p.png', PNG, 'image/png'], ['j.jpeg', JPEG, 'image/jpeg'],
    ['w.docx', zipStore(officeEntries('word')), DOCX], ['s.xlsx', deflatedZip(officeEntries('xl')), XLSX]
  ]) {
    assert.deepEqual(validateEvidence(bytes), expected(bytes, mimeType), fileName);
    assert.deepEqual(validateEvidence(bytes, { fileName, mimeType: 'application/octet-stream' }), expected(bytes, mimeType));
  }
  assert.deepEqual(validateEvidence(JPEG, { fileName: 'photo.jpg', mimeType: 'IMAGE/JPEG' }), expected(JPEG, 'image/jpeg'));
});

test('rejects hints contradicting the real type, path-like names, and oversize uploads', () => {
  for (const hints of [
    { fileName: 'renamed.xlsx' }, { fileName: 'active.svg' }, { fileName: '../a.pdf' },
    { fileName: 'windows\\a.pdf' }, { mimeType: 'image/png' }, { mimeType: 'text/plain' }
  ]) assert.throws(() => validateEvidence(pdf(), hints), { code: 'EVIDENCE_TYPE_MISMATCH' });
  assert.deepEqual(validateEvidence(pdf(), { fileName: 'filename', mimeType: PDF }), expected(pdf(), PDF));
  assert.throws(() => validateEvidence(pdf(), { maxBytes: 10 }), { code: 'EVIDENCE_SIZE' });
  assert.throws(() => validateEvidence(Buffer.alloc(8 * 1024 * 1024 + 1)), { code: 'EVIDENCE_SIZE' });
  assert.throws(() => validateEvidence(pdf(), { maxBytes: 8 * 1024 * 1024 + 1 }), { code: 'EVIDENCE_CONFIG' });
  assert.throws(() => validateEvidence(Buffer.alloc(0)), { code: 'EVIDENCE_SIZE' });
});

test('rejects truncated, magic-only, or structurally invalid images, PDF and SVG', () => {
  const changedPng = Buffer.from(PNG);
  changedPng[15] ^= 1;
  const invalidPdf = Buffer.from(pdf().toString().replace(/startxref\n\d+/, 'startxref\n0'));
  for (const bytes of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('%PDF-1.4\n%%EOF'),
    invalidPdf, pdf().subarray(0, -4), PNG.subarray(0, -1), changedPng,
    Buffer.concat([PNG, Buffer.from('suffix')]), JPEG.subarray(0, -1),
    Buffer.from('ffd8ffd9', 'hex'), Buffer.concat([JPEG, Buffer.from('suffix')])
  ]) assert.throws(() => validateEvidence(bytes), { code: 'EVIDENCE_FORMAT' }, bytes.subarray(0, 12).toString('hex'));
});

test('PDF requires a classic xref trailer', () => {
  const noTrailer = Buffer.from(pdf().toString().replace('trailer\n<< /Size 2 /Root 1 0 R >>\n', ''));
  assert.throws(() => validateEvidence(noTrailer), { code: 'EVIDENCE_FORMAT' });
});

function pdfStream() {
  const start = '%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  const stream = '2 0 obj\n<< /Size 1 /Type /XRef /W [1 2 1] /Length 4 >>\nstream\nABCD\nendstream\nendobj\n';
  return Buffer.from(`${start}${stream}startxref\n${start.length}\n%%EOF\n`);
}

test('PDF validates all classic xref rows and the final trailer dictionary closure', () => {
  for (const invalid of [
    pdf().toString().replace('0000000009 00000 n ', 'invalid row!'),
    pdf().toString().replace('0 2\n', '0 3\n'),
    pdf().toString().replace('/Size 2', '/Info << /Size 2 >>'),
    pdf().toString().replace('/Root 1 0 R >>', '/Root 1 0 R << >>')
  ]) assert.throws(() => validateEvidence(Buffer.from(invalid)), { code: 'EVIDENCE_FORMAT' });
});

test('PDF verifies xref stream dictionary, declared length and closing endstream/endobj', () => {
  assert.deepEqual(validateEvidence(pdfStream()), expected(pdfStream(), PDF));
  for (const invalid of [
    pdfStream().toString().replace('/Length 4', '/Length 3'),
    pdfStream().toString().replace('endstream\n', ''),
    pdfStream().toString().replace('endstream\nendobj', 'endstream\nnot-an-endobj'),
    pdfStream().toString().replace('/Type /XRef', '/Info (/Type /XRef)'),
    pdfStream().toString().replace('/W [1 2 1]', '/W [0 0 0]')
  ]) assert.throws(() => validateEvidence(Buffer.from(invalid)), { code: 'EVIDENCE_FORMAT' });
});

test('PNG counts even an empty IDAT in chunk order', () => {
  const emptyIdat = Buffer.from('000000004944415435af061e', 'hex');
  const textChunk = Buffer.from('00000003744558746b0076cb04f390', 'hex');
  const disordered = Buffer.concat([PNG.subarray(0, 33), emptyIdat, textChunk, PNG.subarray(33)]);
  assert.throws(() => validateEvidence(disordered), { code: 'EVIDENCE_FORMAT' });
});

test('rejects generic ZIP, wrong OOXML roots, macros, ambiguous names, and unsafe expansion', () => {
  for (const entries of [
    [['random.txt', 'hello']],
    officeEntries('word', { xml: '<not-a-document/>' }),
    officeEntries('xl', { xml: '<!DOCTYPE workbook [<!ENTITY x SYSTEM "file:///ignore">]><workbook/>' }),
    officeEntries('word', { type: 'application/vnd.ms-word.document.macroEnabled.main+xml' }),
    officeEntries('word', { extra: [['word/vbaProject.bin', 'macro']] }),
    officeEntries('xl', { extra: [['xl/macrosheets/sheet1.xml', '<x/>']] }),
    officeEntries('xl', { extra: [['xl/WORKBOOK.XML', '<x/>']] }),
    officeEntries('xl', { extra: [['xl/../outside.xml', '<x/>']] }),
    officeEntries('xl', { target: 'https://example.invalid/workbook.xml', mode: 'External' })
  ]) assert.throws(() => validateEvidence(zipStore(entries)), { code: 'EVIDENCE_FORMAT' });
  const damaged = zipStore(officeEntries('word'));
  damaged[60] ^= 1;
  assert.throws(() => validateEvidence(damaged), { code: 'EVIDENCE_FORMAT' });
  const oversized = [['word/large.xml', Buffer.alloc(8 * 1024 * 1024 + 1)]];
  assert.throws(() => validateEvidence(deflatedZip(officeEntries('word', { extra: oversized }))), { code: 'EVIDENCE_FORMAT' });
});

test('rejects noncanonical OOXML package relationship typing', () => {
  const entries = officeEntries('word');
  entries[0][1] = entries[0][1].replace('application/vnd.openxmlformats-package.relationships+xml', 'text/plain');
  assert.throws(() => validateEvidence(zipStore(entries)), { code: 'EVIDENCE_FORMAT' });
});

test('rejects macro relationships outside the main OPC relationship file', () => {
  const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" ' +
    'Target="custom.bin"/></Relationships>';
  const extra = [['word/_rels/document.xml.rels', rels], ['word/custom.bin', 'synthetic']];
  assert.throws(() => validateEvidence(zipStore(officeEntries('word', { extra }))), { code: 'EVIDENCE_FORMAT' });
});

test('OOXML namespace scopes restore shadowed prefixes and bound cumulative declarations', () => {
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const valid = `<p:document xmlns:p="${ns}" xmlns:q="urn:outer">` +
    '<p:e xmlns:p="urn:inner" xmlns:r="urn:outer" q:a="1" p:a="2"/><p:e q:a="1" p:a="2"/></p:document>';
  assert.equal(validateEvidence(zipStore(officeEntries('word', { xml: valid }))).mimeType, DOCX);
  assert.throws(() => validateEvidence(zipStore(officeEntries('word', { xml: valid.replace('/><p:e q:', '/><r:e q:') }))),
    { code: 'EVIDENCE_FORMAT' });
  const declarations = Array.from({ length: 40 }, (_, depth) => `<p:e ${
    Array.from({ length: 110 }, (_, i) => `xmlns:n${depth}x${i}="urn:ns:${depth}:${i}"`).join(' ')}>`).join('');
  const excessive = `<p:document xmlns:p="${ns}">${declarations}${'</p:e>'.repeat(40)}</p:document>`;
  assert.throws(() => validateEvidence(zipStore(officeEntries('word', { xml: excessive }))), { code: 'EVIDENCE_FORMAT' });
});

test('async parser returns the same manifest, yields to the event loop and rejects excess in-flight work', async () => {
  assert.equal(typeof validateEvidenceAsync, 'function');
  const bytes = deflatedZip(officeEntries('xl'));
  const work = validateEvidenceAsync(bytes, { fileName: 'x.xlsx' });
  const more = validateEvidenceAsync(pdf());
  await assert.rejects(validateEvidenceAsync(pdf()), { code: 'EVIDENCE_BUSY' });
  const first = await Promise.race([work.then(() => 'worker'), new Promise(resolve => setImmediate(() => resolve('main')))]);
  assert.equal(first, 'main');
  assert.deepEqual(await work, expected(bytes, XLSX));
  assert.deepEqual(await more, expected(pdf(), PDF));
  await assert.rejects(validateEvidenceAsync(Buffer.from('<svg/>')), { code: 'EVIDENCE_FORMAT' });
  assert.deepEqual(await validateEvidenceAsync(pdf()), expected(pdf(), PDF));
});

test('stage accepts only the exact server-issued verification, and rechecks bytes and hints', async () => {
  const store = await createEvidenceStore({ root: await testRoot() });
  const verifiedManifest = await validateEvidenceAsync(pdf());
  const storageId = randomUUID();
  await assert.rejects(store.stage({ storageId, bytes: pdf(), verifiedManifest: { ...verifiedManifest } }),
    { code: 'EVIDENCE_MANIFEST' });
  await assert.rejects(store.stage({ storageId, bytes: pdf('X'), verifiedManifest }), { code: 'EVIDENCE_MANIFEST' });
  await assert.rejects(store.stage({ storageId, bytes: pdf(), fileName: 'x.docx', verifiedManifest }),
    { code: 'EVIDENCE_TYPE_MISMATCH' });
  // Two validator slots are occupied: capability-based stage and its identical
  // claim-based retry must not need another parser run.
  const parses = [validateEvidenceAsync(pdf('1')), validateEvidenceAsync(pdf('2'))];
  const staged = await store.stage({ storageId, bytes: pdf(), verifiedManifest });
  assert.deepEqual(await store.stage({ storageId, bytes: pdf() }), staged);
  await Promise.all(parses);
});

test('Windows ACL verifier denies additional principals, unsafe inheritance and unverifiable output', async () => {
  const { verifyWindowsEvidenceRoot } = require('../scripts/evidence-windows-acl.cjs');
  const sid = 'S-1-5-21-1-2-3-1000';
  const allow = (identity, flags = 3) => ({ sid: identity, flags, type: 0, mask: 0x1f01ff });
  const root = { owner: sid, protected: true, present: true, rules: [
    allow(sid), allow('S-1-5-18'), allow('S-1-5-32-544')
  ] };
  const child = { ...root, protected: false, rules: [allow(sid, 16)] };
  const literal = "C:\\private\\x' [archive] $name";
  const run = (output, provision = false) => async (_exe, args, options) => {
    assert.ok(args.includes('-EncodedCommand'));
    assert.ok(!args.some(arg => arg.includes(literal)));
    assert.equal(options.env.SIAC_EVIDENCE_ACL_PATH, literal);
    assert.equal(options.env.SIAC_EVIDENCE_ACL_CREATE, provision ? '1' : '0');
    assert.equal(options.shell, false);
    return { stdout: typeof output === 'string' ? output : JSON.stringify(output) };
  };
  await verifyWindowsEvidenceRoot(literal, { run: run({ sid, root, children: [child] }, true), create: true });
  for (const output of [
    { sid, root: { ...root, owner: 'S-1-5-18' }, children: [] },
    { sid, root: { ...root, protected: false }, children: [] },
    { sid, root: { ...root, present: false }, children: [] },
    { sid, root: { ...root, rules: [...root.rules, allow('S-1-5-21-1-2-3-2000')] }, children: [] },
    { sid, root: { ...root, rules: [...root.rules, { ...allow(sid), type: 5 }] }, children: [] },
    { sid, root, children: [{ ...child, rules: [allow('S-1-1-0', 16)] }] },
    'not a security descriptor'
  ]) await assert.rejects(verifyWindowsEvidenceRoot(literal, { run: run(output) }), { code: 'EVIDENCE_ACL' });
  await assert.rejects(verifyWindowsEvidenceRoot(literal, { run: async () => { throw Error('access denied'); } }),
    { code: 'EVIDENCE_ACL' });
});

test('on Windows a missing root is not created without explicit protected provisioning', {
  skip: process.platform !== 'win32'
}, async () => {
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'siac3-store-acl-test-')), 'only-pilot');
  await assert.rejects(createEvidenceStore({ root }), { code: 'EVIDENCE_ACL' });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
  const store = await createEvidenceStore({ root, windowsCreate: true });
  const manifest = await store.stage({ storageId: randomUUID(), bytes: pdf() });
  assert.deepEqual(await (await createEvidenceStore({ root })).read(manifest), pdf());
});

test('only uses exact UUIDs and a configured root outside the served project', async () => {
  await assert.rejects(createEvidenceStore({ root: path.resolve(__dirname, '..') }), { code: 'EVIDENCE_CONFIG' });
  await assert.rejects(createEvidenceStore({ root: 'relative' }), { code: 'EVIDENCE_CONFIG' });
  const store = await createEvidenceStore({ root: await testRoot() });
  for (const storageId of ['../a.pdf', path.resolve(__filename), randomUUID().toUpperCase(),
    '10000000-0000-1000-a000-000000000000']) {
    await assert.rejects(store.stage({ storageId, bytes: pdf() }), { code: 'EVIDENCE_STORAGE_ID' });
    await assert.rejects(store.read({ storageId, ...expected(pdf(), PDF) }), { code: 'EVIDENCE_STORAGE_ID' });
  }
});

test('same-key retries across store instances reuse the immutable physical blob', async () => {
  const root = await testRoot();
  const storageId = randomUUID();
  const store = await createEvidenceStore({ root });
  const manifest = await store.stage({ storageId, bytes: pdf(), fileName: 'a.pdf', mimeType: PDF });
  assert.deepEqual(manifest, { storageId, ...expected(pdf(), PDF) });
  const file = path.join(root, `${storageId}.blob`);
  const before = await fs.stat(file);
  const reopened = await createEvidenceStore({ root });
  assert.deepEqual(await reopened.stage({ storageId, bytes: pdf() }), manifest);
  await assert.rejects(reopened.stage({ storageId, bytes: pdf('Z') }), { code: 'EVIDENCE_CONFLICT' });
  assert.deepEqual(await reopened.read(manifest), pdf());
  assert.equal((await fs.stat(file)).ino, before.ino);
  assert.deepEqual((await reopened.reconcile([manifest])).staging, []);
  if (process.platform !== 'win32') {
    assert.equal(before.mode & 0o077, 0);
    assert.equal((await fs.stat(root)).mode & 0o077, 0);
    assert.equal((await fs.stat(path.join(root, `${storageId}.claim`))).mode & 0o077, 0);
  }
});

test('concurrent instances can agree on identical bytes, but distinct content cannot win twice', async () => {
  const root = await testRoot();
  const stores = await Promise.all([createEvidenceStore({ root }), createEvidenceStore({ root })]);
  const storageId = randomUUID();
  const same = await Promise.all(stores.map(store => store.stage({ storageId, bytes: pdf() })));
  assert.deepEqual(same[0], same[1]);
  const nextId = randomUUID();
  const contenders = [pdf('A'), pdf('B')];
  const results = await Promise.allSettled(stores.map((store, i) => store.stage({ storageId: nextId, bytes: contenders[i] })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  assert.equal(results[1 - winner].reason.code, 'EVIDENCE_CONFLICT');
  assert.deepEqual(await stores[1 - winner].read(results[winner].value), contenders[winner]);
});

test('rechecks the claim if a competing writer publishes during the initial missing-claim probe', async t => {
  const root = await testRoot();
  const storageId = randomUUID();
  const store = await createEvidenceStore({ root });
  const contender = await createEvidenceStore({ root });
  const claim = path.join(root, `${storageId}.claim`);
  const stat = fs.lstat;
  let winner;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    try {
      return await stat(file, ...args);
    } catch (error) {
      if (file === claim && error.code === 'ENOENT' && !winner) {
        winner = contender.stage({ storageId, bytes: pdf('W') });
        await winner;
      }
      throw error;
    }
  });
  await assert.rejects(store.stage({ storageId, bytes: pdf('L') }), { code: 'EVIDENCE_CONFLICT' });
  assert.deepEqual(await store.read(await winner), pdf('W'));
});

test('torn blob is never readable and the durable claim allows only the same bytes after restart', async () => {
  const root = await testRoot();
  const storageId = randomUUID();
  const manifest = { storageId, ...expected(pdf(), PDF) };
  const error = new Error('synthetic interruption in middle of blob write');
  const interrupted = await createEvidenceStore({
    root, checkpoint(event) { if (event === 'blob-partial') throw error; }
  });
  await assert.rejects(interrupted.stage({ storageId, bytes: pdf() }), error);
  const reopened = await createEvidenceStore({ root });
  await assert.rejects(reopened.read(manifest), { code: 'EVIDENCE_MISSING' });
  const report = await reopened.reconcile([manifest]);
  assert.deepEqual(report.missing, [storageId]);
  assert.ok(report.staging.includes(`${storageId}.claim`));
  const partial = report.staging.find(name => name.startsWith(`${storageId}.`) && name.endsWith('.part'));
  const bytesWritten = (await fs.stat(path.join(root, partial))).size;
  assert.ok(bytesWritten > 0 && bytesWritten < manifest.byteLength);
  await assert.rejects(reopened.stage({ storageId, bytes: pdf('X') }), { code: 'EVIDENCE_CONFLICT' });
  assert.deepEqual(await reopened.stage({ storageId, bytes: pdf() }), manifest);
  assert.deepEqual(await reopened.read(manifest), pdf());
  assert.ok((await reopened.reconcile([manifest])).staging.includes(partial));
});

test('partial batch keeps historical files and reports orphan, missing and corrupt separately', async () => {
  const root = await testRoot();
  const store = await createEvidenceStore({ root });
  const historical = await store.stage({ storageId: randomUUID(), bytes: pdf('H') });
  const damaged = await store.stage({ storageId: randomUUID(), bytes: pdf('D') });
  const missing = { storageId: randomUUID(), ...expected(pdf('M'), PDF) };
  const orphan = { storageId: randomUUID(), ...expected(pdf('O'), PDF) };
  const error = new Error('synthetic acknowledgement loss after atomic publication');
  const uncertain = await createEvidenceStore({
    root, checkpoint(event) { if (event === 'blob-published') throw error; }
  });
  await assert.rejects(uncertain.stage({ storageId: orphan.storageId, bytes: pdf('O') }), error);
  await fs.writeFile(path.join(root, `${damaged.storageId}.blob`), pdf('Z')); // same length, wrong digest
  const reopened = await createEvidenceStore({ root });
  const report = await reopened.reconcile([historical, missing, damaged]);
  assert.equal(report.atomic, false);
  assert.deepEqual(report.confirmed, [historical.storageId]);
  assert.deepEqual(report.missing, [missing.storageId]);
  assert.deepEqual(report.corrupt, [damaged.storageId]);
  assert.deepEqual(report.orphans, [{ storageId: orphan.storageId, status: 'intact' }]);
  await assert.rejects(reopened.read(damaged), { code: 'EVIDENCE_CORRUPT' });
  await assert.rejects(reopened.stage({ storageId: damaged.storageId, bytes: pdf('D') }), { code: 'EVIDENCE_CORRUPT' });
  assert.deepEqual(await reopened.stage({ storageId: orphan.storageId, bytes: pdf('O') }), orphan);
  assert.deepEqual(await reopened.read(historical), pdf('H'));
  await assert.rejects(reopened.reconcile(undefined), { code: 'EVIDENCE_MANIFEST' });
  await assert.rejects(reopened.reconcile([historical, historical]), { code: 'EVIDENCE_MANIFEST' });
});

test('reconcile reports absent or divergent claims without discarding authoritative historical blobs', async () => {
  const root = await testRoot();
  const store = await createEvidenceStore({ root });
  const legacy = Buffer.from('%PDF-1.4\nfixture accepted by an older validator');
  assert.throws(() => validateEvidence(legacy), { code: 'EVIDENCE_FORMAT' });
  const historical = { storageId: randomUUID(), ...expected(legacy, PDF) };
  await fs.writeFile(path.join(root, `${historical.storageId}.blob`), legacy, { mode: 0o600 });
  const divergent = await store.stage({ storageId: randomUUID(), bytes: pdf('A') });
  const wrongClaim = { storageId: divergent.storageId, ...expected(pdf('B'), PDF) };
  await fs.writeFile(path.join(root, `${divergent.storageId}.claim`), JSON.stringify(wrongClaim));
  assert.deepEqual(await store.read(historical), legacy);
  assert.deepEqual(await store.read(divergent), pdf('A'));
  const report = await store.reconcile([historical, divergent]);
  assert.deepEqual(report.confirmed.sort(), [historical.storageId, divergent.storageId].sort());
  assert.equal(report.claimIssues.length, 2);
  const issuesById = new Map(report.claimIssues.map(({ storageId, ...issue }) => [storageId, issue]));
  assert.deepEqual(issuesById, new Map([
    [historical.storageId, { status: 'missing' }],
    [divergent.storageId, { status: 'mismatch' }]
  ]));
});

test('stage does not adopt an existing or torn blob when its claim is missing', async () => {
  const root = await testRoot();
  const store = await createEvidenceStore({ root });
  for (const extension of ['blob', `blob.${randomUUID()}.part`]) {
    const storageId = randomUUID();
    await fs.writeFile(path.join(root, `${storageId}.${extension}`), pdf(), { mode: 0o600 });
    await assert.rejects(store.stage({ storageId, bytes: pdf() }), { code: 'EVIDENCE_CORRUPT' });
    await assert.rejects(fs.lstat(path.join(root, `${storageId}.claim`)), { code: 'ENOENT' });
  }
});

test('competing writers with identical bytes cannot reserve different command fingerprints', async () => {
  const root = await testRoot();
  const stores = await Promise.all([createEvidenceStore({ root }), createEvidenceStore({ root })]);
  const storageId = randomUUID();
  const fingerprints = ['a'.repeat(64), 'b'.repeat(64)];
  const request = { storageId, bytes: pdf() };
  const results = await Promise.allSettled(stores.map((store, index) =>
    store.stage({ ...request, commandFingerprint: fingerprints[index] })));
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results[1 - winner].reason.code, 'EVIDENCE_CONFLICT');

  const reopened = await createEvidenceStore({ root });
  await assert.rejects(reopened.stage(request), { code: 'EVIDENCE_CONFLICT' });
  const manifest = { storageId, ...expected(pdf(), PDF) };
  assert.deepEqual(await reopened.stage({ ...request, commandFingerprint: fingerprints[winner] }), manifest);
  const report = await reopened.reconcile([manifest]);
  assert.deepEqual(report.claimIssues, []);
  assert.doesNotMatch(JSON.stringify(report), /commandFingerprint|[ab]{64}/);
});

test('legacy byte-only claims do not authorize a normalized command, but the historical manifest still serves reads',
  async () => {
    const root = await testRoot();
    const store = await createEvidenceStore({ root });
    const request = { storageId: randomUUID(), bytes: pdf() };
    const manifest = await store.stage(request);
    const reopened = await createEvidenceStore({ root });
    await assert.rejects(reopened.stage({ ...request, commandFingerprint: 'a'.repeat(64) }), { code: 'EVIDENCE_CONFLICT' });
    assert.deepEqual(await reopened.read(manifest), pdf());
    assert.deepEqual((await reopened.reconcile([manifest])).confirmed, [manifest.storageId]);
  });

test('read rejects a wrong size or MIME; a lowered upload limit does not hide historical blobs', async () => {
  const root = await testRoot();
  const store = await createEvidenceStore({ root });
  const manifest = await store.stage({ storageId: randomUUID(), bytes: pdf() });
  await assert.rejects(store.read({ ...manifest, byteLength: 1 }), { code: 'EVIDENCE_CORRUPT' });
  await assert.rejects(store.read({ ...manifest, mimeType: 'image/png' }), { code: 'EVIDENCE_CORRUPT' });
  const smaller = await createEvidenceStore({ root, maxBytes: 1 });
  await assert.rejects(smaller.stage({ storageId: randomUUID(), bytes: pdf() }), { code: 'EVIDENCE_SIZE' });
  assert.deepEqual(await smaller.read(manifest), pdf());
});

test('rejects junctions and nonregular objects instead of resolving them as custodied files', async () => {
  const root = await testRoot();
  const store = await createEvidenceStore({ root });
  const storageId = randomUUID();
  const outside = path.join(path.dirname(root), 'external');
  await fs.mkdir(outside, { mode: 0o700 });
  await fs.writeFile(path.join(outside, 'outside.pdf'), pdf(), { mode: 0o600 });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(outside, path.join(root, `${storageId}.blob`), linkType);
  const manifest = { storageId, ...expected(pdf(), PDF) };
  await assert.rejects(store.read(manifest), { code: 'EVIDENCE_CORRUPT' });
  await assert.rejects(store.stage({ storageId, bytes: pdf() }), { code: 'EVIDENCE_CORRUPT' });
  assert.deepEqual((await store.reconcile([manifest])).corrupt, [storageId]);
  const alias = path.join(path.dirname(root), 'alias');
  await fs.symlink(root, alias, linkType);
  await assert.rejects(createEvidenceStore({ root: alias }), { code: 'EVIDENCE_CONFIG' });
});
