function siacVersionLayout_(documentLayouts, macrostructureId) {
  if (!siacObject_(documentLayouts)) throw new Error('Catálogo de estructuras documentales inválido.');
  return siacOwn_(documentLayouts, macrostructureId) ? documentLayouts[macrostructureId] : undefined;
}

function siacReadDocumentLayout_(layout, sections, legacy = false) {
  if (!siacObject_(layout)) throw new Error('Estructura documental inválida.');
  const snapshot = Object.create(null);
  for (const [id, descriptor] of Object.entries(layout)) {
    if (!sections.has(id)) {
      if (legacy) continue;
      throw new Error('Sección desconocida en la estructura documental.');
    }
    snapshot[id] = siacReadSectionDescriptor_(descriptor, sections);
  }
  return snapshot;
}

function siacReadSectionDescriptor_(descriptor, sections) {
  if (!siacHasOnlyFields_(descriptor, ['number', 'tables'])) throw new Error('Descriptor de sección inválido.');
  const snapshot = {};
  if (siacOwn_(descriptor, 'number')) {
    const { number } = descriptor;
    if (typeof number !== 'string' || number.length > 64 || /[\x00-\x1f\x7f\u2028\u2029]/.test(number)) {
      throw new Error('Número de sección inválido.');
    }
    snapshot.number = number.trim();
  }
  if (siacOwn_(descriptor, 'tables')) {
    if (!Array.isArray(descriptor.tables) || descriptor.tables.length > SIAC_MAX_SECTION_TABLES_) {
      throw new Error('Tablas documentales inválidas.');
    }
    const ids = new Set();
    snapshot.tables = Array.from(descriptor.tables, table => siacReadTableDescriptor_(table, ids, sections));
  }
  return snapshot;
}

function siacReadTableDescriptor_(table, ids, sections) {
  if (!siacHasOnlyFields_(table, ['id', 'title', 'headers', 'anchorId']) ||
      !siacPlainText_(table.id, 160) || !table.id.trim() || table.id !== table.id.trim() || ids.has(table.id) ||
      !siacPlainText_(table.title, 1000) || !Array.isArray(table.headers) ||
      !table.headers.length || table.headers.length > SIAC_MAX_TABLE_COLUMNS_) {
    throw new Error('Descriptor de tabla inválido.');
  }
  const headers = Array.from(table.headers);
  if (!headers.every(header => siacPlainText_(header, 1000))) throw new Error('Encabezado de tabla inválido.');
  const hasAnchor = siacOwn_(table, 'anchorId');
  if (hasAnchor && !sections.has(table.anchorId)) throw new Error('Ancla de tabla fuera del informe.');
  ids.add(table.id);
  return { id: table.id, title: table.title, headers, ...(hasAnchor ? { anchorId: table.anchorId } : {}) };
}

function siacReportLayout_(entry, readDocumentLayouts) {
  if (entry.documentLayout !== undefined) return entry.documentLayout;
  // Before the first materials save, read only structure for the recorded version and section IDs.
  const version = siacVersionLayout_(readDocumentLayouts(), entry.report.macrostructureId);
  return version === undefined ? Object.create(null) : siacReadDocumentLayout_(version, entry.sections, true);
}

function siacDocumentModel_(state, payload, readDocumentLayouts) {
  const entry = siacReport_(state, payload);
  const { title, period, programId, reportYear, macrostructure: version } = entry.report;
  const layout = siacReportLayout_(entry, readDocumentLayouts);
  const positions = siacSectionDisplay_(entry.sections);
  const depths = siacSectionDepths_(entry.sections);
  const placements = siacDocumentTablePlacements_(entry.sections, layout);
  return {
    title, program: state.programs.get(programId).name, macrostructure: entry.macrostructureTitle,
    documentYear: version?.year ?? null, source: version?.source || null, reportYear: reportYear ?? null, period,
    status: 'BORRADOR — NO APROBADO',
    sections: [...entry.sections.values()].map(section => {
      const number = layout[section.id]?.number ?? positions.get(section.id).number;
      const { tables = [], anchored } = placements.get(section.id) ?? {};
      return siacDocumentSection_(section, number, depths.get(section.id),
        anchored ? siacOrderAnchoredTables_(tables) : tables);
    })
  };
}

function siacDocumentTablePlacements_(sections, layout) {
  const placements = new Map();
  for (const owner of sections.values()) {
    const templates = layout[owner.id]?.tables;
    if (!templates?.length) continue;
    const savedRows = new Map((owner.tables ?? []).map(table => [table.templateId, table.rows]));
    for (const { id, title, headers, anchorId } of templates) {
      const destination = anchorId ?? owner.id;
      if (!placements.has(destination)) placements.set(destination, { anchored: false, tables: [] });
      const placement = placements.get(destination);
      if (anchorId !== undefined) placement.anchored = true;
      const rows = savedRows.get(id) ?? [];
      const incomplete = !rows.length || rows.some(row => row.some(cell => !cell.trim()));
      placement.tables.push({ id, title, headers, rows, incomplete });
    }
  }
  return placements;
}

function siacOrderAnchoredTables_(tables) {
  const isOrdinal = table => /^t\d{3}$/.test(table.id);
  const ordinals = tables.filter(isOrdinal).sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
  let next = 0;
  return tables.map(table => isOrdinal(table) ? ordinals[next++] : table);
}

function siacDocumentSection_(section, number, depth, tables) {
  return {
    id: section.id, parentId: section.parentId, number, depth, title: section.title,
    heading: siacDocumentHeading_(section.title, number), kind: section.kind,
    responsible: section.assignee, dueDate: section.dueDate, content: section.content,
    incomplete: !section.content.trim() || tables.some(table => table.incomplete),
    tables, references: section.references ?? []
  };
}

function siacDocumentHeading_(title, number) {
  if (!number) return title;
  const token = number.replace(/[.)]+$/, '');
  const text = title.trimStart();
  if (token && text.startsWith(token) && /^(?:$|\s|[.):–—-](?!\d))/.test(text.slice(token.length))) return title;
  return `${number} ${title}`;
}
