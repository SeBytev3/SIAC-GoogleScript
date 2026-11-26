// Offline benchmark. The VM receives doubles only; no Google credentials or I/O.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const { packageFiles } = require('./stage-siac41-gmail.cjs');

const notice = 'SOLO PILOTO — NO INSTITUCIONAL';
const folder = 'synthetic_docs_folder', owner = 'custody@fixture.invalid', permission = 'synthetic_owner';
const hidden = 'fixture_private_identifier_1234';
const docMime = 'application/vnd.google-apps.document';
const pdf = 'application/pdf';
const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const samples = new Map([[docx, Buffer.from('504b03041234', 'hex')], [pdf, Buffer.from('%PDF-double')]]);
const formats = [['docx', docx], ['pdf', pdf]];

function doubles() {
  const counts = { creates: 0, fetches: 0, custody: 0, oauth: 0, seals: 0 };
  let trace, current;
  const sections = new Set(['HEADING1', 'HEADING2', 'HEADING3', 'HEADING4', 'HEADING5', 'HEADING6']);
  const keys = list => Object.fromEntries(list.map(key => [key, key]));
  function recorder(target) {
    return {
      setHeadingAttributes() {},
      appendParagraph(text) {
        const line = { text };
        target.push(line);
        return { setHeading(heading) { line.heading = heading; }, editAsText: () => ({ setAttributes() {} }) };
      },
      appendImage(blob) {
        assert.equal(blob.type, 'image/png');
        const bytes = Buffer.from(blob.bytes);
        assert.equal(bytes.readUInt32BE(16), 2322);
        assert.equal(bytes.readUInt32BE(20), 246);
        target.push({ image: true });
        return { setWidth(width) { assert.equal(width, 387); return this; }, setHeight(height) { assert.equal(height, 41); } };
      },
      appendTable(cells) {
        target.push({ cells });
        return { getCell(row, column) {
          assert.equal(typeof cells[row][column], 'string');
          return { setBackgroundColor() {}, editAsText: () => ({ setAttributes() {} }) };
        } };
      },
    };
  }
  const context = vm.createContext({
    Utilities: {
      base64Decode: input => [...Buffer.from(input, 'base64')],
      newBlob: (bytes, type) => ({ bytes, type }),
      base64Encode: bytes => Buffer.from(bytes).toString('base64'),
    },
    DocumentApp: {
      Attribute: keys(['FONT_FAMILY', 'FONT_SIZE', 'FOREGROUND_COLOR', 'BOLD', 'ITALIC']),
      ParagraphHeading: keys([...sections, 'NORMAL', 'TITLE']),
      openById(id) {
        assert.equal(id, current);
        return { getId: () => id, getBody: () => recorder(trace.body),
          addFooter: () => recorder(trace.footer), saveAndClose() { trace.closed = true; } };
      },
    },
    Drive: {
      Files: {
        create(request, _, options) {
          assert.equal(request.mimeType, docMime);
          assert.equal(request.parents.join(','), folder);
          assert.match(request.name, /privado de piloto/);
          assert.equal(options.supportsAllDrives, false);
          trace = { body: [], footer: [], closed: false };
          current = `synthetic_doc_${++counts.creates}`;
          return { id: current };
        },
        get(id, options) {
          assert.ok(id === folder || id === current);
          assert.equal(options.includePermissionsForView, 'published');
          const fields = id === folder ? { mimeType: 'application/vnd.google-apps.folder' } : { mimeType: docMime, parents: [folder] };
          return { id, ...fields, owners: [{ emailAddress: owner, permissionId: permission }],
            ownedByMe: true, trashed: false, shared: false };
        },
      },
      Permissions: { list(id, options) {
        assert.ok(id === folder || id === current);
        assert.equal(options.includePermissionsForView, 'published');
        return { permissions: [{ id: permission, type: 'user', role: 'owner', emailAddress: owner }] };
      } },
    },
    ScriptApp: { getOAuthToken: () => { counts.oauth++; return 'synthetic-in-memory-only'; } },
    UrlFetchApp: { fetch(raw, options) {
      const url = new URL(raw);
      assert.equal(url.origin + url.pathname, `https://www.googleapis.com/drive/v3/files/${current}/export`);
      assert.equal(options.followRedirects, false);
      assert.equal(options.validateHttpsCertificates, true);
      assert.equal(options.headers.Authorization, 'Bearer synthetic-in-memory-only');
      const bytes = samples.get(url.searchParams.get('mimeType'));
      assert.ok(bytes && trace.closed);
      counts.fetches++;
      return { getResponseCode: () => 200, getContent: () => [...bytes] };
    } },
  });
  for (const { name, source } of packageFiles().filter(item => item.name.endsWith('.gs')).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    vm.runInContext(fs.readFileSync(source, 'utf8'), context, { filename: name });
  }

  const runtime = { requirePrivateCustody() { counts.custody++; }, config: { docsFolderId: folder, ownerEmail: owner } };
  return {
    context, counts,
    attempt(model, format) {
      const start = performance.now();
      const safe = context.siacGoogleEditionView_(model, [hidden, folder]);
      const checked = performance.now();
      const before = counts.creates;
      const rendered = context.siacGmailRenderPrivateEdition_(runtime, format, safe, () => { counts.seals++; });
      const end = performance.now();
      assert.equal(counts.creates, before + 1);
      return { trace, rendered, preflight: checked - start, simulatedRenderAndExport: end - checked, total: end - start };
    },
  };
}

function modelFor(ctx, template, groups) {
  const source = ctx.siacDocumentLayouts_()[template.id];
  const nodes = [], layout = {};
  for (let g = 1; g <= groups; g++) for (const node of template.nodes) {
    const id = `g${g}-${node.id}`;
    nodes.push({ ...node, id, parentId: node.parentId && `g${g}-${node.parentId}`, title: `${node.title} · bloque ${g}` });
    const { number, tables } = source[node.id];
    layout[id] = { number: `${g}.${number}`,
      ...(tables ? { tables: tables.map(table => ({ ...table, title: `${table.title} ${g}`, anchorId: `g${g}-${table.anchorId}` })) } : {}) };
  }

  const sections = ctx.siacInstantiateSections_(nodes);
  const documentLayout = ctx.siacReadDocumentLayout_(layout, sections);
  const evidence = new Map();
  for (const [i, section] of [...sections.values()].entries()) {
    section.content = Array.from({ length: groups >= 50 ? 9 : 8 }, (_, line) =>
      `Párrafo ${i + 1}.${line + 1}: ` + 'muestra inventada, sin valor institucional. '.repeat(3).trimEnd()).join('\n');
    if (section.id.endsWith('-s1')) {
      section.references = [{ title: 'Referencia inventada', url: `https://drive.google.com/file/d/${hidden}` }];
      section.tables = [{ templateId: 't001', rows: Array.from({ length: 3 }, (_, row) =>
        [`Elemento ${section.id}.${row + 1}`, 'Valor ficticio', 'Nota sintética']) }];
    }
    if (i === 0) section.content += `\nIdentificador a retirar: ${hidden}`;
    if ((i + 1) % 6 === 0) {
      const id = `annex-${i + 1}`;
      evidence.set(id, new Map([[section.id, { kind: 'link', title: `Anexo inventado ${i + 1}`,
        versionId: `version-${i + 1}`, url: `https://example.invalid/${hidden}` }]]));
    }
  }
  const program = ctx.siacProgramSeed_()[0];
  const entry = { report: { id: 'synthetic-report', title: `Informe sintético · ${template.title}`, programId: program.id,
      period: '2026-2', reportYear: 2026, macrostructure: ctx.siacDocumentVersion_(template) }, macrostructureTitle: template.title };
  const edition = { editionId: 'synthetic-fixed-edition', state: 'Aprobado',
    snapshot: { sections, evidence, documentLayout } };
  return ctx.siacWorkflowDocumentModel_({ programs: new Map([[program.id, program]]) }, entry, edition, () => ({}));
}

function inspect(model, trace, rendered, mime) {
  assert.equal(rendered.mimeType, mime);
  assert.deepEqual(Buffer.from(rendered.base64, 'base64'), samples.get(mime)); // Marker bytes, not actual files.
  const texts = trace.body.map(part => part.text);
  const byText = new Set(texts);
  const headings = trace.body.filter(part => part.heading && /^HEADING\d$/.test(part.heading)).map(part => part.text);
  assert.equal(texts[1], model.title);
  assert.ok(byText.has(notice) && byText.has('Estado de la edición de prueba: Aprobado'));
  assert.equal(trace.footer[0]?.text, notice);
  assert.deepEqual(headings, [...model.sections.map(section => section.heading), 'Índice de anexos']);
  assert.ok(trace.closed);
  const tables = new Map(), byHeading = new Map(), annexes = [];
  let heading;
  for (const part of trace.body) {
    if (part.heading && /^HEADING\d$/.test(part.heading)) {
      heading = part.text;
      byHeading.set(heading, new Set());
    } else if (heading && part.text !== undefined) byHeading.get(heading).add(part.text);
    if (part.cells) {
      if (!tables.has(heading)) tables.set(heading, []);
      tables.get(heading).push(part.cells);
    }
    if (heading === 'Índice de anexos' && part.text !== heading) annexes.push(part.text);
  }
  const expected = JSON.parse(JSON.stringify(model));
  const sectionAnnexes = new Map(expected.evidenceIndex.map(item =>
    [item.versionId, `${item.title} (versión ${item.versionId})`]));
  for (const section of expected.sections) {
    const lines = byHeading.get(section.heading);
    for (const line of section.content.split('\n')) assert.ok(lines.has(line.replace(hidden, '[…]')));
    assert.deepEqual(JSON.parse(JSON.stringify(tables.get(section.heading) ?? [])),
      section.tables.map(item => [item.headers, ...item.rows]));
    for (const item of section.references) assert.ok(lines.has(item.title));
    for (const item of section.evidenceReferences) assert.ok(lines.has(sectionAnnexes.get(item.versionId)));
  }
  const byId = new Map(expected.sections.map(section => [section.id, section.heading]));
  assert.deepEqual(annexes, expected.evidenceIndex.map(annex =>
    `${annex.title} (versión ${annex.versionId}) — ${annex.sectionIds.map(id => byId.get(id)).join(' · ')}`));
  assert.ok(!JSON.stringify(trace).includes(hidden) && !JSON.stringify(trace).includes('https://'));
  return {
    paragraphs: texts.filter(text => text !== undefined).length,
    tables: [...tables.values()].reduce((sum, entries) => sum + entries.length, 0),
    cells: [...tables.values()].flat(2).reduce((sum, row) => sum + row.length, 0),
    annexes: annexes.length,
  };
}

function main() {
  const app = doubles(), iterations = 7;
  const templates = app.context.siacCatalog_();
  assert.equal(templates.length, 3);
  const models = [];
  const median = numbers => +[...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)].toFixed(4);
  for (const [index, template] of templates.entries()) {
    const groups = [16, 33, 52][index], sections = [48, 132, 260][index];
    const model = modelFor(app.context, template, groups);
    assert.equal(model.sections.length, sections);
    const trial = (format, mime) => {
      const result = app.attempt(model, format);
      const volumes = inspect(model, result.trace, result.rendered, mime);
      assert.equal(volumes.tables, groups);
      assert.equal(volumes.cells, groups * 12);
      assert.equal(volumes.annexes, Math.floor(sections / 6));
      return { result, volumes };
    };
    for (const format of formats) trial(...format); // Warm-up excluded for each format.
    const runs = [];
    let volumes;
    for (let i = 0; i < iterations; i++) {
      const run = trial(...formats[i % formats.length]);
      volumes = run.volumes;
      runs.push(run.result);
    }
    models.push({
      structure: template.id, sections, characters: model.sections.reduce((sum, part) => sum + part.content.length, 0),
      ...volumes, inputJsonBytes: Buffer.byteLength(JSON.stringify(model)), formats: formats.map(([name]) => name),
      medianMs: Object.fromEntries(['preflight', 'simulatedRenderAndExport', 'total'].map(key => [key, median(runs.map(run => run[key]))])),
    });
  }
  const small = modelFor(app.context, templates[0], 1);
  const bare = (count, content) => ({ ...small, evidenceIndex: [],
    sections: Array.from({ length: count }, (_, i) => ({
      id: `boundary-${i}`, heading: `Sección de límite ${i}`, depth: 0, incomplete: false, content,
      references: [], tables: [], evidenceReferences: [],
    })),
  });
  const rejected = [
    ['sections', bare(401, 'Contenido de muestra')],
    ['characters', bare(100, 'x'.repeat(4100))],
  ].map(([limit, model]) => {
    const before = { ...app.counts };
    const code = 'EXPORT_UNAVAILABLE';
    assert.throws(() => app.attempt(model, 'pdf'), { code });
    assert.deepEqual(app.counts, before);
    return { limit, code, creates: 0, fetches: 0, custody: 0, oauth: 0 };
  });
  const environment = 'Node.js local con DocumentApp/Drive simulado: no mide Google real ni fidelidad de los archivos.';
  return { environment, node: process.version, platform: os.platform(), cpu: os.cpus()[0]?.model, iterations, models, rejected };
}

try {
  if (process.argv.length !== 2) throw new Error('Uso: node scripts/measure-siac41-gmail.cjs');
  process.stdout.write(`${JSON.stringify(main(), null, 2)}\n`);
} catch (error) {
  console.error(error.stack);
  process.exitCode = 1;
}
