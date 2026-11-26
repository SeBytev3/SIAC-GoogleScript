'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { types } = require('node:util');
const vm = require('node:vm');

const { scanGasCompatibility, assertGasCompatibility } = require('../profiles/gmail42/integration/gas-syntax-guard.cjs');
const { buildPackage } = require('../scripts/stage-siac42-gmail.cjs');
const { buildPackages } = require('../scripts/provision-siac42-google.cjs');
const { packageFiles } = require('../scripts/stage-siac41-gmail.cjs');
const { zipStore } = require('../scripts/export-local-zip.cjs');
const { docx, p } = require('./fixtures/siac42-word.cjs');

const root = path.resolve(__dirname, '..');
const plain = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('base64url');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const gasBytes = bytes => Array.from(bytes, byte => byte << 24 >> 24);

test('el paquete staged 4.2 (41 archivos) y los paquetes A3/A4/setupEditor cumplen compatibilidad sintáctica GAS', () => {
  const pkg = buildPackage();
  const resPkg = scanGasCompatibility(pkg);
  assert.equal(resPkg.ok, true, resPkg.issues.map(i => `${i.file}:${i.line}:${i.column} [${i.kind}] ${i.message}`).join('\n'));
  assert.doesNotThrow(() => assertGasCompatibility(pkg));

  const { a3Files, a4Files, setupEditorFiles } = buildPackages();
  assert.equal(scanGasCompatibility(a3Files).ok, true);
  assert.equal(scanGasCompatibility(a4Files).ok, true);
  assert.ok(Array.isArray(setupEditorFiles) && setupEditorFiles.length === 42);
  assert.equal(scanGasCompatibility(setupEditorFiles).ok, true);
});

test('gas-syntax-guard rechaza construcciones incompatibles y colisiones globales entre .gs', () => {
  const cases = [
    ['logical-??=', [{ name: 'A.gs', bytes: 'function f(x) { x ??= 1; return x; }' }], 'logical-assignment'],
    ['logical-||=', [{ name: 'A.gs', bytes: 'function f(x) { x ||= 1; return x; }' }], 'logical-assignment'],
    ['logical-&&=', [{ name: 'A.gs', bytes: 'function f(x) { x &&= 1; return x; }' }], 'logical-assignment'],
    ['private-field', [{ name: 'A.gs', bytes: 'class C { #x = 1; getX() { return this.#x; } }' }], 'private-identifier'],
    ['numeric-sep-dec', [{ name: 'A.gs', bytes: 'const N = 1_000;' }], 'numeric-separator'],
    ['numeric-sep-hex', [{ name: 'A.gs', bytes: 'const N = 0xff_ff;' }], 'numeric-separator'],
    ['numeric-sep-bin', [{ name: 'A.gs', bytes: 'const N = 0b10_10;' }], 'numeric-separator'],
    ['numeric-sep-oct', [{ name: 'A.gs', bytes: 'const N = 0o7_7;' }], 'numeric-separator'],
    ['bigint-literal', [{ name: 'A.gs', bytes: 'const B = 1n;' }], 'bigint-literal'],
    ['static-block', [{ name: 'A.gs', bytes: 'class C { static { this.x = 1; } }' }], 'static-block'],
    ['Object.hasOwn', [{ name: 'A.gs', bytes: 'function f(o) { return Object.hasOwn(o, "k"); }' }], 'unsupported-api'],
    ['replaceAll', [{ name: 'A.gs', bytes: 'function f(s) { return s.replaceAll("a", "b"); }' }], 'unsupported-api'],
    ['array.at', [{ name: 'A.gs', bytes: 'function f(a) { return a.at(-1); }' }], 'unsupported-api'],
    ['findLast', [{ name: 'A.gs', bytes: 'function f(a) { return a.findLast(Boolean); }' }], 'unsupported-api'],
    ['findLastIndex', [{ name: 'A.gs', bytes: 'function f(a) { return a.findLastIndex(Boolean); }' }], 'unsupported-api'],
    ['toSorted', [{ name: 'A.gs', bytes: 'function f(a) { return a.toSorted(); }' }], 'unsupported-api'],
    ['toReversed', [{ name: 'A.gs', bytes: 'function f(a) { return a.toReversed(); }' }], 'unsupported-api'],
    ['toSpliced', [{ name: 'A.gs', bytes: 'function f(a) { return a.toSpliced(0, 1); }' }], 'unsupported-api'],
    ['structuredClone', [{ name: 'A.gs', bytes: 'function f(o) { return structuredClone(o); }' }], 'unsupported-api'],
    ['Promise.any', [{ name: 'A.gs', bytes: 'function f(p) { return Promise.any(p); }' }], 'unsupported-api'],
    ['Promise.withResolvers', [{ name: 'A.gs', bytes: 'function f() { return Promise.withResolvers(); }' }], 'unsupported-api'],
    ['Object.groupBy', [{ name: 'A.gs', bytes: 'function f(a) { return Object.groupBy(a, x => x.k); }' }], 'unsupported-api'],
    ['Map.groupBy', [{ name: 'A.gs', bytes: 'function f(a) { return Map.groupBy(a, x => x.k); }' }], 'unsupported-api'],
    ['Error-cause', [{ name: 'A.gs', bytes: 'function f(e) { return new Error("msg", { cause: e }); }' }], 'unsupported-api'],
    ['import-stmt', [{ name: 'A.gs', bytes: 'import x from "./x.js";' }], 'esm-keyword'],
    ['export-stmt', [{ name: 'A.gs', bytes: 'export const x = 1;' }], 'esm-keyword'],
    ['import-call', [{ name: 'A.gs', bytes: 'function f() { return import("./x.js"); }' }], 'dynamic-import'],
    ['import-meta', [{ name: 'A.gs', bytes: 'function f() { return import.meta.url; }' }], 'import-meta'],
    ['top-level-await', [{ name: 'A.gs', bytes: 'await Promise.resolve(1);' }], 'top-level-await'],
    ['html-??=', [{ name: 'C.html', bytes: '<script>\nfunction f(x) { x ??= 1; }\n</script>' }], 'logical-assignment'],
    ['template-expr-??=', [{ name: 'A.gs', bytes: 'function f(x) { return `${x ??= 1}`; }' }], 'logical-assignment'],
    ['global-collision', [
      { name: 'A.gs', bytes: 'const SHARED_NAME_ = 1;' },
      { name: 'B.gs', bytes: 'const SHARED_NAME_ = 2;' },
    ], 'global-collision'],
  ];

  for (const [label, files, expectedKind] of cases) {
    const res = scanGasCompatibility(files);
    assert.equal(res.ok, false, `Debió fallar: ${label}`);
    assert.ok(res.issues.some(i => i.kind === expectedKind),
      `Esperaba ${expectedKind} en ${label}, obtuvo: ${JSON.stringify(res.issues)}`);
    assert.throws(() => assertGasCompatibility(files), /Incompatibilidad sintáctica GAS/);
  }
});

test('gas-syntax-guard ignora literales, comentarios, regexes y permite BigInt() y expresiones válidas', () => {
  const safeCode = `
    // ??= ||= &&= #x 1_000 1n Object.hasOwn .replaceAll( .at(
    /* static { } import export await structuredClone */
    const s1 = '??= ||= &&= #priv 1_000 1n Object.hasOwn x.replaceAll("a","b") x.at(0)';
    const s2 = "Error('x', { cause: 1 }) Promise.any()";
    const t1 = \`texto \${'??='} y \${1 + 2} fin\`;
    const re1 = /\\?\\?=|\\d_\\d|#[a-z]+\\/\\w*/g;
    function divAndRegex(a, b) {
      const ratio = a / b / 2;
      if (a > 0) /\\?\\?=/.test(s1);
      return ratio > 0 ? /\\b1_000\\b/.test(s1) : false;
    }
    const big = BigInt('0x10');
    const opt = ({ a: 1 })?.a ?? 0;
    const obj = { import: 1, export: 2, await: 3, at: () => 0 };
    function okErr(e) { return new Error('fallo'); }
  `;
  const res = scanGasCompatibility([
    { name: 'Safe.gs', bytes: safeCode },
    { name: 'Safe.html', bytes: '<style>body { color: #123456; }</style><script>const ok = "??=";</script>' },
  ]);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

test('Siac42Bridge inicializa deadlineBases y deadlineEvents y mantiene consistencia en múltiples operaciones', () => {
  const pkg = buildPackage();
  const gas = vm.createContext({});
  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  let next = 1;
  gas.Utilities = { getUuid: () => uuid(next++) };
  const events = [];
  const people = new Map();
  const store = {};
  const runtime = {
    config: { eventCapacity: 3000, workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: ['s1'] } },
    requireConfig() {},
    auth: { session: id => people.get(id) },
    registry: { state: () => ({ principals: people, receipts: new Map() }) },
    journalTransaction(work) {
      let pending;
      const out = work(plain(events), ev => {
        pending = gas.siacEventFromRow_(gas.siacEventToRow_(ev));
        gas.siacReplay_([...plain(events), pending]);
      }, store);
      if (pending) events.push(plain(pending));
      return out;
    },
  };
  const mk = (n, grants) => {
    const id = Buffer.alloc(32, n).toString('base64url');
    const p = { id, email: `u${n}@gmail.com`, journalActorKey: `a${n}@siac.invalid`, grants, active: true, epoch: 1 };
    people.set(id, p);
    return p;
  };
  const admin = mk(1, [{ role: 'admin' }]);
  const coord = mk(2, []);
  const rpc = (p, a, payload = {}) => {
    const r = plain(gas.siacEnvelope_(() => gas.siacGmailRpc_(runtime, a, payload, p.id)));
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.data;
  };
  const programId = rpc(admin, 'createProgram', { name: 'Prog' }).id;
  coord.grants.push({ role: 'coordination', programId });
  const reportId = rpc(coord, 'createReport', {
    programId, macrostructureId: 'piloto-situacional-v1', title: 'Inf', period: '2026-2', reportYear: 2026,
  }).id;
  const rev = mk(3, [{ role: 'reviewer', programId, reportId }]);
  const approver = mk(6, [{ role: 'approver', programId, reportId }]);
  assert.ok(approver);
  const auth1 = mk(4, [{ role: 'author', programId, reportId, sectionId: 's1' }]);
  const auth2 = mk(5, [{ role: 'author', programId, reportId, sectionId: 's2' }]);
  rpc(coord, 'workflowActivate', { reportId, reviewerId: rev.id, operationId: uuid(next++) });
  const cur = () => gas.siacReplay_(plain(events)).reports.get(reportId).workflow;
  rpc(coord, 'workflowAssign', {
    reportId, editionId: cur().editionId, expectedRevision: cur().revision, operationId: uuid(next++),
    sectionId: 's1', assignees: [auth1.id], dueDate: '2028-02-20',
  });
  rpc(coord, 'workflowAssign', {
    reportId, editionId: cur().editionId, expectedRevision: cur().revision, operationId: uuid(next++),
    sectionId: 's2', assignees: [auth2.id], dueDate: '2028-02-21',
  });

  // Primera solicitud + aprobación (inicializa deadlineEvents y deadlineBases)
  const req1 = rpc(auth1, 'siac42DeadlineRequest', {
    programId, reportId, editionId: cur().editionId, sectionId: 's1',
    operationId: uuid(next++), expectedRevision: cur().revision,
    expectedAssignmentId: cur().assignmentEvents.get('s1'), expectedDueDate: '2028-02-20',
    newDueDate: '2028-02-25', justification: 'Primera prórroga',
  });
  rpc(admin, 'siac42DeadlineDecide', {
    programId, reportId, editionId: cur().editionId, sectionId: 's1',
    operationId: uuid(next++), expectedRevision: cur().revision,
    expectedAssignmentId: cur().assignmentEvents.get('s1'), expectedDueDate: '2028-02-20',
    requestId: req1.requestId, decision: 'approve',
  });
  // Segunda solicitud + aprobación sobre otra sección reutilizando los Map
  const req2 = rpc(auth2, 'siac42DeadlineRequest', {
    programId, reportId, editionId: cur().editionId, sectionId: 's2',
    operationId: uuid(next++), expectedRevision: cur().revision,
    expectedAssignmentId: cur().assignmentEvents.get('s2'), expectedDueDate: '2028-02-21',
    newDueDate: '2028-02-28', justification: 'Segunda prórroga',
  });
  rpc(admin, 'siac42DeadlineDecide', {
    programId, reportId, editionId: cur().editionId, sectionId: 's2',
    operationId: uuid(next++), expectedRevision: cur().revision,
    expectedAssignmentId: cur().assignmentEvents.get('s2'), expectedDueDate: '2028-02-21',
    requestId: req2.requestId, decision: 'approve',
  });
  const finalWf = cur();
  assert.equal(finalWf.deadlineBases.get('s1').dueDate, '2028-02-20');
  assert.equal(finalWf.deadlineBases.get('s2').dueDate, '2028-02-21');
  assert.equal(finalWf.deadlineEvents.get('s1').length, 2);
  assert.equal(finalWf.deadlineEvents.get('s2').length, 2);
});

test('Siac42ChartGateway inicializa workflow.charts cuando estaba ausente y admite múltiples gráficas', () => {
  const pkg = buildPackage();
  const gas = vm.createContext({});
  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  let next = 1;
  gas.Utilities = { getUuid: () => uuid(next++) };
  const actorEmail = 'author@siac.invalid';
  const state = {
    reports: new Map([['r1', {
      report: { id: 'r1', programId: 'p1', documentLayout: 'custom' },
      sections: new Map([['s1', {
        id: 's1', revision: 1, assignees: [actorEmail],
        tables: [{ templateId: 't1', rows: [['A', '10'], ['B', '20']] }],
      }]]),
      workflow: {
        editionId: uuid(90), revision: 2,
        editions: new Map([[uuid(90), { editionId: uuid(90), state: 'Borrador' }]]),
        operations: new Map(),
      },
    }]]),
  };
  state.reports.get('r1').report.macrostructureId = 'm1';
  gas.siacGmailLayouts_ = () => ({ m1: { s1: { tables: [{ id: 't1', title: 'Tabla', headers: ['Grupo', 'Total'] }] } } });
  const makeEvent = (opNum, idNum) => {
    const command = {
      reportId: 'r1', editionId: uuid(90), expectedRevision: state.reports.get('r1').workflow.revision,
      operationId: uuid(opNum),
      input: {
        programId: 'p1', sectionId: 's1', anchorId: 's1', revision: 1, kind: 'bar',
        source: { kind: 'table', tableId: 't1' }, columns: { label: 0, series: [{ column: 1 }] },
      },
    };
    const chart = gas.siac42ChartResolveSnapshot_(state.reports.get('r1'), command.input, uuid(idNum), gas.siacGmailLayouts_);
    return { v: 3, id: uuid(idNum), at: '2026-11-22T12:00:00.000Z', actor: { email: actorEmail, role: 'contributor' },
      action: 'siac42ChartInsert', data: { command, chart } };
  };
  assert.equal(state.reports.get('r1').workflow.charts, undefined);
  gas.siac42ProjectChartEvent_(state, makeEvent(1, 2));
  assert.ok(types.isMap(state.reports.get('r1').workflow.charts));
  assert.equal(state.reports.get('r1').workflow.charts.size, 1);
  gas.siac42ProjectChartEvent_(state, makeEvent(3, 4));
  assert.equal(state.reports.get('r1').workflow.charts.size, 2);
});

test('Siac42ExcelGateway inicializa view.excelReceipts ausente y memoiza journal()', () => {
  const { transformExcel } = require('../profiles/gmail42/integration/excel.cjs');
  const { transform } = require('../profiles/gmail42/integration/staging.cjs');
  const base = transform(packageFiles().map(({ name, source }) => ({ name, bytes: readFileSync(source) })));
  const map = new Map(base.map(({ name, bytes }) => [name, bytes.toString('utf8')]));
  for (const name of ['Siac42Bridge', 'Siac42Hierarchy', 'Siac42Planning', 'Siac42UsersExcel', 'Siac42ExcelGateway']) {
    map.set(`${name}.gs`, readFileSync(path.join(root, 'profiles/gmail42/src', `${name}.gs`), 'utf8'));
  }
  const stagedMap = transformExcel(map);
  const gas = vm.createContext({
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (alg, data) => Array.from(createHash(alg).update(Buffer.from(data)).digest(), b => b << 24 >> 24),
      newBlob: (raw, _, name) => ({ getBytes: () => Array.from(Buffer.from(raw)), getName: () => name }),
      zip: blobs => ({ getBytes: () => Array.from(zipStore(blobs.map(b => [b.getName(), Buffer.from(b.getBytes())]))) }),
      unzip: () => [],
      base64Encode: x => Buffer.from(x).toString('base64'),
      base64Decode: x => Array.from(Buffer.from(x, 'base64')),
    },
    XmlService: { parse: () => ({ getRootElement: () => null }), getNamespace: uri => ({ getURI: () => uri }) },
  });
  for (const [name, body] of stagedMap) {
    if (name.endsWith('.gs')) vm.runInContext(body, gas, { filename: name });
  }

  // 1) view.excelReceipts ausente se inicializa en siac42ExcelRegistryApply_ y rechaza duplicado
  const view = { principals: new Map() };
  const created = new Map();
  const helpers = {
    owner: 'owner@gmail.com',
    newPrincipal: (v, pid, email) => {
      const p = { id: pid, email, status: 'pending', epoch: 0, grants: [], intendedGrants: [] };
      v.principals.set(pid, p);
      created.set(pid, p);
      return p;
    },
  };
  const pid = hash('p1');
  const previewId = 'xl_0123456789abcdefghijklmnop';
  const event = {
    id: 'ev1', actor: hash('admin'),
    input: {
      receipt: { previewId, created: 1, updated: 0, unchanged: 0 },
      changes: [{ id: null, email: 'nuevo@gmail.com', name: 'Nuevo Usuario', grants: [{ role: 'reader', programId: 'prog' }] }],
    },
    data: { actorEpoch: 1, createdIds: [{ email: 'nuevo@gmail.com', principalId: pid }] },
  };
  gas.siac42ExcelRegistryApply_(view, event, helpers);
  assert.ok(types.isMap(view.excelReceipts));
  assert.equal(view.excelReceipts.has(previewId), true);
  assert.throws(() => gas.siac42ExcelRegistryApply_(view, event, helpers), /GMAIL_AUTH_DENIED/);

  // 2) Memoización de journal() en siac42ExcelGateway_
  let journalCalls = 0;
  const adminId = hash('admin-id');
  const admin = { id: adminId, email: 'admin@gmail.com', journalActorKey: 'admin@siac.invalid',
    status: 'bound', grants: [{ role: 'admin' }], active: true, epoch: 1 };
  const store = {};
  const cache = new Map();
  const runtime = {
    config: { ownerEmail: 'owner@gmail.com', secret: '00'.repeat(32) },
    registry: { state: () => ({ principals: new Map([[adminId, admin]]), excelReceipts: new Map() }) },
    auth: { session: tok => (tok === adminId ? admin : null) },
    transaction: work => work(store),
    planningJournal: () => {
      journalCalls++;
      return { programs: new Map([['p1', { id: 'p1' }], ['p2', { id: 'p2' }]]), reports: new Map() };
    },
    excelPreview: () => gas.siac42ExcelPreviewPort_(
      { get: k => cache.get(k) ?? null, put: (k, v) => cache.set(k, v) },
      { authScope: 's', now: () => 1000, random: () => previewId,
        mac: (k, v) => createHmac('sha256', 'k').update(`${k}:${v}`).digest('base64url'), requireOpen() {} }
    ),
  };
  const tpl = gas.siac42ExcelGateway_(runtime, 'siac42UsersTemplate', {}, adminId);
  // Sustituir el workbook real usando el generador del propio test excel
  const { unzipSync } = require('node:zlib');
  const rawZip = Buffer.from(tpl.base64, 'base64');
  // Leer entradas zip sin compresión (stored)
  const entries = [];
  for (let off = 0; rawZip.readUInt32LE(off) === 0x04034b50;) {
    const nlen = rawZip.readUInt16LE(off + 26), xlen = rawZip.readUInt16LE(off + 28);
    const clen = rawZip.readUInt32LE(off + 18);
    const fname = rawZip.toString('utf8', off + 30, off + 30 + nlen);
    const fdata = rawZip.subarray(off + 30 + nlen + xlen, off + 30 + nlen + xlen + clen);
    entries.push([fname, fdata]);
    off += 30 + nlen + xlen + clen;
  }
  const rowsXml = [
    ['Uno', 'uno@gmail.com', 'reader', 'p1'],
    ['Dos', 'dos@gmail.com', 'reader', 'p2'],
  ].map((row, idx) => {
    const n = idx + 2;
    return `<row r="${n}">${row.map((c, i) => `<c r="${'ABCDEF'[i]}${n}" t="inlineStr"><is><t>${c}</t></is></c>`).join('')}</row>`;
  }).join('');
  const modifiedZip = zipStore(entries.map(([fname, fdata]) => [
    fname,
    fname === 'xl/worksheets/sheet1.xml'
      ? Buffer.from(fdata.toString('utf8').replace('</sheetData>', `${rowsXml}</sheetData>`))
      : fdata,
  ]));
  // Reemplazar XmlService.parse con el parser mínimo compatible para XLSX
  gas.XmlService = {
    getNamespace: uri => ({ getURI: () => uri }),
    parse(xml) {
      const stack = [], ns = uri => ({ getURI: () => uri });
      let rootNode;
      for (const part of xml.match(/<[^>]+>|[^<]+/g)) {
        if (part.startsWith('<?')) continue;
        if (part.startsWith('</')) { stack.pop(); continue; }
        const parent = stack[stack.length - 1];
        if (!part.startsWith('<')) { if (parent) parent.text += part; continue; }
        const qname = /^<([\w:.-]+)/.exec(part)[1];
        const split = n => (n.includes(':') ? n.split(':') : ['', n]);
        const attrs = [...part.matchAll(/([\w:.-]+)="([^"]*)"/g)];
        const scopes = new Map(parent?.scopes);
        for (const [, k, v] of attrs) {
          if (k === 'xmlns') scopes.set('', v);
          else if (k.startsWith('xmlns:')) scopes.set(k.slice(6), v);
        }
        const [prefix, name] = split(qname);
        const node = {
          scopes, children: [], text: '',
          getName: () => name, getNamespace: () => ns(scopes.get(prefix)),
          getChildren: () => node.children, getText: () => node.text,
          getAttribute(key, nso) {
            const hit = attrs.find(([, attrName]) => {
              const [p, l] = split(attrName);
              return l === key && (nso ? p && scopes.get(p) === nso.getURI() : !p);
            });
            return hit ? { getValue: () => hit[2] } : null;
          },
        };
        if (parent) parent.children.push(node); else rootNode = node;
        if (!part.endsWith('/>')) stack.push(node);
      }
      return { getRootElement: () => rootNode };
    },
  };
  gas.Utilities.unzip = b => {
    const buf = Buffer.from(b.getBytes());
    const out = [];
    for (let off = 0; buf.readUInt32LE(off) === 0x04034b50;) {
      const nlen = buf.readUInt16LE(off + 26), xlen = buf.readUInt16LE(off + 28);
      const clen = buf.readUInt32LE(off + 18);
      const fname = buf.toString('utf8', off + 30, off + 30 + nlen);
      const fdata = buf.subarray(off + 30 + nlen + xlen, off + 30 + nlen + xlen + clen);
      out.push({ getName: () => fname, getDataAsString: () => fdata.toString('utf8'), getBytes: () => Array.from(fdata) });
      off += 30 + nlen + xlen + clen;
    }
    return out;
  };
  const preview = gas.siac42ExcelGateway_(runtime, 'siac42UsersPreview', {
    fileName: 'u.xlsx', base64: modifiedZip.toString('base64'),
  }, adminId);
  assert.equal(preview.canApply, true);
  assert.equal(journalCalls, 1);
});

test('Siac42Planning memoiza journal() al validar múltiples grants en una misma transacción', () => {
  const { transformRegistry } = require('../profiles/gmail42/integration/registry.cjs');
  const context = vm.createContext({});
  const run = (source, filename) => vm.runInContext(source, context, { filename });
  for (const file of ['Validation.gs', 'Journal.gs']) run(readFileSync(path.join(root, 'src', file), 'utf8'), file);
  for (const file of ['GmailOidc.gs', 'GmailPolicy.gs']) run(readFileSync(path.join(root, 'profiles/gmail/src', file), 'utf8'), file);
  const regFiles = new Map(['GmailRegistry.gs', 'GmailProjection.gs', 'GmailWorkflow.gs', 'GmailRuntime.gs']
    .map(file => [file, readFileSync(path.join(root, 'profiles/gmail/src', file), 'utf8')]));
  for (const [file, contents] of transformRegistry(regFiles)) run(contents, file);
  for (const file of ['Siac42Hierarchy.gs', 'Siac42Planning.gs']) {
    run(readFileSync(path.join(root, 'profiles/gmail42/src', file), 'utf8'), file);
  }
  const rows = [];
  const store = Object.freeze({});
  let seq = 0;
  const registry = context.siacGmailRegistry_({
    ownerEmail: 'owner@gmail.com', digest: hash, random: k => hash(`${k}:${++seq}`),
    now: () => 1700000000000, requireEditor() {},
    read: () => plain(rows), append: (_, ord, ev) => { assert.equal(ord, rows.length + 1); rows.push(plain(ev)); },
  });
  const mut = (actor, action, payload) => registry.mutate(store, actor, { action, requestId: `r-${++seq}`, ...payload });
  const { principalId: adminId } = mut({ editor: true }, 'bootstrapInvite', { email: 'admin@gmail.com' });
  registry.observe(store, { issuer: 'https://accounts.google.com', email: 'admin@gmail.com', sub: 'admin-sub' });
  mut({ editor: true }, 'bootstrapBind', { principalId: adminId, sub: 'admin-sub' });
  const admin = registry.principal(store, adminId);
  const { principalId: memberId } = mut(admin, 'preregister', { email: 'member@gmail.com' });
  mut(admin, 'issueAdmission', { principalId: memberId });
  registry.observe(store, { issuer: 'https://accounts.google.com', email: 'member@gmail.com', sub: 'member-sub' });
  const adminToken = hash('admin-tok');
  let journalCalls = 0;
  const runtime = {
    requireConfig() {}, config: {}, registry,
    transaction: work => work(store),
    auth: { session: tok => (tok === adminToken ? admin : null) },
    planningJournal: () => {
      journalCalls++;
      return {
        programs: new Map([['p1', { id: 'p1', name: 'P1' }], ['p2', { id: 'p2', name: 'P2' }]]),
        reports: new Map(),
      };
    },
  };
  context.siac42PlanningRpc_(runtime, 'registryMutate', { action: 'bind', requestId: 'bind-1', principalId: memberId }, adminToken);
  context.siac42PlanningRpc_(runtime, 'registryMutate', {
    action: 'setGrants', requestId: 'grants-1', principalId: memberId,
    grants: [{ role: 'reader', programId: 'p1' }, { role: 'reader', programId: 'p2' }],
  }, adminToken);
  assert.equal(journalCalls, 1);
});

test('Siac42Word maneja tablas normales sin tblGrid y rechaza tablas vacías o inconsistentes', () => {
  const source = path.join(root, 'profiles/gmail42/src/Siac42Word.gs');
  const sandbox = vm.createContext({
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (_alg, bytes) => Array.from(createHash('sha256').update(Buffer.from(bytes)).digest(), b => b << 24 >> 24),
    },
  });
  vm.runInContext(readFileSync(source, 'utf8'), sandbox, { filename: source });
  const api = vm.runInContext('Siac42Word_', sandbox);

  const normalNoGrid = docx({
    body: `<w:tbl><w:tr><w:tc>${p('C1')}</w:tc><w:tc>${p('C2')}</w:tc></w:tr>` +
      `<w:tr><w:tc>${p('D1')}</w:tc><w:tc>${p('D2')}</w:tc></w:tr></w:tbl>`,
  });
  const view = plain(api.inspect(gasBytes(normalNoGrid)));
  assert.equal(view.blocks.length, 1);
  assert.equal(view.blocks[0].kind, 'table');
  assert.equal(view.blocks[0].columns, 2);
  assert.equal(view.blocks[0].rows.length, 2);

  for (const bad of [
    docx({ body: '<w:tbl/>' }),
    docx({ body: '<w:tbl><w:tr/></w:tbl>' }),
    docx({ body: `<w:tbl><w:tr><w:tc>${p('A')}</w:tc><w:tc>${p('B')}</w:tc></w:tr><w:tr><w:tc>${p('C')}</w:tc></w:tr></w:tbl>` }),
  ]) {
    assert.throws(() => api.inspect(gasBytes(bad)), { code: 'WORD_FORMAT' });
  }
});
