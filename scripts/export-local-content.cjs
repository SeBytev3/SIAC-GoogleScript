'use strict';

const DRAFT_STATUS = 'BORRADOR — NO APROBADO';
const MISSING_CONTENT = '[Sin diligenciar]';
const MISSING_ROWS = '[Sin filas diligenciadas]';
const INCOMPLETE_TABLE = '[Tabla incompleta]';

function cleanText(value) {
  return String(value ?? '').replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
}

function escapeText(value) {
  return cleanText(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]);
}

function metadata(model) {
  return [
    ['Programa', model.program],
    ['Macroestructura', model.macrostructure],
    ['Versión documental', model.documentYear],
    ['Año del informe', model.reportYear],
    ['Periodo', model.period],
    ['Fuente', model.source],
    ...(model.notice ? [
      ['Edición', model.editionId],
      ['Estado de la edición', model.editionState],
      ['Pendientes', `${model.sections.filter(section => section.incomplete).length} sección(es) con contenido o tablas incompletos`],
    ] : []),
  ];
}

function headingLevel(depth) {
  return Number.isInteger(depth) ? Math.min(4, Math.max(1, depth + 1)) : 1;
}

function sectionDetails(section) {
  return [
    ['Responsable', section.responsible],
    ['Fecha límite', section.dueDate],
  ].filter(([, value]) => cleanText(value).trim());
}

function documentStatus(model) {
  if (!model.notice) return DRAFT_STATUS;
  if (model.status?.includes(model.notice)) return model.status;
  return [model.notice, model.editionState].filter(Boolean).join(' · ');
}

function annexLabel({ title, versionId }) {
  return `${title} (versión ${versionId})`;
}

function editionReferences(model) {
  const headings = new Map(model.sections.map(section => [section.id, section.heading]));
  const annexes = new Map((model.evidenceIndex ?? []).map(item => [
    `${item.evidenceId}:${item.versionId}`, item,
  ]));
  return {
    section: section => [
      ...(section.references ?? []).map(({ title, url }) => [title, model.notice ? '' : url]
        .filter(value => cleanText(value).trim()).join(' — ')).filter(Boolean),
      ...(section.evidenceReferences ?? []).map(({ evidenceId, versionId }) => annexes.get(`${evidenceId}:${versionId}`))
        .filter(Boolean).map(annexLabel),
    ],
    index: [...annexes.values()].map(item => {
      const links = item.sectionIds.map(id => headings.get(id) ?? id);
      return `${annexLabel(item)} — ${links.join(' · ') || 'Sin secciones vinculadas'}`;
    }),
  };
}

function editionTable(table, section, model) {
  if (!model.notice || !table.headers?.some(header => /^Columna \d+$/i.test(header))) return table;
  const context = [section.heading, table.title].filter(Boolean).join(' · ');
  return {
    ...table,
    headers: table.headers.map(header => /^Columna \d+$/i.test(header) ? `${header} — no identificada` : header),
    headingNotice: `Contexto de la tabla: ${context || 'no identificado'}. Limitación: las celdas combinadas de la fuente se presentan aplanadas; donde no hay cabecera individual verificable, se conserva la posición.`,
  };
}

function tableData({ headers = [], rows = [] }) {
  const columns = rows.reduce((width, row) => Math.max(width, row.length), headers.length);
  const fill = row => Array.from({ length: columns }, (_, index) => row[index] ?? '');
  return { columns, headers: headers.length ? fill(headers) : [], rows: rows.map(fill) };
}

module.exports = {
  DRAFT_STATUS, MISSING_CONTENT, MISSING_ROWS, INCOMPLETE_TABLE,
  cleanText, escapeText, metadata, headingLevel, sectionDetails, documentStatus, editionReferences, editionTable, tableData,
};
