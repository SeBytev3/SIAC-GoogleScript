const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { inflateSync, crc32 } = require('node:zlib');

const root = path.resolve(__dirname, '..');
const run = (script, ...args) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
  encoding: 'utf8', cwd: root,
});
const stage = (...args) => run('stage-siac41-gmail.cjs', ...args);
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siac41-package-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('Gmail package uses a positive list and excludes original attestation material', t => {
  const out = path.join(scratch(t), 'out');
  const result = stage(out);
  assert.equal(result.status, 0, result.stderr);
  const common = ['Documents', 'Domain', 'DriveEvidence', 'GoogleExport', 'Journal', 'Sheets', 'Validation',
    'Workflow', 'Workspace', 'WorkspaceDrive', 'WorkspaceDriveClaims', 'WorkspaceEvidence',
    'WorkspaceEvidenceValidation', 'WorkspaceSheets'];
  const profile = ['Catalog', 'DocumentAssets', 'GmailAuth', 'GmailCode', 'GmailCustody', 'GmailOidc',
    'GmailPolicy', 'GmailProjection', 'GmailRegistry', 'GmailRegistrySheets', 'GmailRuntime', 'GmailWorkflow', 'Programs'];
  assert.deepEqual(fs.readdirSync(out).sort(), [...[...common, ...profile].map(name => `${name}.gs`),
    'appsscript.json', 'GmailIndex.html', 'GmailClient.html'].sort());
  for (const name of common) {
    assert.deepEqual(fs.readFileSync(path.join(out, `${name}.gs`)), fs.readFileSync(path.join(root, 'src', `${name}.gs`)));
  }
  for (const name of ['Catalog', 'DocumentAssets', 'Programs', 'appsscript']) {
    const file = `${name}.${name === 'appsscript' ? 'json' : 'gs'}`;
    assert.notDeepEqual(fs.readFileSync(path.join(out, file)), fs.readFileSync(path.join(root, 'src', file)));
  }
});

test('staging refuses missing, existing and repository destinations including a junction alias', t => {
  const dir = scratch(t);
  const existing = path.join(dir, 'existing');
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing, 'keep'), 'intact');
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const args of [[], [existing], [path.join(root, '.must-not-stage')], [path.join(alias, '.must-not-stage')],
    [path.join(dir, 'unused'), 'extra']]) {
    assert.notEqual(stage(...args).status, 0, JSON.stringify(args));
  }
  assert.deepEqual(fs.readdirSync(existing), ['keep']);
  assert.equal(fs.readFileSync(path.join(existing, 'keep'), 'utf8'), 'intact');
  assert.equal(fs.existsSync(path.join(alias, '.must-not-stage')), false);
  assert.equal(fs.existsSync(path.join(dir, 'unused')), false);
});

test('manifest requires a signed-in Google account and narrowly declares custody scopes and backchannel endpoints', t => {
  const out = path.join(scratch(t), 'out');
  const result = stage(out);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'appsscript.json'), 'utf8'));
  assert.deepEqual(manifest.webapp, { access: 'ANYONE', executeAs: 'USER_DEPLOYING' });
  assert.equal(manifest.runtimeVersion, 'V8');
  assert.deepEqual(manifest.oauthScopes.slice().sort(), [
    'documents', 'drive.file', 'script.external_request', 'spreadsheets', 'userinfo.email',
  ].map(scope => `https://www.googleapis.com/auth/${scope}`));
  assert.deepEqual(manifest.urlFetchWhitelist.slice().sort(), [
    'https://oauth2.googleapis.com/token', 'https://www.googleapis.com/drive/v3/files/',
    'https://www.googleapis.com/oauth2/v3/certs',
  ]);
  assert.deepEqual(manifest.dependencies.enabledAdvancedServices.map(service =>
    [service.userSymbol, service.serviceId, service.version]).sort(), [['Drive', 'drive', 'v3'], ['Sheets', 'sheets', 'v4']]);
});

test('real staged VM disallows Workspace and editor routes and loads valid synthetic templates and PNG', t => {
  const out = path.join(scratch(t), 'out');
  const result = stage(out);
  assert.equal(result.status, 0, result.stderr);
  const read = name => fs.readFileSync(path.join(out, name), 'utf8');
  const html = content => ({ getContent: () => content, addMetaTag() { return this; } });
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
    HtmlService: { createHtmlOutput: html, createHtmlOutputFromFile: name => html(read(`${name}.html`)),
      createTemplateFromFile: name => ({ evaluate: () => html(read(`${name}.html`).replace(
        /<\?!=\s*(\w+\(\));?\s*\?>/g, (_, expression) => vm.runInContext(expression, context))) }) },
    Utilities: { base64Decode: value => [...Buffer.from(value, 'base64')], newBlob: (bytes, type) => ({ bytes, type }),
      getUuid: randomUUID },
  });
  // Alternate host order: load every declaration, specifically the runtime
  // and Sheets reader, before the registry initializes its constants.
  for (const file of [
    ...fs.readdirSync(out).filter(file => file.endsWith('.gs') && file !== 'GmailRegistry.gs').sort().reverse(),
    'GmailRegistry.gs',
  ]) {
    vm.runInContext(read(file), context, { filename: file });
  }
  assert.deepEqual(Object.keys(context).filter(key => typeof context[key] === 'function' && !key.endsWith('_')).sort(),
    ['authBegin', 'authLogout', 'authRedeem', 'doGet', 'rpc']);
  assert.equal(context.rpc('list', {}, 'A'.repeat(43)).ok, false);
  assert.match(context.doGet().getContent(), /No se pudo continuar/);
  // Only the configuration gate is simulated; evaluate the actual staged doGet and server-only include.
  context.siacGmailRuntime_ = () => ({ requireConfig() {} });
  const page = context.doGet().getContent();
  assert.match(page, /SOLO PILOTO/);
  assert.match(page, /authRedeem/);
  assert.doesNotMatch(page, /<\?!=/);
  const templates = context.siacCatalog_();
  assert.deepEqual(Array.from(templates, template => template.id), ['piloto-situacional-v1', 'piloto-condiciones-v1', 'piloto-alta-v1']);
  for (const template of templates) {
    const sections = context.siacInstantiateSections_(template.nodes);
    const layout = context.siacReadDocumentLayout_(context.siacDocumentLayouts_()[template.id], sections);
    const owner = Object.keys(layout).find(id => layout[id].tables?.some(table => table.anchorId !== id));
    assert.ok(owner && layout[owner].tables.every(table => sections.has(table.anchorId)));
  }
  assert.ok(context.siacProgramSeed_().every(item => context.siacIsProgramRecord_(item) && /sintético/i.test(item.name)));
  const logo = context.siacGoogleExportLogo_();
  const png = Buffer.from(logo.bytes);
  assert.equal(logo.type, 'image/png');
  assert.equal(png.readUInt32BE(16), 2322);
  assert.equal(png.readUInt32BE(20), 246);
  const idat = [];
  let offset = 8, type;
  while (offset < png.length) {
    const size = png.readUInt32BE(offset);
    const end = offset + 8 + size;
    type = png.toString('ascii', offset + 4, offset + 8);
    assert.equal(png.readUInt32BE(end), crc32(png.subarray(offset + 4, end)), type);
    if (type === 'IDAT') idat.push(png.subarray(offset + 8, end));
    offset = end + 4;
  }
  assert.equal(type, 'IEND');
  assert.equal(offset, png.length);
  assert.equal(inflateSync(Buffer.concat(idat)).length, (1 + Math.ceil(2322 / 8)) * 246);

  // Use the real packaged RPC, policy, projection, journal and fixtures; only
  // session lookup and the durable providers are stood in for in this VM.
  const people = new Map(), events = [];
  const person = (number, grants) => {
    const id = Buffer.alloc(32, number).toString('base64url');
    people.set(id, { id, active: true, epoch: 1, journalActorKey: `actor${number}@actors.siac.invalid`,
      email: `fixture${number}@gmail.com`, status: 'bound', grants });
    return id;
  };
  const admin = person(1, [{ role: 'admin' }]), coordinator = person(2, []);
  context.siacGmailRuntime_ = () => ({
    requireConfig() {},
    config: { eventCapacity: 3000, workflowPolicy: { separateDuties: true, allowCoassignment: false, requiredSectionIds: [] } },
    auth: { session: token => people.get(token) },
    journalTransaction: work => work(events, event => events.push(event), {}),
    registry: { state: () => ({ principals: people }) },
  });
  const call = (as, action, input = {}) => {
    const result = context.rpc(action, input, as);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  };
  assert.equal(call(admin, 'syncPrograms').added, 1);
  const programId = call(admin, 'list').programs[0].id;
  people.get(coordinator).grants = [{ role: 'coordination', programId }];
  const available = call(coordinator, 'list').macrostructures;
  for (const template of available) {
    const report = call(coordinator, 'createReport', { programId, macrostructureId: template.id,
      title: 'Informe sintético de VM', period: '2026-2', reportYear: 2026, requestId: randomUUID() });
    const projected = call(coordinator, 'getReport', { reportId: report.id });
    assert.equal(projected.sections.length, template.sectionCount);
    assert.equal(projected.sections.find(section => section.id === 's2').tables[0].sourceSectionId, 's1');
    assert.equal(context.rpc('getReport', { reportId: report.id }, admin).error.code, 'NOT_FOUND');
  }
});

test('synthetic benchmark renders three staged structures and rejects overload before effects', () => {
  const result = run('measure-siac41-gmail.cjs');
  assert.equal(result.status, 0, result.stderr);
  const measurement = JSON.parse(result.stdout);
  assert.match(measurement.environment, /simulado.*no mide Google real/i);
  assert.deepEqual(measurement.models.map(model => [
    model.structure, model.sections, model.tables, model.annexes,
  ]), [
    ['piloto-situacional-v1', 48, 16, 8],
    ['piloto-condiciones-v1', 132, 33, 22],
    ['piloto-alta-v1', 260, 52, 43],
  ]);
  for (const model of measurement.models) {
    assert.equal(model.cells, model.tables * 12);
    assert.ok(model.characters > model.sections * 500);
    assert.ok(model.inputJsonBytes > model.characters);
    assert.deepEqual(model.formats, ['docx', 'pdf']);
    assert.ok(Object.values(model.medianMs).every(value => Number.isFinite(value) && value > 0));
  }
  assert.deepEqual(measurement.rejected.map(item => [item.limit, item.code, item.creates, item.fetches]), [
    ['sections', 'EXPORT_UNAVAILABLE', 0, 0], ['characters', 'EXPORT_UNAVAILABLE', 0, 0],
  ]);
});
