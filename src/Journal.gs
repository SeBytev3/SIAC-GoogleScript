const SIAC_MAX_EVENTS_ = 2000;

function siacRequireEventCapacity_(events, capacity = SIAC_MAX_EVENTS_) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Capacidad de eventos inválida.');
  if (events.length >= capacity) {
    siacFail_('LIMIT_REACHED', 'El registro del piloto alcanzó su límite de eventos.');
  }
}

// A mutation and its audit metadata are always written as one versioned event.
function siacReplay_(events) {
  const state = { programs: new Map(), reports: new Map(), reportRequests: new Map(), eventIds: new Set() };
  for (const event of events) {
    if (!event || ![1, 2].includes(event.v) || typeof event.id !== 'string' || !event.id || state.eventIds.has(event.id) ||
        typeof event.at !== 'string' || !event.at || !event.actor ||
        !siacEmail_(event.actor.email) || !SIAC_ROLES_.includes(event.actor.role) || !siacObject_(event.data)) {
      throw new Error('Evento inválido.');
    }
    state.eventIds.add(event.id);
    try {
      if (event.v === 1) siacProjectEvent_(state, event);
      else siacProjectWorkflowEvent_(state, event);
    } catch (_) {
      throw new Error('Evento inválido en el registro.');
    }
  }
  return state;
}

function siacReportRequestKey_(email, requestId) {
  return `${email}:${requestId}`;
}

function siacIsProgramRecord_(program) {
  return siacObject_(program) && typeof program.id === 'string' && program.id.length > 0 &&
    typeof program.name === 'string' && program.name.trim().length > 0;
}

function siacProjectProgram_(state, program) {
  if (!siacIsProgramRecord_(program) || state.programs.has(program.id) ||
      [program.code, program.campus].some(value => value !== undefined && typeof value !== 'string')) {
    throw new Error('Registro de programa inválido.');
  }
  state.programs.set(program.id, program);
}

function siacIsDocumentSnapshot_(version, macrostructureId, title) {
  return siacObject_(version) && version.id === macrostructureId && version.title === title &&
    siacFourDigitYear_(version.year) && typeof version.source === 'string' &&
    typeof version.applicationStatus === 'string' && siacOwn_(version, 'validity') &&
    (version.normativeReference === undefined || typeof version.normativeReference === 'string');
}

function siacProjectEvent_(state, event) {
  const data = event.data;
  if (SIAC_COORDINATOR_ACTIONS_.includes(event.action)) siacRequireCoordinator_(event.actor);
  switch (event.action) {
    case 'createProgram':
      siacProjectProgram_(state, data);
      return;
    case 'syncPrograms':
      if (!Array.isArray(data.programs) || !data.programs.length) {
        throw new Error('Importación de programas inválida.');
      }
      for (const program of data.programs) siacProjectProgram_(state, program);
      return;
    case 'createReport': {
      const { report, macrostructureTitle, nodes, requestId } = data;
      if (!report || typeof report.id !== 'string' || state.reports.has(report.id) ||
          !state.programs.has(report.programId) || typeof macrostructureTitle !== 'string' ||
          ![report.macrostructureId, report.title, report.period].every(value => typeof value === 'string' && value) ||
          (report.reportYear !== undefined && !siacFourDigitYear_(report.reportYear)) ||
          (report.macrostructure !== undefined &&
            !siacIsDocumentSnapshot_(report.macrostructure, report.macrostructureId, macrostructureTitle))) {
        throw new Error('Registro de informe inválido.');
      }
      const sections = siacInstantiateSections_(nodes);
      const documentLayout = siacOwn_(data, 'documentLayout')
        ? siacReadDocumentLayout_(data.documentLayout, sections)
        : undefined;
      if (requestId !== undefined) {
        const key = siacReportRequestKey_(event.actor.email, requestId);
        if (typeof requestId !== 'string' || siacUuid_(requestId) !== requestId || state.reportRequests.has(key)) {
          throw new Error('Clave de alta inválida en el registro.');
        }
        state.reportRequests.set(key, report);
      }
      state.reports.set(report.id, { report, macrostructureTitle, sections, documentLayout, provenance: new Map() });
      return;
    }
    case 'assignSection':
    case 'saveMaterials':
    case 'saveContent': {
      const entry = state.reports.get(data.reportId);
      const section = entry && entry.sections.get(data.sectionId);
      if (entry?.workflow) throw new Error('Mutación legada sobre informe activado.');
      if (!section || !Number.isSafeInteger(data.revision) || data.revision !== section.revision + 1) {
        throw new Error('Revisión inválida en el registro.');
      }
      if (event.action === 'assignSection') {
        if (!siacEmail_(data.assignee) || siacEmail_(data.assignee) !== data.assignee ||
            siacDate_(data.dueDate) !== data.dueDate) {
          throw new Error('Asignación inválida en el registro.');
        }
        section.assignee = data.assignee;
        section.dueDate = data.dueDate;
      } else if (event.action === 'saveContent') {
        if (section.assignee !== event.actor.email) {
          throw new Error('Contenido inválido en el registro.');
        }
        const content = siacContent_(data.content);
        siacTrackContent_(entry, section, content, event.actor.email);
        section.content = content;
      } else {
        siacProjectMaterials_(entry, section, event);
      }
      section.revision = data.revision;
      return;
    }
    default:
      throw new Error('Operación desconocida en el registro.');
  }
}

function siacProjectMaterials_(entry, section, event) {
  const { data, actor } = event;
  if (section.assignee !== actor.email) throw new Error('Responsable inválido para los materiales.');
  const needsLayout = entry.documentLayout === undefined;
  if (siacOwn_(data, 'documentLayout') !== needsLayout) {
    throw new Error('Captura de estructura documental inesperada.');
  }
  const { documentLayout, ...payload } = data;
  const layout = needsLayout ? siacReadDocumentLayout_(documentLayout, entry.sections) : entry.documentLayout;
  const templates = layout[section.id]?.tables ?? [];
  try {
    siacValidateRequest_('saveMaterials', payload);
    const materials = siacMaterials_(payload.tables, payload.references, templates);
    siacTrackMaterials_(entry, section, materials, actor.email);
    Object.assign(section, materials);
  } catch (_) {
    throw new Error('Materiales inválidos en el registro.');
  }
  entry.documentLayout = layout;
}

function siacTrackContent_(entry, section, content, author) {
  const prior = entry.provenance.get(section.id) ?? {};
  if (content === section.content) return;
  // No attribution diff is available for prose. A nonempty edit may retain
  // contributions; only an explicit empty save starts a fresh attribution.
  const authors = content.trim() ? [...new Set([...(prior.content ?? []), author])] : [];
  entry.provenance.set(section.id, { ...prior, content: authors });
}

function siacTrackMaterials_(entry, section, materials, author) {
  const prior = entry.provenance.get(section.id) ?? {};
  const priorTables = new Map((section.tables ?? []).map(table => [table.templateId, table.rows]));
  const tables = new Map(materials.tables.map(({ templateId, rows }) => [
    templateId, siacTrackTableRows_(priorTables.get(templateId), prior.tables?.get(templateId), rows, author)
  ]));
  const unchangedReferences = siacRetainedIndexes_(section.references, materials.references);
  const references = unchangedReferences.map(index => index === undefined ? author : prior.references?.[index]);
  entry.provenance.set(section.id, { ...prior, tables, references });
}

function siacRetainedIndexes_(oldValues = [], values) {
  const available = new Map();
  oldValues.forEach((value, i) => {
    const key = JSON.stringify(value);
    if (!available.has(key)) available.set(key, []);
    available.get(key).push(i);
  });
  for (const indexes of available.values()) indexes.reverse();
  return values.map(value => available.get(JSON.stringify(value))?.pop());
}

function siacTrackTableRows_(oldRows = [], oldAuthors = [], rows, author) {
  // Match exact moved rows first. For changed rows, an unmatched position or
  // retained cell in the same column can carry old contributions.
  const exact = siacRetainedIndexes_(oldRows, rows);
  const matched = new Set(exact);
  const available = new Map();
  oldRows.forEach((row, i) => {
    if (matched.has(i)) return;
    row.forEach((value, col) => {
      if (!value.trim()) return;
      const key = `${col}:${value}`;
      if (!available.has(key)) available.set(key, []);
      available.get(key).push(i);
    });
  });
  return rows.map((row, i) => {
    if (exact[i] !== undefined) return oldAuthors[exact[i]];
    const candidates = new Set();
    if (i < oldRows.length && !matched.has(i)) candidates.add(i);
    row.forEach((value, col) => {
      for (const index of available.get(`${col}:${value}`) ?? []) candidates.add(index);
    });
    return row.map((value, col) => {
      if (!value.trim()) return [];
      const authors = new Set();
      let unchanged = false;
      for (const index of candidates) {
        for (const previous of oldAuthors[index][col]) authors.add(previous);
        if (oldRows[index][col] === value) unchanged = true;
      }
      if (!unchanged || !authors.size) authors.add(author);
      return [...authors];
    });
  });
}

function siacNodeFields_(node) {
  return { id: node.id, parentId: node.parentId, title: node.title, kind: node.kind };
}

function siacInstantiateSections_(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) throw new Error('Plantilla sin secciones.');
  const sections = new Map();
  for (const node of nodes) {
    if (!node || ![node.id, node.title, node.kind].every(value => typeof value === 'string' && value) ||
        (node.parentId !== null && typeof node.parentId !== 'string') || sections.has(node.id) ||
        (node.guidance !== undefined && typeof node.guidance !== 'string')) {
      throw new Error('Nodo inválido.');
    }
    sections.set(node.id, {
      ...siacNodeFields_(node),
      ...(node.guidance === undefined ? {} : { guidance: node.guidance }),
      assignee: null, dueDate: null, content: '', revision: 0
    });
  }
  siacSectionDepths_(sections);
  return sections;
}

function siacSectionDepths_(sections) {
  return siacResolveSectionTree_(sections, (_, parentDepth) => parentDepth === undefined ? 0 : parentDepth + 1);
}

function siacResolveSectionTree_(sections, resolveNode) {
  const resolved = new Map();
  for (const section of sections.values()) {
    if (resolved.has(section.id)) continue;
    const branch = new Set();
    let id = section.id;
    while (id !== null && !resolved.has(id)) {
      if (branch.has(id) || !sections.has(id)) throw new Error('Jerarquía inválida.');
      branch.add(id);
      id = sections.get(id).parentId;
    }
    for (const branchId of [...branch].reverse()) {
      const node = sections.get(branchId);
      resolved.set(branchId, resolveNode(node, resolved.get(node.parentId)));
    }
  }
  return resolved;
}
