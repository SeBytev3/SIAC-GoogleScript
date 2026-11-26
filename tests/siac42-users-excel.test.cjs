'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { deflateRawSync, inflateRawSync } = require('node:zlib');
const { zipStore } = require('../scripts/export-local-zip.cjs');

const root = path.resolve(__dirname, '..');
const source = 'profiles/gmail42/src/Siac42UsersExcel.gs';
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const P = 'http://schemas.openxmlformats.org/package/2006/relationships';
const T = 'http://schemas.openxmlformats.org/package/2006/content-types';
const sheet = 'xl/worksheets/sheet7.xml';
const head = ['Nombre', 'Correo', 'Roles', 'Programa (ID)', 'Informe (ID)', 'Sección (ID)'];
const json = x => JSON.parse(JSON.stringify(x));
const inline = (ref, text) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const row = (number, values) => `<row r="${number}">${values.map((v, i) =>
  v === undefined ? '' : inline(`${'ABCDEF'[i]}${number}`, v)).join('')}</row>`;

function entries(data = '', { shared, relation = 'worksheets/sheet7.xml', extra = [], types = '' } = {}) {
  return [
    ['[Content_Types].xml', `<Types xmlns="${T}">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/xl/workbook.xml" ContentType="${MIME}.main+xml"/>` +
      `<Override PartName="/${sheet}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
      (shared ? '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' : '') +
      types + '</Types>'],
    ['_rels/.rels', `<Relationships xmlns="${P}"><Relationship Id="rW" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<s:workbook xmlns:s="${S}" xmlns:ref="${R}"><s:sheets><s:sheet name="Padrón" sheetId="1" ref:id="rSheet"/></s:sheets></s:workbook>`],
    ['xl/_rels/workbook.xml.rels', `<Relationships xmlns="${P}"><Relationship Id="rSheet" Type="${R}/worksheet" Target="${relation}"/>` +
      (shared ? `<Relationship Id="rStr" Type="${R}/sharedStrings" Target="/xl/sharedStrings.xml"/>` : '') + '</Relationships>'],
    [sheet, `<worksheet xmlns="${S}"><sheetData>${row(1, head)}${data}</sheetData></worksheet>`],
    ...(shared ? [['xl/sharedStrings.xml', `<sst xmlns="${S}">${shared}</sst>`]] : []),
    ...extra,
  ];
}

function compress(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const raw = Buffer.from(text);
    const packed = deflateRawSync(raw);
    const single = zipStore([[name, raw]]);
    const start = 30 + Buffer.byteLength(name);
    const lh = Buffer.from(single.subarray(0, start));
    const ch = Buffer.from(single.subarray(start + raw.length, -22));
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(packed.length, 18);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(packed.length, 20);
    ch.writeUInt32LE(offset, 42);
    local.push(lh, packed);
    central.push(ch);
    offset += lh.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((sum, part) => sum + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function unzip(bytes) {
  const out = [];
  for (let offset = 0; bytes.readUInt32LE(offset) === 0x04034b50;) {
    const method = bytes.readUInt16LE(offset + 8);
    const start = offset + 30 + bytes.readUInt16LE(offset + 26);
    const name = bytes.toString('utf8', offset + 30, start);
    const from = start + bytes.readUInt16LE(offset + 28);
    offset = from + bytes.readUInt32LE(offset + 18);
    const slice = bytes.subarray(from, offset);
    out.push([name, method === 8 ? inflateRawSync(slice) : slice]);
  }
  return out;
}

// Adaptador del pequeño subconjunto XML de nuestras fixtures. La validación
// de formato, ZIP, DEFLATE, CRC y XML hostil usa el validador SIAC real.
function parseXml(xml) {
  const stack = [];
  let root;
  const decode = value => value.replace(/&(?:amp|lt|gt|apos|quot);/g, token =>
    ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&apos;': "'", '&quot;': '"' })[token]);
  const namespace = uri => ({ getURI: () => uri });
  for (const [token] of xml.matchAll(/<[^>]+>|[^<]+/g)) {
    if (token.startsWith('<?')) continue;
    if (token.startsWith('</')) { stack.pop(); continue; }
    const parent = stack.at(-1);
    if (!token.startsWith('<')) { if (parent) parent.text += decode(token); continue; }
    const qname = /^<([\w:.-]+)/.exec(token)[1];
    const attributes = [...token.matchAll(/([\w:.-]+)="([^"]*)"/g)];
    const ns = new Map(parent?.ns);
    for (const [, key, value] of attributes) {
      if (key === 'xmlns') ns.set('', value);
      else if (key.startsWith('xmlns:')) ns.set(key.slice(6), value);
    }
    const split = name => name.includes(':') ? name.split(':') : ['', name];
    const [prefix, local] = split(qname);
    const uri = ns.get(prefix) || '';
    const node = {
      ns, text: '', local, uri, children: [],
      getName: () => local, getNamespace: () => namespace(uri), getText: () => node.text,
      getChildren: () => node.children,
      getAttribute(name, n) {
        const hit = attributes.find(([, key]) => {
          const [p, l] = split(key);
          return l === name && (n ? p && ns.get(p) === n.getURI() : !p);
        });
        return hit ? { getValue: () => decode(hit[2]) } : null;
      },
    };
    if (parent) parent.children.push(node);
    else root = node;
    if (!token.endsWith('/>')) stack.push(node);
  }
  return { getRootElement: () => root };
}

function harness(users = []) {
  const saved = new Map();
  const admin = { id: 'admin-id', email: 'planeacion@gmail.com', active: true, epoch: 2, grants: [{ role: 'admin' }] };
  let sequence = 0;
  const state = { users, admin, at: 100, commits: [], unzips: 0, allowedPrograms: new Set(['prog']) };
  const blob = (value, type, name) => {
    const data = Buffer.from(value);
    return {
      getBytes: () => Array.from(data, b => b << 24 >> 24),
      getDataAsString: () => data.toString('utf8'),
      getName: () => name, getContentType: () => type,
    };
  };
  const Utilities = {
    DigestAlgorithm: { SHA_256: 'sha256' },
    computeDigest: (algorithm, bytes) => blob(createHash(algorithm).update(Buffer.from(bytes)).digest()).getBytes(),
    newBlob: blob,
    zip: (blobs, name) => blob(zipStore(blobs.map(b => [b.getName(), Buffer.from(b.getBytes())])), 'application/zip', name),
    unzip: packed => {
      state.unzips++;
      return unzip(Buffer.from(packed.getBytes())).map(([name, bytes]) => blob(bytes, '', name));
    },
    base64Encode: bytes => Buffer.from(bytes).toString('base64'),
  };
  const context = vm.createContext({ Utilities, XmlService: { parse: parseXml, getNamespace: uri => ({ getURI: () => uri }) } });
  for (const name of ['src/WorkspaceEvidenceValidation.gs', 'profiles/gmail/src/GmailOidc.gs',
    'profiles/gmail/src/GmailRegistry.gs', source]) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  assert.equal(typeof context.siac42UsersExcel_, 'function', 'falta el módulo de Excel SIAC 4.2');
  const tx = {
    principal: () => state.admin,
    listUsers: () => state.users,
    validateGrant: grant => state.allowedPrograms.has(grant.programId),
    getPreview: id => saved.get(id) || null,
    savePreview: preview => { assert.ok(!saved.has(preview.id)); saved.set(preview.id, json(preview)); return true; },
    commitPreview: ({ previewId, actorId, changes, receipt }) => {
      state.commits.push(json({ previewId, actorId, changes }));
      for (const change of changes) {
        const prior = state.users.find(user => user.id === change.id);
        const patch = { name: change.name, version: 'after',
          ...(Object.hasOwn(change, 'grants') ? { grants: change.grants } : {}) };
        if (prior) Object.assign(prior, patch);
        else state.users.push({ ...patch, email: change.email, id: 'new-id', status: 'pending' });
      }
      saved.get(previewId).receipt = json(receipt);
      return true;
    }
  };
  const deps = { ownerEmail: 'custodio@gmail.com', now: () => state.at,
    newPreviewId: () => `review_${String(++sequence).padStart(24, '0')}`, transaction: run => run(tx) };
  const api = context.siac42UsersExcel_(deps);
  return { api, state, tx, deps, validate: context.siacWorkspaceValidateEvidence_ };
}

const existing = (overrides = {}) => ({ id: 'known-id', email: 'known@gmail.com', name: 'Anterior',
  grants: [{ role: 'reader', programId: 'prog' }], status: 'bound', version: 'before',
  sub: 'private-sub', admission: { secret: 'private-admission' }, ...overrides });
const upload = packed => ({ bytes: Array.from(packed, b => b << 24 >> 24), fileName: 'padron.xlsx' });
const input = (rows, options) => upload(compress(entries(rows, options)));
const confirm = preview => ({ previewId: preview.previewId, reviewed: true });

test('descarga plantilla OOXML que valida y declara las seis columnas', () => {
  const { api, validate } = harness();
  const file = api.template();
  assert.equal(file.fileName, 'plantilla-usuarios-siac.xlsx');
  assert.equal(file.mimeType, MIME);
  const bytes = Buffer.from(file.base64, 'base64');
  assert.equal(validate(Array.from(bytes), { fileName: file.fileName }).mimeType, MIME);
  const parts = new Map(unzip(bytes));
  const body = parts.get('xl/worksheets/sheet1.xml').toString();
  for (const label of head) assert.ok(body.includes(`>${label}</t>`));
  assert.throws(() => api.preview(upload(bytes)), { code: 'USERS_XLSX_EMPTY' });
});

test('lee libro DEFLATE, relaciones, texto enriquecido y roles/ámbitos de varias filas', () => {
  const { api } = harness([existing()]);
  const rows = '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c>' +
    inline('C2', 'Coordinación ; reader') + inline('D2', 'prog') + '</row>' +
    row(4, ['Ana &amp; Núñez', 'known@gmail.com', 'approver', 'prog', 'r1']) +
    row(5, ['Persona Nueva', ' N.UEVO@GMAIL.COM ', 'Planeación']);
  const shared = '<si><r><t>Ana &amp; </t></r><r><t>Núñez</t></r><rPh sb="0" eb="3"><t>ignorar</t></rPh></si>' +
    '<si><t> KNOWN@GMAIL.COM </t></si>';
  const preview = json(api.preview(input(rows, { shared })));
  assert.equal(preview.canApply, true);
  assert.deepEqual(preview.rows.map(({ rowNumbers, status, name, email, grants }) =>
    ({ rowNumbers, status, name, email, grants })), [
    { rowNumbers: [2, 4], status: 'existing', name: 'Ana & Núñez', email: 'known@gmail.com', grants: [
      { role: 'approver', programId: 'prog', reportId: 'r1' },
      { role: 'coordination', programId: 'prog' }, { role: 'reader', programId: 'prog' }] },
    { rowNumbers: [5], status: 'new', name: 'Persona Nueva', email: 'n.uevo@gmail.com', grants: [{ role: 'admin' }] },
  ]);
  assert.deepEqual(preview.rows[0].existing, { id: 'known-id', name: 'Anterior', email: 'known@gmail.com',
    grants: [{ role: 'reader', programId: 'prog' }], status: 'bound' });
  assert.doesNotMatch(JSON.stringify(preview), /private-sub|private-admission|before/);
});

test('detecta duplicados de grant, alias Gmail, búsqueda ambigua y filas incompatibles', () => {
  const { api, state } = harness([existing(), existing({ id: 'ambiguous-id', email: 'k.nown@gmail.com' })]);
  const rows = row(2, ['A', 'known@gmail.com', 'reader', 'prog']) +
    row(3, ['B', 'repeat@gmail.com', 'reader', 'prog']) +
    row(4, ['B', 'repeat@gmail.com', 'reader', 'prog']) +
    row(5, ['C', 'alias@gmail.com', 'author', 'prog', 'r', 's']) +
    row(6, ['C', 'al.ias@gmail.com', 'Planeación']) +
    row(7, ['D', 'other@gmail.com', 'reviewer', 'prog']) +
    row(8, ['E', 'invalidrole@gmail.com', 'owner']) +
    row(9, ['F', 'invalidprog@gmail.com', 'reader', 'not-visible']) +
    row(10, ['G', 'name@gmail.com', 'reader', 'prog']) +
    row(11, ['H', 'name@gmail.com', 'reviewer', 'prog', 'r']);
  const preview = api.preview(input(rows));
  const errors = json(preview.rows.map(row => row.issues));
  assert.deepEqual(errors, [['ambiguous-existing'], ['duplicate-grant'], ['mailbox-alias'],
    ['invalid-grants'], ['invalid-roles'], ['invalid-scope'], ['conflicting-name']]);
  assert.equal(preview.canApply, false);
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_BLOCKED' });
  assert.equal(state.commits.length, 0);
});

test('reserva el correo del custodio, no permite modificar al propio actor y no fuerza coincidencia por alias', () => {
  const { api } = harness([existing()]);
  const rows = row(2, ['Uno', 'plan.eacion@gmail.com', 'coordination', 'prog']) +
    row(3, ['Dos', 'cus.todio@gmail.com', 'admin']) +
    row(4, ['Tres', 'k.nown@gmail.com', 'admin']) +
    row(5, ['Cuatro', 'a+b@gmail.com', 'admin']);
  const preview = api.preview(input(rows));
  assert.deepEqual(json(preview.rows.map(row => row.issues)),
    [['self-change'], ['owner-mailbox'], ['existing-alias'], ['invalid-email']]);
});

test('rechaza fórmula, encabezado secreto, tipo incoherente y DTD sin confiar en su contenido', () => {
  const { api, state } = harness();
  const formula = '<row r="2"><c r="A2" t="str"><f>1</f><v>cache</v></c></row>';
  assert.throws(() => api.preview(input(formula)), { code: 'USERS_XLSX_FORMAT' });
  const extraColumns = entries().map(([name, xml]) => [name, name === sheet ?
    xml.replace('</row>', `${inline('G1', 'Password')}</row>`) : xml]);
  assert.throws(() => api.preview(upload(zipStore(extraColumns))), { code: 'USERS_XLSX_HEADERS' });
  const wrongTypes = entries().map(([name, xml]) => [name, name === '[Content_Types].xml' ?
    xml.replace('spreadsheetml.worksheet+xml', 'spreadsheetml.styles+xml') : xml]);
  assert.throws(() => api.preview(upload(zipStore(wrongTypes))), { code: 'USERS_XLSX_FORMAT' });
  const hostile = entries().map(([name, xml]) => [name, name === sheet ?
    '<!DOCTYPE worksheet [<!ENTITY marker "NO">]>' + xml : xml]);
  const extractionCount = state.unzips;
  assert.throws(() => api.preview(upload(zipStore(hostile))), { code: 'USERS_XLSX_FORMAT' });
  assert.equal(state.unzips, extractionCount);
});

test('aplica sólo vista revisada, ignora mutación del DTO y retorna el mismo recibo en reintento', () => {
  const { api, state } = harness([existing()]);
  const preview = api.preview(input(row(2, ['Nueva', 'new@gmail.com', 'Planeación'])));
  assert.throws(() => api.apply({ previewId: preview.previewId, reviewed: false }), { code: 'USERS_REVIEW_REQUIRED' });
  assert.throws(() => api.apply({ ...confirm(preview), rows: [] }), { code: 'USERS_REVIEW_REQUIRED' });
  preview.rows[0].grants[0].role = 'reader';
  const receipt = json(api.apply(confirm(preview)));
  assert.deepEqual(receipt, { previewId: preview.previewId, created: 1, updated: 0, unchanged: 0 });
  assert.deepEqual(state.commits[0].changes, [
    { id: null, email: 'new@gmail.com', name: 'Nueva', grants: [{ role: 'admin' }] },
  ]);
  assert.equal(state.users[1].status, 'pending');
  assert.deepEqual(json(api.apply(confirm(preview))), receipt);
  assert.equal(state.commits.length, 1);
});

test('vuelve a comprobar actor, versión de destino, aparición de mailbox, alcance y vencimiento', () => {
  const { api, state } = harness([existing()]);
  const rows = row(2, ['Cambio', 'known@gmail.com', 'reader', 'prog']) +
    row(3, ['Nueva', 'new@gmail.com', 'admin']);
  const preview = api.preview(input(rows));
  const original = state.admin;
  state.admin = { ...original, id: 'otro-id' };
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_NOT_FOUND' });
  state.admin = { ...original, epoch: original.epoch + 1 };
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_NOT_FOUND' });
  state.admin = original;
  state.users[0].version = 'concurrent';
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_STALE' });
  state.users[0].version = 'before';
  state.users.push(existing({ id: 'racer-id', email: 'new@gmail.com' }));
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_STALE' });
  state.users.pop();
  state.allowedPrograms.clear();
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_STALE' });
  state.at += 15 * 60 * 1000;
  assert.throws(() => api.apply(confirm(preview)), { code: 'USERS_PREVIEW_EXPIRED' });
  assert.equal(state.commits.length, 0);
});

test('edita nombre sin permitir cambios de identidad ni reescribir permisos por la edición administrativa', () => {
  const { api, state } = harness([existing()]);
  assert.throws(() => api.previewEdit({ id: 'known-id', name: 'X', email: 'otro@gmail.com' }),
    { code: 'USERS_EDIT_INVALID' });
  assert.throws(() => api.previewEdit({ id: 'known-id', name: '=1' }), { code: 'USERS_EDIT_INVALID' });
  const preview = api.previewEdit({ id: 'known-id', name: '  Nombre   López  ' });
  assert.equal(preview.rows[0].existing.name, 'Anterior');
  assert.equal(api.apply(confirm(preview)).updated, 1);
  assert.equal(state.users[0].name, 'Nombre López');
  assert.equal(state.users[0].email, 'known@gmail.com');
  assert.deepEqual(state.users[0].grants, [{ role: 'reader', programId: 'prog' }]);
  assert.equal(state.users[0].sub, 'private-sub');
  assert.deepEqual(state.commits[0].changes, [{ id: 'known-id', email: 'known@gmail.com', name: 'Nombre López' }]);
});

test('no opera con rol funcional, principal inactivo o puerto parcial', () => {
  const { api, state, tx } = harness();
  state.admin.grants = [{ role: 'coordination', programId: 'prog' }];
  assert.throws(() => api.template(), { code: 'USERS_ADMIN_REQUIRED' });
  assert.throws(() => api.preview(input(row(2, ['A', 'a@gmail.com', 'admin']))), { code: 'USERS_ADMIN_REQUIRED' });
  assert.equal(state.unzips, 0);
  state.admin.grants = [{ role: 'admin' }];
  state.admin.active = false;
  assert.throws(() => api.previewEdit({ id: 'known-id', name: 'a' }), { code: 'USERS_ADMIN_REQUIRED' });
  state.admin.active = true;
  delete tx.commitPreview;
  assert.throws(() => api.template(), { code: 'USERS_PORT' });
});

test('si todas las filas ya coinciden, apply retorna recibo sin invocar commitPreview', () => {
  const { api, state } = harness([existing({ name: 'Anterior' })]);
  const preview = api.preview(input(row(2, ['Anterior', 'known@gmail.com', 'reader', 'prog'])));
  assert.equal(preview.canApply, true);
  const receipt = json(api.apply(confirm(preview)));
  assert.deepEqual(receipt, { previewId: preview.previewId, created: 0, updated: 0, unchanged: 1 });
  assert.equal(state.commits.length, 0);
});
