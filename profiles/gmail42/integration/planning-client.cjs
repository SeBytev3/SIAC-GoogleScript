'use strict';

// Build-time Planning & Excel UI injection into GmailClient.html.
const planningHelpers = String.raw`
  function siac42RenderPlanningTools(ctx, panel, show) {
    const tools = add(panel, 'div');
    const historyOut = add(panel, 'div'), scopeOut = add(panel, 'div'), xlsxOut = add(panel, 'div');
    button(tools, 'Consultar historial de permisos', () => perform(ctx, async () => {
      const data = await rpc(ctx, 'siac42PlanningHistory', {}, 20000);
      ensure(ctx);
      historyOut.replaceChildren();
      add(historyOut, 'h4', 'Historial de permisos');
      const items = data?.items ?? [];
      if (!items.length) { para(historyOut, 'Sin movimientos registrados.'); return; }
      const list = add(historyOut, 'ul');
      for (const item of items) {
        add(list, 'li', [item.at, item.action, item.principalId, item.name].filter(Boolean).join(' · '));
      }
    }), 'planning-history-btn');
    button(tools, 'Consultar ámbitos válidos', () => perform(ctx, async () => {
      const data = await rpc(ctx, 'siac42PlanningReports', {}, 20000);
      ensure(ctx);
      scopeOut.replaceChildren();
      add(scopeOut, 'h4', 'Ámbitos válidos');
      for (const prog of data?.programs ?? []) para(scopeOut, 'Programa: ' + prog.name + ' · ID: ' + prog.id);
      for (const rep of data?.reports ?? []) {
        para(scopeOut, 'Informe: ' + rep.title + ' · ID: ' + rep.id + ' (programa ' + rep.programId + ')');
        if (rep.sections?.length) {
          const list = add(scopeOut, 'ul');
          for (const sec of rep.sections) add(list, 'li', sec.title + ' · ID: ' + sec.id + (sec.parentId ? ' (padre ' + sec.parentId + ')' : ''));
        }
      }
    }), 'planning-scopes-btn');
    const excel = form(panel, 'Importar usuarios desde Excel (.xlsx)', 'excel-import-form');
    button(excel.fields, 'Descargar plantilla Excel', () => download(ctx, 'siac42UsersTemplate', {},
      1048576, 'plantilla-usuarios-siac.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 'excel-template-btn');
    const file = field(excel.fields, 'Archivo .xlsx de usuarios', 'excelFile', {
      type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', required: true,
    });
    let currentPreview = null;
    const renderPreview = preview => {
      xlsxOut.replaceChildren();
      currentPreview = preview;
      if (!preview) return;
      add(xlsxOut, 'h4', 'Vista previa de importación Excel');
      const rows = preview.rows ?? [];
      para(xlsxOut, 'Filas: ' + rows.length + ' · Aplicable: ' + (preview.canApply ? 'Sí' : 'No'));
      const list = add(xlsxOut, 'ul');
      for (const row of rows) {
        add(list, 'li', [row.status, row.name, row.email, (row.grants || []).map(g => g.role).join(','),
          (row.issues || []).length ? 'Conflictos: ' + row.issues.join(', ') : 'Válida'].filter(Boolean).join(' · '));
      }
      if (preview.canApply) {
        const applyForm = form(xlsxOut, 'Confirmar importación Excel', 'excel-apply-form');
        const checked = field(applyForm.fields, 'Confirmo aplicar exactamente esta vista previa', 'reviewed', { type: 'checkbox', required: true });
        submit(applyForm, 'Confirmar importación', async () => {
          if (!checked.checked) throw 'INVALID_INPUT';
          const receipt = await rpc(ctx, 'siac42UsersApply', { previewId: preview.previewId, reviewed: true });
          xlsxOut.replaceChildren();
          currentPreview = null;
          await show('Importación aplicada: ' + receipt.created + ' nuevos, ' + receipt.updated + ' actualizados.');
        }, ctx);
      }
    };
    submit(excel, 'Previsualizar carga Excel', async () => {
      const selected = file.files[0];
      file.value = '';
      if (!selected || !selected.size || selected.size > 1048576) throw 'UNSUPPORTED_MEDIA_TYPE';
      const base64 = await readFile(ctx, selected);
      ensure(ctx);
      const preview = await rpc(ctx, 'siac42UsersPreview', { fileName: selected.name, base64 });
      renderPreview(preview);
      status('Vista previa Excel generada.');
    }, ctx);
  }
`;

function insertUnique(source, before, after, label) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + 1) !== -1) {
    throw new Error(`Ancla Planning UI inválida: ${label}.`);
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

function transformPlanningClient(html) {
  if (html.includes('function siac42RenderPlanningTools(')) {
    throw new Error('La UI ya contiene las herramientas de Planeación.');
  }
  html = insertUnique(html,
    "    button(panel, 'Consultar padrón', () => perform(ctx, async () => { ctx.forgetCode(); await show(); }));",
    "    button(panel, 'Consultar padrón', () => perform(ctx, async () => { ctx.forgetCode(); await show(); }));\n" +
      '    siac42RenderPlanningTools(ctx, panel, show);',
    'planning-tools-hook');
  html = insertUnique(html,
    '      add(row, \'h4\', `${person.email} · ${person.status}`);',
    "      add(row, 'h4', `${person.name ? person.name + ' · ' : ''}${person.email} · ${person.status}`);",
    'person-heading-name');
  html = insertUnique(html,
    "      if (!['pending', 'bound', 'suspended'].includes(person.status)) return;",
    `      if (['pending', 'bound'].includes(person.status)) {
        const profile = form(row, 'Editar datos administrativos');
        const pName = field(profile.fields, 'Nombre completo', 'name', { value: person.name || '', required: true, maxLength: 150 });
        submit(profile, 'Guardar nombre', () => mutate('updateProfile', { principalId: person.id, name: pName.value }), ctx);
      }
      if (!['pending', 'bound', 'suspended'].includes(person.status)) return;`,
    'person-update-profile');
  html = insertUnique(html,
    '      const { base64, mimeType, filename, byteLength } = data;\n' +
      '      if (!Number.isSafeInteger(limit) || limit < 1 || typeof base64 !== \'string\' || !base64.length ||\n' +
      '          base64.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||\n' +
      '          mimeType !== mime || expectedName !== filename ||',
    '      const { base64, mimeType, fileName, filename, byteLength } = data;\n' +
      '      const actualName = filename ?? fileName;\n' +
      '      const zipExport = action === \'exportDocument\' && mimeType === \'application/zip\' && actualName === \'edicion-siac.zip\';\n' +
      '      const effectiveLimit = zipExport ? 8388608 : limit;\n' +
      '      if (!Number.isSafeInteger(effectiveLimit) || effectiveLimit < 1 || typeof base64 !== \'string\' || !base64.length ||\n' +
      '          base64.length > Math.ceil(effectiveLimit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||\n' +
      '          (!zipExport && (mimeType !== mime || expectedName !== actualName)) ||',
    'download-zip-template');
  html = insertUnique(html,
    '      if (!decoded.length || decoded.length > limit || (byteLength !== undefined && decoded.length !== byteLength) ||\n          btoa(decoded) !== base64) throw \'INVALID_INPUT\';',
    '      if (!decoded.length || decoded.length > effectiveLimit || (byteLength !== undefined && decoded.length !== byteLength) ||\n          btoa(decoded) !== base64) throw \'INVALID_INPUT\';',
    'download-limit-check');
  html = insertUnique(html,
    '  function clearDashboard() {\n',
    '  function clearDashboard() {\n    for (const file of dashboard?.readers ?? []) file.abort();\n',
    'clear-dashboard-readers');
  html = insertUnique(html,
    '      ctx.readers.add(reader);\n      reader.addEventListener(\'loadend\', () => {\n        ctx.readers.delete(reader);',
    '      if (ctx.readers == null) ctx.readers = new Set();\n      ctx.readers.add(reader);\n      reader.addEventListener(\'loadend\', () => {\n        ctx.readers?.delete(reader);',
    'readfile-readers-init');
  html = insertUnique(html,
    '      catch (_) { ctx.readers.delete(reader); reject(\'INVALID_INPUT\'); }',
    '      catch (_) { ctx.readers?.delete(reader); reject(\'INVALID_INPUT\'); }',
    'readfile-readers-catch');
  html = insertUnique(html,
    '  function clearDashboard() {',
    '  function clearDashboard() {\n    for (const url of dashboard?.urls ?? []) URL.revokeObjectURL(url);\n    dashboard?.urls?.clear();',
    'clear-dashboard-urls');
  html = insertUnique(html,
    '      ctx.urls.add(objectUrl);',
    '      if (ctx.urls == null) ctx.urls = new Set();\n      ctx.urls.add(objectUrl);',
    'download-urls-init');
  html = insertUnique(html,
    '        setTimeout(() => { if (ctx.urls.delete(objectUrl)) URL.revokeObjectURL(objectUrl); }, 1000);',
    '        setTimeout(() => { if (ctx.urls?.delete(objectUrl)) URL.revokeObjectURL(objectUrl); }, 1000);',
    'download-urls-revoke');
  html = insertUnique(html,
    '      anchor.download = filename;',
    '      anchor.download = actualName;',
    'download-anchor-name');
  return insertUnique(html, '  function renderRegistry(ctx, host) {', `${planningHelpers}\n  function renderRegistry(ctx, host) {`, 'planning-helpers');
}

module.exports = { transformPlanningClient };
