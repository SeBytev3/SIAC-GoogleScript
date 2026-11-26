'use strict';

// Build-time injection into GmailClient's existing private UI closure.
const client = String.raw`
  function siac42DeadlinePanel(ctx, host, key, mode, refreshSection = false) {
    return perform(ctx, async () => {
      const result = await rpc(ctx, 'siac42DeadlineGet', key);
      ensure(ctx);
      if (!result || !['programId', 'reportId', 'editionId', 'sectionId'].every(k => result[k] === key[k]) ||
          !Number.isSafeInteger(result.revision) || !Array.isArray(result.requests)) throw 'INTERNAL';
      host.replaceChildren();
      para(host, result.dueDate ? 'Vencimiento vigente: ' + result.dueDate :
        result.assignmentId ? 'Asignación sin fecha: requiere regularización.' : 'Sin responsable asignado directamente.');
      // Keep exact operation IDs across ambiguous retries within this form.
      const pending = new Map();
      const commit = async (action, fields) => {
        const payload = { ...key, expectedRevision: result.revision, expectedAssignmentId: result.assignmentId,
          expectedDueDate: result.dueDate, ...fields };
        const signature = JSON.stringify([action, payload]);
        if (!pending.has(signature)) pending.set(signature, uuid());
        await rpc(ctx, action, { ...payload, operationId: pending.get(signature) });
        pending.delete(signature);
        if (refreshSection) await loadReport(ctx.reportId, ctx.chosen, 'Plazo actualizado.', true);
        else {
          host.replaceChildren();
          para(host, 'Operación confirmada. Consulte nuevamente el historial.');
        }
      };
      if (mode === 'author' && result.assignmentId && result.dueDate &&
          !result.requests.some(item => item.status === 'pending' && item.actionable)) {
        const request = form(host, 'Solicitar ampliación');
        const date = field(request.fields, 'Nueva fecha', 'newDueDate', { type: 'date', required: true, min: result.dueDate });
        const why = field(request.fields, 'Justificación', 'justification', { tag: 'textarea', rows: 3, required: true, maxLength: 2000 });
        submit(request, 'Enviar solicitud', () => commit('siac42DeadlineRequest',
          { newDueDate: date.value, justification: why.value }), ctx);
      }
      if ((mode === 'planning' || mode === 'coordinator') && result.needsRegularization) {
        const f = form(host, 'Regularizar vencimiento');
        const date = field(f.fields, 'Fecha límite', 'dueDate', { type: 'date', required: true });
        submit(f, 'Guardar fecha faltante', () => commit('siac42DeadlineRegularize', { dueDate: date.value }), ctx);
      }
      const label = { pending: 'Pendiente', approved: 'Aprobada', rejected: 'Rechazada' };
      for (const request of result.requests) {
        const item = add(host, 'article');
        para(item, (label[request.status] || 'Estado registrado') + ': ' + (request.originalDueDate || 'sin fecha') +
          ' → ' + request.newDueDate);
        para(item, request.justification || '');
        if (mode === 'planning' && request.status === 'pending' && request.actionable) {
          const f = form(item, 'Decisión de Planeación');
          const decision = field(f.fields, 'Decisión', 'decision', { tag: 'select', options: [
            ['approve', 'Aprobar'], ['reject', 'Rechazar'],
          ] });
          submit(f, 'Registrar decisión', () => commit('siac42DeadlineDecide',
            { requestId: request.requestId, decision: decision.value }), ctx);
        }
      }
    }, true);
  }
  function siac42RenderSectionDeadlines(ctx, area, flow, section) {
    if (!flow.active || !liveView(flow) || !flow.editionId || !ctx.s || !dashboard) return;
    const entry = dashboard.catalog.reports.find(item => item.id === ctx.reportId);
    const directAuthor = Boolean(section.canDirectEdit ?? section.canEdit);
    if (!entry || (!directAuthor && !flow.canAssign)) return;
    const host = add(area, 'div');
    button(area, 'Consultar plazos de la sección', () => siac42DeadlinePanel(ctx, host, {
      programId: entry.programId, reportId: ctx.reportId, editionId: flow.editionId, sectionId: section.id,
    }, directAuthor ? 'author' : 'coordinator', true));
  }
  function siac42RenderPlanningDeadlines(ctx, host) {
    const f = form(host, 'Planeación: ampliaciones de plazo');
    const ids = [['programId', 'ID de programa'], ['reportId', 'ID de informe'], ['editionId', 'ID de edición viva'],
      ['sectionId', 'ID de sección']].map(([key, label]) => [key, field(f.fields, label, key, { required: true, maxLength: 160 })]);
    const inbox = add(host, 'div'), results = add(host, 'div');
    const keys = ids.map(([key]) => key);
    button(f.fields, 'Ver avisos pendientes', () => perform(ctx, async () => {
      const dto = await rpc(ctx, 'siac42DeadlineInbox', {});
      ensure(ctx);
      if (!Array.isArray(dto?.items)) throw 'INTERNAL';
      inbox.replaceChildren();
      if (!dto.items.length) { para(inbox, 'Sin avisos pendientes.'); return; }
      for (const item of dto.items) {
        if (!item || !keys.every(key => typeof item[key] === 'string' && item[key])) throw 'INTERNAL';
        const row = add(inbox, 'article');
        para(row, [item.programLabel, item.reportLabel, item.sectionLabel, item.newDueDate].filter(Boolean).join(' · '));
        button(row, 'Abrir solicitud', () => {
          ensure(ctx);
          results.replaceChildren();
          siac42DeadlinePanel(ctx, results, Object.fromEntries(keys.map(key => [key, item[key]])), 'planning');
        });
      }
    }, true));
    button(f.fields, 'Consultar solicitudes', () => {
      if (!f.f.reportValidity()) return;
      results.replaceChildren();
      siac42DeadlinePanel(ctx, results, Object.fromEntries(ids.map(([key, node]) => [key, node.value.trim()])), 'planning');
    });
    f.f.addEventListener('submit', event => event.preventDefault());
  }
`;

function insertAt(source, needle, replacement) {
  const i = source.indexOf(needle);
  if (i < 0 || source.indexOf(needle, i + 1) !== -1) throw new Error(`Ancla UI de plazos inválida: ${needle.trim()}.`);
  return source.slice(0, i) + replacement + source.slice(i + needle.length);
}

function transformDeadlineClient(html) {
  if (html.includes('function siac42DeadlinePanel(')) throw new Error('La UI ya contiene el módulo de plazos.');
  html = insertAt(html, '    const host = $(\'setup\'), { capabilities, programs, macrostructures } = ctx.catalog;',
    '    const host = $(\'setup\'), { capabilities, programs, macrostructures } = ctx.catalog;\n' +
      '    if (capabilities.registry) siac42RenderPlanningDeadlines(ctx, host);');
  html = insertAt(html, '    if (section.guidance) para(area, section.guidance);',
    '    if (section.guidance) para(area, section.guidance);\n    siac42RenderSectionDeadlines(ctx, area, flow, section);');
  return insertAt(html, '  function renderSection(ctx, host, flow, section, caps) {',
    `${client}\n  function renderSection(ctx, host, flow, section, caps) {`);
}

module.exports = { transformDeadlineClient };
