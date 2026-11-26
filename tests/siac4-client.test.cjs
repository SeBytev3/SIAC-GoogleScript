'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const vm = require('node:vm');

const read = name => readFileSync(join(__dirname, '..', 'src', name), 'utf8');
const source = read('Client.html').replace(/^<script>\s*|\s*<\/script>\s*$/g, '');
const html = read('Index.html');
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const profile = {
  version: 1, mode: 'workspace', workflow: true, evidenceMetadata: true, evidenceBinary: true, docsExport: true,
  maxUploadBytes: 1048576, maxDownloadBytes: 1048576, maxExportBytes: 2097152, uploadMimeTypes: [PDF, 'image/png'],
};
const reviewer = { role: 'contributor', email: 'revisor@workspace.example' };
const coordinator = { role: 'coordinator', email: 'coordinador@workspace.example' };
const report = { id: 'r', title: 'Informe', programId: 'p', period: '2026-2' };
const workflow = {
  active: true, editable: false, editionId: 'actual', state: 'Enviado', revision: 9,
  reviewerEmail: reviewer.email, canAssign: false, canExport: false, transitions: ['validate', 'return'],
  notifications: [], history: [],
  editions: [
    { editionId: 'anterior', state: 'Devuelto', submittedAt: '2026-11-19' },
    { editionId: 'actual', state: 'Enviado', submittedAt: '2026-11-20' },
  ],
};
const model = id => ({
  editionId: id, editionState: 'Enviado', title: 'Informe',
  notice: 'SOLO PILOTO — NO INSTITUCIONAL', status: 'SOLO PILOTO — NO INSTITUCIONAL · Enviado',
  sections: [{ id: 's', heading: 'Sección fija', content: 'Solo envío fijo', incomplete: false }],
});
const evidence = {
  evidenceId: 'ev', kind: 'blob',
  versions: [{ versionId: 'v', title: 'Anexo', author: coordinator.email, createdAt: '2026-11-19',
    sectionIds: ['s'], currentSectionIds: ['s'], storageId: 'no-exponer' }],
};
const returnedFlow = { ...workflow, editable: true, state: 'Devuelto', canExport: true,
  editions: [{ editionId: 'actual', state: 'Devuelto', submittedAt: '2026-11-20' }] };
const correctedSections = [{ id: 's', title: 'Sección', content: 'Corrección guardada después del envío' }];

// Small DOM surface for exercising the real mount, event handlers, and rpc bridge in Node.
class Element {
  constructor(tag, parent) {
    this.tag = tag;
    this.parent = parent;
    this.children = [];
    this.attributes = {};
    this.events = {};
    this.dataset = {};
    this.files = [];
    this.value = '';
    this.textContent = '';
  }
  get options() { return this.children; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this.value = ''; }
  setAttribute(key, value) { this.attributes[key] = value; }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  querySelectorAll(selector) {
    const match = node => ({
      'button[type="submit"]': node.tag === 'button' && node.type === 'submit',
      'input:checked': node.tag === 'input' && node.checked,
      'button[data-evidence-write]': node.tag === 'button' && Object.hasOwn(node.dataset, 'evidenceWrite'),
    })[selector] || node.tag === selector;
    return this.children.flatMap(node => [...(match(node) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  get allText() { return [this.textContent, ...this.children.map(node => node.allText)].join(' '); }
  focus() { this.focused = true; }
  reset() { /* Values read by the tests are set explicitly before submitting. */ }
  addEventListener(event, listener) { this.events[event] = listener; }
  trigger(type, props = {}) { return this.events[type]?.({ currentTarget: this, target: this, preventDefault() {}, ...props }); }
}

const absentCapabilities = Symbol('capabilities ausente');

function harness({ capabilities = profile, actor = reviewer, flow = workflow, sections = [], replies = {}, host = 'script.google.com' } = {}) {
  const nodes = {};
  let form;
  for (const [, close, tag, attrs] of html.matchAll(/<(\/?)([a-z][\w-]*)\b([^<>]*)>/gi)) {
    if (close) { if (tag === 'form') form = undefined; continue; }
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    if (!id && !/\btype="submit"/.test(attrs)) continue;
    const node = new Element(tag, form);
    node.hidden = /\bhidden\b/.test(attrs);
    node.type = /\btype="([^"]+)"/.exec(attrs)?.[1];
    node.accept = /\baccept="([^"]+)"/.exec(attrs)?.[1] ?? '';
    if (id) nodes[id] = node;
    if (tag === 'form') form = node;
    else form?.append(node);
  }
  const requests = [], downloads = [], confirmations = [], decoded = [];
  let storageReads = 0;
  const envelope = data => ({ ok: true, data });
  const actions = {
    list: () => envelope({ actor, programs: [{ id: 'p', name: 'Programa' }], macrostructures: [],
      assignees: [actor.email, 'otra@workspace.example'], reports: [report],
      ...(capabilities === absentCapabilities ? {} : { capabilities }) }),
    getReport: () => envelope({ report, sections }),
    workflowGet: () => envelope(flow),
    workflowReadEdition: payload => envelope(model(payload.editionId)),
    workflowDocumentModel: payload => envelope(model(payload.editionId)),
    evidenceList: () => envelope({ items: [evidence] }),
    evidenceDownload: () => envelope({ filename: 'Anexo.pdf', mimeType: PDF, byteLength: 3, base64: 'AQID' }),
    exportDocument: payload => envelope({ filename: `edicion.${payload.format}`, mimeType: payload.format === 'pdf' ? PDF : DOCX, base64: 'AQID' }),
    draft: () => envelope({ text: 'Borrador legado' }),
    ...replies,
  };
  const run = {
    withSuccessHandler(fn) { this.success = fn; return this; },
    withFailureHandler(fn) { this.failure = fn; return this; },
    rpc(...args) {
      requests.push(JSON.parse(JSON.stringify(args)));
      if (actions[args[0]]) this.success(actions[args[0]](args[1], requests));
      else this.failure(new Error(`RPC no previsto: ${args[0]}`));
    },
  };
  const env = {
    location: { hostname: host, protocol: 'https:' }, google: { script: { run } }, crypto: webcrypto, Blob, btoa,
    atob(base64) { decoded.push(base64.length); return atob(base64); },
    URL: { createObjectURL(blob) { downloads.push({ blob }); return 'blob:local'; }, revokeObjectURL() {} },
    fetch() { assert.fail('GAS no usa HTTP Node'); },
    get sessionStorage() { storageReads++; throw new Error('Workspace no debe acceder a sessionStorage'); },
    addEventListener() {}, setTimeout() {},
    confirm(message) { confirmations.push(message); return true; },
  };
  const doc = {
    getElementById: id => nodes[id],
    querySelectorAll: () => Object.values(nodes).filter(node => ['button', 'input', 'select', 'textarea'].includes(node.tag)),
    createDocumentFragment: () => new Element('fragment'),
    createElement(tag) {
      const element = new Element(tag);
      if (tag === 'a') element.click = () => { downloads.at(-1).filename = element.download; };
      return element;
    },
  };
  const client = vm.runInNewContext(`${source}\nSiacClient`, {
    Option: class extends Element { constructor(label, value) { super('option'); this.textContent = label; this.value = value; } },
    FormData: class { constructor(element) { return Object.entries(element.formValues ?? {}); } },
    Blob,
  });
  client.mount(env, doc);
  async function settle() {
    for (let i = 0; i < 100 && nodes.refresh.disabled; i++) await delay(5);
    assert.equal(nodes.refresh.disabled, false, 'la transacción de UI termina');
  }
  async function act(id, event, value) {
    const node = typeof id === 'string' ? nodes[id] : id;
    if (event === 'submit') node.formValues = value;
    else if (value !== undefined) node.value = value;
    await node.trigger(event);
    await settle();
  }
  const open = () => act('open-report', 'change', 'r');
  const binaryButton = () => nodes['evidence-results'].querySelectorAll('button')
    .find(node => /Descargar/.test(node.textContent));
  return { nodes, requests, downloads, confirmations, decoded, settle, open, act, binaryButton, storageReads: () => storageReads };
}

test('GAS Workspace: revisor sin secciones vivas abre el informe y solo descarga anexos por edición', async () => {
  const h = harness({ host: 'localhost' });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['demo-controls'].hidden, true);
  assert.equal(h.nodes['mode-note'].hidden, true);
  assert.equal(h.nodes['report-space'].hidden, false);
  assert.equal(h.nodes['work-grid'].hidden, true);
  assert.match(h.nodes['workflow-snapshot-content'].allText, /Solo envío fijo/);
  assert.equal(h.nodes['evidence-writer'].hidden, true);
  assert.deepEqual(h.requests, [
    ['list', {}], ['workflowGet', { reportId: 'r' }], ['getReport', { reportId: 'r' }],
    ['workflowReadEdition', { reportId: 'r', editionId: 'actual' }], ['evidenceList', { reportId: 'r', editionId: 'actual' }],
  ]);
  await h.act('workflow-edition', 'change', 'anterior');
  const button = h.binaryButton();
  assert.match(button.attributes['aria-label'], /Anexo/);
  await h.act(button, 'click');
  assert.deepEqual(h.requests.at(-1), ['evidenceDownload', { reportId: 'r', editionId: 'anterior', evidenceId: 'ev', versionId: 'v' }]);
  assert.equal(h.downloads[0].filename, 'Anexo.pdf');
  assert.deepEqual([...new Uint8Array(await h.downloads[0].blob.arrayBuffer())], [1, 2, 3]);
  assert.doesNotMatch(h.nodes['evidence-results'].allText, /no-exponer/);
});

test('GAS sin propiedad capabilities conserva las acciones legado', async () => {
  const h = harness({ actor: coordinator, capabilities: absentCapabilities });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['workflow-space'].hidden, true);
  assert.equal(h.nodes['work-grid'].hidden, false);
  await h.act('generate-draft', 'click');
  await h.act('export-pdf', 'click');
  assert.deepEqual(h.requests, [
    ['list', {}], ['getReport', { reportId: 'r' }], ['draft', { reportId: 'r' }], ['exportDocument', { reportId: 'r', format: 'pdf' }],
  ]);
});

test('GAS con capabilities anunciado e inválido no cae a legado ni abre informes', async () => {
  for (const capabilities of [null, { ...profile, version: 2 }, { ...profile, mode: 'demo' },
    { ...profile, workflow: 'true' }, { ...profile, maxUploadBytes: 1048577 },
    { ...profile, uploadMimeTypes: ['.pdf'] }]) {
    const h = harness({ actor: coordinator, capabilities });
    await h.settle();
    assert.equal(h.nodes['workspace'].hidden, true);
    assert.equal(h.nodes['capabilities-recovery'].hidden, false);
    assert.equal(h.nodes['refresh-capabilities'].disabled, false);
    for (const id of ['open-report', 'generate-draft', 'export-pdf', 'create-report', 'sync-programs']) {
      assert.equal(h.nodes[id].disabled, true, id);
    }
    await h.open();
    await h.act('generate-draft', 'click');
    await h.act('export-pdf', 'click');
    await h.act('sync-programs', 'click');
    await h.act('program-form', 'submit', { name: 'No crear' });
    await h.act('report-form', 'submit', { reportYear: '2026' });
    assert.deepEqual(h.requests, [['list', {}]]);
  }
});

test('GAS desbloquea la vista al actualizar un perfil rechazado por uno válido', async () => {
  let lists = 0;
  const h = harness({ actor: coordinator, replies: {
    list: () => ({ ok: true, data: { actor: coordinator, programs: [], macrostructures: [],
      assignees: [], reports: [report], capabilities: ++lists === 1 ? { ...profile, version: 2 } : profile } }),
  } });
  await h.settle();
  assert.equal(h.nodes['workspace'].hidden, true);
  await h.act('refresh-capabilities', 'click');
  assert.equal(h.nodes['capabilities-recovery'].hidden, true);
  assert.equal(h.nodes['open-report'].disabled, false);
  await h.open();
  assert.deepEqual(h.requests.slice(0, 4), [
    ['list', {}], ['list', {}], ['workflowGet', { reportId: 'r' }], ['getReport', { reportId: 'r' }],
  ]);
});

test('GAS Workspace: apaga custodia binaria y exportación sin perder metadatos ni TXT', async () => {
  const h = harness({ actor: coordinator, flow: { ...workflow, canExport: true },
    capabilities: { ...profile, evidenceBinary: false, docsExport: false } });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['evidence-space'].hidden, false);
  assert.match(h.nodes['evidence-results'].allText, /Anexo/);
  assert.equal(h.binaryButton(), undefined);
  assert.equal(h.nodes['evidence-writer'].hidden, true);
  assert.equal(h.nodes['export-pdf'].disabled, true);
  assert.equal(h.nodes['export-docx'].disabled, true);
  await h.act('export-pdf', 'click');
  await h.act('generate-draft', 'click');
  assert.equal(h.requests.some(([action]) => action === 'exportDocument'), false);
  assert.deepEqual(h.requests.at(-1), ['workflowDocumentModel', { reportId: 'r', editionId: 'actual' }]);
  assert.match(h.nodes['draft-text'].textContent, /Solo envío fijo/);
});

test('GAS Workspace: sin metadatos no llama evidencia, y sin flujo tampoco consulta workflowGet', async () => {
  for (const flags of [{ evidenceMetadata: false }, { workflow: false }]) {
    const h = harness({ capabilities: { ...profile, ...flags } });
    await h.settle();
    await h.open();
    assert.equal(h.nodes['evidence-space'].hidden, true);
    assert.equal(h.requests.some(([action]) => action === 'evidenceList'), false);
    assert.equal(h.requests.some(([action]) => action === 'workflowGet'), flags.workflow !== false);
  }
});

test('si sincronizar el catálogo cambia el perfil de GAS, no deja acciones de flujo de la vista anterior', async () => {
  let synced = false;
  const h = harness({ actor: coordinator, flow: { ...workflow, canExport: true }, replies: {
    list: () => ({ ok: true, data: { actor: coordinator, programs: [], macrostructures: [],
      assignees: [], reports: [report], capabilities: { ...profile, workflow: !synced } } }),
    syncPrograms: () => { synced = true; return { ok: true, data: { added: 0 } }; },
  } });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['workflow-space'].hidden, false);
  await h.act('sync-programs', 'click');
  assert.equal(h.nodes['report-space'].hidden, true);
  assert.equal(h.nodes['workflow-space'].hidden, true);
  assert.equal(h.nodes['export-pdf'].disabled, true);
});

test('GAS Workspace: un envío fijo no disponible no cae a la vista ni a la lista viva del revisor', async () => {
  const h = harness({ replies: {
    workflowReadEdition: () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'No disponible' } }),
  } });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['report-space'].hidden, false);
  assert.equal(h.nodes['work-grid'].hidden, true);
  assert.equal(h.nodes['evidence-space'].hidden, true);
  assert.equal(h.nodes['workflow-action-area'].hidden, true);
  assert.match(h.nodes['workflow-edition-note'].textContent, /No disponible/);
  assert.equal(h.requests.some(([action]) => action === 'evidenceList'), false);
});

test('GAS Workspace: exporta solo formato y edición seleccionada; limita el DTO antes de decodificar', async () => {
  const h = harness({ actor: coordinator, flow: { ...workflow, canExport: true }, capabilities: { ...profile, maxExportBytes: 3 },
    replies: { exportDocument: payload => ({ ok: true, data: payload.format === 'pdf'
      ? { filename: 'edicion.pdf', mimeType: PDF, base64: 'AQIDBA==', url: 'https://privado.example' }
      : { filename: 'edicion.docx', mimeType: DOCX, base64: 'AQID' } }) } });
  await h.settle();
  await h.open();
  await h.act('workflow-edition', 'change', 'anterior');
  await h.act('export-pdf', 'click');
  assert.deepEqual(h.requests.at(-1), ['exportDocument', { reportId: 'r', editionId: 'anterior', format: 'pdf' }]);
  assert.deepEqual(h.decoded, []);
  assert.match(h.nodes.error.textContent, /límite/);
  await h.act('export-docx', 'click');
  assert.deepEqual(h.requests.at(-1), ['exportDocument', { reportId: 'r', editionId: 'anterior', format: 'docx' }]);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].blob.type, DOCX);
  assert.match(h.downloads[0].filename, /\.docx$/);
});

test('GAS Workspace: Devuelto no exporta desde trabajo; el mismo ID se exporta solo desde el envío fijo elegido', async () => {
  const h = harness({ actor: coordinator, flow: returnedFlow, sections: correctedSections });
  await h.settle();
  await h.open();
  const buttons = ['generate-draft', 'export-docx', 'export-pdf'];
  assert.equal(h.nodes['work-grid'].hidden, false);
  assert.equal(h.nodes['workflow-edition'].value, '');
  assert.equal(h.nodes['export-note'].hidden, false);
  assert.match(h.nodes['export-note'].textContent, /envío fijo.*correcciones.*reenviar/i);
  const before = h.requests.length;
  for (const id of buttons) {
    assert.equal(h.nodes[id].disabled, true, id);
    await h.act(id, 'click');
  }
  assert.equal(h.requests.length, before, 'ni siquiera un evento directo puede lanzar la exportación');
  await h.act('workflow-edition', 'change', 'actual');
  assert.equal(h.nodes['work-grid'].hidden, true);
  assert.equal(h.nodes['workflow-snapshot'].hidden, false);
  assert.match(h.nodes['workflow-snapshot-content'].allText, /Solo envío fijo/);
  assert.equal(h.nodes['export-note'].hidden, true);
  assert.ok(h.requests.some(([action, payload]) => action === 'workflowReadEdition' && payload.editionId === 'actual'));
  for (const id of buttons) {
    assert.equal(h.nodes[id].disabled, false, id);
    await h.act(id, 'click');
  }
  assert.deepEqual(h.requests.slice(-3), [
    ['workflowDocumentModel', { reportId: 'r', editionId: 'actual' }],
    ['exportDocument', { reportId: 'r', editionId: 'actual', format: 'docx' }],
    ['exportDocument', { reportId: 'r', editionId: 'actual', format: 'pdf' }],
  ]);
  assert.match(h.nodes['draft-text'].textContent, /Solo envío fijo/);
  assert.doesNotMatch(h.nodes['draft-text'].textContent, /Corrección guardada/);
  await h.act('workflow-edition', 'change', '');
  assert.equal(h.nodes['draft-space'].hidden, true);
  assert.ok(buttons.every(id => h.nodes[id].disabled));
});

// Opt-in browser regression: point SIAC4_CHROMIUM at an existing Chrome/Edge binary.
test('DOM Chromium: Devuelto bloquea los clics en trabajo y exporta el mismo ID al elegir el envío fijo', {
  skip: process.env.SIAC4_CHROMIUM ? false : 'Configure SIAC4_CHROMIUM con un binario Chromium ya instalado.',
}, async () => {
  const { execFile } = require('node:child_process');
  const { mkdtemp, writeFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { pathToFileURL } = require('node:url');
  const { promisify } = require('node:util');
  const root = await mkdtemp(join(tmpdir(), 'siac4-dom-'));
  const fixture = { actor: coordinator, report, flow: returnedFlow, sections: correctedSections,
    frozen: model('actual'), capabilities: profile, mimeTypes: { docx: DOCX, pdf: PDF } };
  const setup = ({ actor, report, flow, sections, frozen, capabilities, mimeTypes }) => {
    const requests = [];
    const bridge = {
      withSuccessHandler(fn) { this.success = fn; return this; },
      withFailureHandler(fn) { this.failure = fn; return this; },
      rpc(action, payload) {
        requests.push([action, payload]);
        const data = {
          list: { actor, programs: [], macrostructures: [], reports: [report], capabilities },
          workflowGet: flow, getReport: { report, sections }, evidenceList: { items: [] },
          workflowReadEdition: frozen, workflowDocumentModel: frozen,
          exportDocument: { filename: `edicion.${payload.format}`, mimeType: mimeTypes[payload.format], base64: 'AQID' },
        }[action];
        if (data) this.success({ ok: true, data });
        else this.failure(new Error(action));
      },
    };
    window.google = { script: { run: bridge } };
    HTMLAnchorElement.prototype.click = () => {};
    const $ = id => document.getElementById(id);
    const change = (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event('change', { bubbles: true })); };
    const settle = async () => {
      for (let i = 0; i < 40 && $('refresh').disabled; i++) await new Promise(resolve => setTimeout(resolve, 10));
      if ($('refresh').disabled) throw new Error('la UI no termina');
    };
    const insist = (condition, message) => { if (!condition) throw new Error(message); };
    const run = async () => {
      await settle();
      change('open-report', 'r');
      await settle();
      const buttons = ['generate-draft', 'export-docx', 'export-pdf'].map($);
      insist(!$('work-grid').hidden && !$('export-note').hidden && buttons.every(button => button.disabled), 'vista viva no bloqueada');
      const before = requests.length;
      buttons.forEach(button => button.click());
      insist(requests.length === before, 'se lanzó un RPC desde trabajo');
      change('workflow-edition', 'actual');
      await settle();
      insist($('work-grid').hidden && !$('workflow-snapshot').hidden && buttons.every(button => !button.disabled), 'envío no exportable');
      for (const button of buttons) { button.click(); await settle(); }
      const expected = [
        ['workflowDocumentModel', { reportId: 'r', editionId: 'actual' }],
        ['exportDocument', { reportId: 'r', editionId: 'actual', format: 'docx' }],
        ['exportDocument', { reportId: 'r', editionId: 'actual', format: 'pdf' }],
      ];
      insist(JSON.stringify(requests.slice(-3)) === JSON.stringify(expected), 'DTO incorrecto');
      insist($('draft-text').textContent.includes('Solo envío fijo'), 'el TXT no contiene el envío');
      document.documentElement.dataset.siac4Dom = 'passed';
    };
    window.addEventListener('load', () => run().catch(error => { document.documentElement.dataset.siac4Dom = error.message; }));
  };
  try {
    const file = join(root, 'fixture.html');
    await writeFile(file, html.replace("<?!= include_('Styles'); ?>", read('Styles.html'))
      .replace("<?!= include_('Client'); ?>", `<script>(${setup})(${JSON.stringify(fixture)});</script>\n${read('Client.html')}`));
    const { stdout } = await promisify(execFile)(process.env.SIAC4_CHROMIUM, [
      '--headless', '--disable-background-networking', '--disable-extensions', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND',
      `--user-data-dir=${join(root, 'profile')}`, '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(file).href,
    ], { timeout: 20000 });
    assert.equal(/data-siac4-dom="([^"]*)"/.exec(stdout)?.[1], 'passed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('GAS Workspace: un borrador preliminar sin envío fijo se exporta en los tres formatos', async () => {
  const h = harness({ actor: coordinator, flow: { ...workflow, editable: true, state: 'Borrador', canExport: true,
    editions: [{ editionId: 'actual', state: 'Borrador', submittedAt: null }] } });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['work-grid'].hidden, false);
  assert.equal(h.nodes['export-note'].hidden, true);
  for (const id of ['generate-draft', 'export-docx', 'export-pdf']) {
    assert.equal(h.nodes[id].disabled, false, id);
    await h.act(id, 'click');
  }
  assert.deepEqual(h.requests.slice(-3), [
    ['workflowDocumentModel', { reportId: 'r', editionId: 'actual' }],
    ['exportDocument', { reportId: 'r', editionId: 'actual', format: 'docx' }],
    ['exportDocument', { reportId: 'r', editionId: 'actual', format: 'pdf' }],
  ]);
});

test('GAS Workspace: descarga rechaza longitud declarada o codificada inválida antes de atob', async () => {
  const attempts = [
    { byteLength: 4, base64: 'AQIDBA==' },
    { byteLength: 2, base64: 'AQID' },
    { byteLength: 3, base64: '!!!!' },
    { byteLength: 1, base64: 'AQ==' + 'A'.repeat(100) },
    { byteLength: 3, base64: 'AQI\n' },
    { byteLength: 1, base64: 'AB==' },
  ];
  const h = harness({ capabilities: { ...profile, maxDownloadBytes: 3 }, replies: {
    evidenceDownload: () => ({ ok: true, data: { filename: 'Anexo.pdf', mimeType: PDF, ...attempts.shift() } }),
  } });
  await h.settle();
  await h.open();
  for (let left = attempts.length; left > 0; left--) {
    const button = h.binaryButton();
    assert.ok(button, 'descarga mediada por edición disponible');
    await h.act(button, 'click');
    assert.equal(h.nodes.error.hidden, false);
  }
  assert.deepEqual(h.decoded, []);
  assert.deepEqual(h.downloads, []);
});

test('GAS Workspace: limita antes de leer el archivo y recupera el UUID solo en memoria', async () => {
  const h = harness({ actor: coordinator, flow: { ...workflow, state: 'Borrador', editable: true, canAssign: true },
    sections: [{ id: 's', title: 'Sección', assignees: [coordinator.email] }], capabilities: { ...profile, maxUploadBytes: 3 },
    replies: {
      evidenceUpload: () => ({ ok: false, error: { code: 'EVIDENCE_COMMIT_UNCERTAIN', message: 'Acuse perdido' } }),
      evidenceOperationStatus: () => ({ ok: true, data: { committed: true } }),
    } });
  await h.settle();
  await h.open();
  const check = h.nodes['evidence-sections'].querySelector('input');
  assert.ok(check, 'la sección se ofrece como destino');
  check.checked = true;
  const values = { title: 'Anexo', responsible: 'funcional@workspace.example', origin: 'Origen', actor: 'intruso',
    role: 'intruso', storageId: 'no-enviar' };
  let reads = 0;
  const file = (size, type) => ({
    name: 'Anexo.pdf', size, type, async arrayBuffer() { reads++; return Uint8Array.of(1, 2, 3).buffer; },
  });
  for (const invalid of [file(4, PDF), file(3, 'text/html')]) {
    h.nodes['evidence-file'].files = [invalid];
    await h.act('evidence-form', 'submit', values);
    assert.equal(h.nodes.error.hidden, false);
  }
  assert.equal(reads, 0);
  assert.equal(h.requests.some(([action]) => action === 'evidenceUpload'), false);
  h.nodes['evidence-file'].files = [file(3, PDF)];
  await h.act('evidence-form', 'submit', values);
  assert.ok(reads > 0);
  const [, upload] = h.requests.at(-1);
  const operationId = upload.command.operationId;
  assert.match(operationId, /^[\da-f-]{36}$/i);
  assert.deepEqual(h.requests.at(-1), ['evidenceUpload', {
    command: { reportId: 'r', editionId: 'actual', expectedRevision: 9, operationId, title: 'Anexo', sectionIds: ['s'],
      metadata: { responsible: 'funcional@workspace.example', origin: 'Origen' } },
    fileName: 'Anexo.pdf', mimeType: PDF, base64: 'AQID',
  }]);
  assert.equal(h.nodes['evidence-recovery'].hidden, false);
  await h.act(h.nodes['evidence-recovery-list'].querySelector('button'), 'click');
  assert.deepEqual(h.requests.find(([action]) => action === 'evidenceOperationStatus'),
    ['evidenceOperationStatus', { reportId: 'r', editionId: 'actual', expectedRevision: 9, operationId }]);
  assert.equal(h.nodes['evidence-recovery'].hidden, true);
  assert.equal(h.storageReads(), 0);
});

test('GAS Workspace: coordinación guarda coasignación con revisión y muestra el historial del servidor', async () => {
  const section = { id: 's', title: 'Sección', revision: 0, assignees: [coordinator.email] };
  const active = { ...workflow, state: 'Borrador', editable: true, canAssign: true };
  let saves = 0;
  const h = harness({ actor: coordinator, flow: active, sections: [section], replies: {
    workflowAssign: () => { saves++; return { ok: true, data: { revision: 10, sectionRevision: 1 } }; },
    getReport: () => ({ ok: true, data: { report, sections: [saves
      ? { ...section, revision: 1, assignees: [coordinator.email, 'otra@workspace.example'] } : section] } }),
    workflowGet: () => ({ ok: true, data: saves ? { ...active, revision: 10, history: [{
      action: 'workflowAssign', sectionId: 's', assignees: [coordinator.email, 'otra@workspace.example'],
    }] } : active }),
  } });
  await h.settle();
  await h.open();
  const sectionButton = h.nodes.sections.querySelector('button');
  h.nodes.sections.trigger('click', { target: { closest: () => sectionButton } });
  assert.equal(h.nodes['workflow-assignment'].hidden, false);
  const assignees = h.nodes['workflow-assignees'].querySelectorAll('input');
  assignees.find(input => input.value === 'otra@workspace.example').checked = true;
  await h.act('workflow-assignment', 'submit', { dueDate: '2026-11-27' });
  const [, payload] = h.requests.find(([action]) => action === 'workflowAssign');
  assert.match(payload.operationId, /^[\da-f-]{36}$/i);
  assert.deepEqual(payload, { reportId: 'r', editionId: 'actual', expectedRevision: 9, sectionId: 's',
    assignees: [coordinator.email, 'otra@workspace.example'], dueDate: '2026-11-27', operationId: payload.operationId });
  assert.match(h.nodes['workflow-history'].allText, /Asignación de responsables.*otra@workspace\.example/);
  assert.doesNotMatch(h.nodes.status.textContent, /simula|identidad/i);
});

test('GAS Workspace: el botón de aprobación confirma una acción de prueba y escribe sin campo actor', async () => {
  const h = harness({ actor: coordinator, flow: { ...workflow, state: 'Validado', canExport: true, transitions: ['approve'] },
    replies: { workflowTransition: () => ({ ok: true, data: { state: 'Aprobado', editionId: 'actual' } }) } });
  await h.settle();
  await h.open();
  assert.equal(h.nodes['workflow-action-area'].hidden, false);
  assert.match(h.nodes['workflow-action'].allText, /Aprobar.*prueba/);
  await h.act('workflow-transition', 'submit', { transition: 'approve', observation: 'no enviar' });
  assert.match(h.confirmations[0], /prueba/);
  const [, command] = h.requests.find(([action]) => action === 'workflowTransition');
  assert.match(command.operationId, /^[\da-f-]{36}$/i);
  assert.deepEqual(command, { reportId: 'r', editionId: 'actual', expectedRevision: 9, transition: 'approve', operationId: command.operationId });
});
