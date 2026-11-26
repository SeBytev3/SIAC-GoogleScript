'use strict';

// Build-time Word (.docx) import & Chart preview/insert UI injection into GmailClient.html.
const authoringHelpers = String.raw`
  function siac42RenderWordBlocks(host, blocks) {
    for (const block of blocks ?? []) {
      if (block.kind === 'table') {
        const wrapper = add(host, 'div'); wrapper.className = 'scroll';
        const tbl = add(wrapper, 'table');
        const body = add(tbl, 'tbody');
        for (const row of block.rows ?? []) {
          const tr = add(body, 'tr');
          for (const cell of row.cells ?? []) {
            const td = add(tr, 'td', '');
            if (cell.colSpan > 1) td.colSpan = cell.colSpan;
            siac42RenderWordBlocks(td, cell.blocks);
          }
        }
      } else {
        const text = (block.inlines ?? []).map(item => {
          if (item.kind === 'text') return item.text;
          if (item.kind === 'reference') return (item.inlines ?? []).map(part => part.text).join('');
          return '';
        }).join('');
        if (text) add(host, block.kind === 'heading' ? 'h5' : 'p', text);
      }
    }
  }
  function siac42RenderSectionExtras(ctx, area, flow, section) {
    for (const chart of section.charts ?? []) {
      para(area, 'Gráfica registrada (' + chart.kind + '): ' + (chart.title || chart.chartId));
    }
    for (const imp of section.wordImports ?? []) {
      const box = add(area, 'div');
      para(box, 'Contenido incorporado desde Word (' + imp.blocks.length + ' bloques)');
      siac42RenderWordBlocks(box, imp.blocks);
    }
    if (!flow.active || !liveView(flow) || !section.canEdit || !flow.writableSectionIds.includes(section.id) ||
        !ctx.s || !dashboard) return;
    const entry = dashboard.catalog.reports.find(item => item.id === ctx.reportId);
    if (!entry) return;
    if (section.canDirectEdit ?? section.canEdit) {
      const wordForm = form(area, 'Importar contenido Word (.docx)', 'word-' + section.id);
      const wordFile = field(wordForm.fields, 'Documento Word (.docx)', 'docx', { type: 'file', accept: '.docx', required: true });
      const wordPreviewHost = add(area, 'div');
      let pendingWord = null;
      submit(wordForm, 'Previsualizar Word', async () => {
        const selected = wordFile.files[0];
        wordFile.value = '';
        if (!selected || !selected.size || selected.size > 1048576) throw 'UNSUPPORTED_MEDIA_TYPE';
        const base64 = await readFile(ctx, selected);
        ensure(ctx);
        const view = await rpc(ctx, 'siac42WordPreview', {
          programId: entry.programId, reportId: ctx.reportId, editionId: flow.editionId,
          sectionId: section.id, base64,
        });
        ensure(ctx);
        wordPreviewHost.replaceChildren();
        pendingWord = { view, base64, operationId: uuid() };
        para(wordPreviewHost, 'Bloques extraídos: ' + view.blocks.length + ' · Confirmable: ' + (view.canConfirm ? 'Sí' : 'No'));
        for (const w of view.warnings ?? []) para(wordPreviewHost, w);
        siac42RenderWordBlocks(wordPreviewHost, view.blocks);
        if (view.canConfirm) {
          button(wordPreviewHost, 'Incorporar al final de la sección', () => perform(ctx, async () => {
            if (!pendingWord) return;
            await rpc(ctx, 'siac42WordConfirm', {
              programId: entry.programId, reportId: ctx.reportId, editionId: flow.editionId,
              sectionId: section.id, mode: 'append',
              expectedRevision: pendingWord.view.expectedRevision,
              expectedSectionRevision: pendingWord.view.expectedSectionRevision,
              digest: pendingWord.view.digest, previewProof: pendingWord.view.previewProof,
              operationId: pendingWord.operationId, base64: pendingWord.base64,
            });
            pendingWord = null;
            await loadReport(ctx.reportId, ctx.chosen, 'Contenido Word incorporado.', true);
          }), 'confirm-word-' + section.id);
        }
        status('Vista previa de Word lista.');
      }, ctx);
    }

    const editableTables = (section.tableTemplates ?? []).filter(t => (t.canChart ?? t.canEdit) &&
      (section.savedTables ?? []).some(saved => saved.templateId === t.id && saved.rows.length));
    if (editableTables.length) {
      const chartForm = form(area, 'Solicitar gráfica desde tabla', 'chart-' + section.id);
      const tbl = field(chartForm.fields, 'Tabla fuente', 'tableId', { tag: 'select',
        options: editableTables.map(t => [t.id, t.title]) });
      const kind = field(chartForm.fields, 'Tipo de gráfica', 'kind', { tag: 'select',
        options: [['bar', 'Barras'], ['line', 'Líneas'], ['pie', 'Circular']] });
      const labelCol = field(chartForm.fields, 'Índice columna de etiquetas', 'labelCol', { type: 'number', value: '0', min: 0, max: 15, required: true });
      const seriesCol = field(chartForm.fields, 'Índice columna numérica', 'seriesCol', { type: 'number', value: '1', min: 0, max: 15, required: true });
      const chartTitle = field(chartForm.fields, 'Título de la gráfica', 'title', { maxLength: 120 });
      const chartOut = add(area, 'div');
      submit(chartForm, 'Previsualizar gráfica', async () => {
        const selectedTable = editableTables.find(t => t.id === tbl.value) || editableTables[0];
        const baseCmd = {
          programId: entry.programId, reportId: ctx.reportId, editionId: flow.editionId, expectedRevision: flow.revision,
          sectionId: section.id, anchorId: selectedTable.anchorId || section.id, revision: section.revision,
          kind: kind.value, source: { kind: 'table', tableId: selectedTable.id },
          columns: { label: Number(labelCol.value), series: [{ column: Number(seriesCol.value) }] },
          options: { ...(chartTitle.value.trim() ? { title: chartTitle.value.trim() } : {}) },
        };
        const preview = await rpc(ctx, 'siac42ChartPreview', baseCmd);
        ensure(ctx);
        chartOut.replaceChildren();
        para(chartOut, 'Vista previa (' + preview.preview.kind + '): ' + (preview.preview.options.title || selectedTable.title));
        const list = add(chartOut, 'ul');
        for (const row of preview.preview.rows) add(list, 'li', row.join(' : '));
        const opId = uuid();
        button(chartOut, 'Insertar gráfica en el informe', () => perform(ctx, async () => {
          await rpc(ctx, 'siac42ChartInsert', { ...baseCmd, operationId: opId });
          await loadReport(ctx.reportId, ctx.chosen, 'Gráfica insertada en la edición.', true);
        }), 'insert-chart-' + section.id);
        status('Vista previa de gráfica generada.');
      }, ctx);
    }
  }
`;

function insertUnique(source, before, after, label) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + 1) !== -1) {
    throw new Error(`Ancla Authoring UI inválida: ${label}.`);
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

function transformAuthoringClient(html) {
  if (html.includes('function siac42RenderSectionExtras(')) {
    throw new Error('La UI ya contiene los controles de Word y gráficas.');
  }
  html = insertUnique(html,
    '    if (flow.active && liveView(flow) && flow.evidenceWritableSectionIds.includes(section.id)) uploads(ctx, area, flow, section.id, caps);',
    '    siac42RenderSectionExtras(ctx, area, flow, section);\n' +
      '    if (flow.active && liveView(flow) && flow.evidenceWritableSectionIds.includes(section.id)) uploads(ctx, area, flow, section.id, caps);',
    'section-extras-hook');
  return insertUnique(html, '  function renderSection(ctx, host, flow, section, caps) {',
    `${authoringHelpers}\n  function renderSection(ctx, host, flow, section, caps) {`, 'authoring-helpers');
}

module.exports = { transformAuthoringClient };
