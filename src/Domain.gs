const SIAC_HISTORICAL_TEMPLATES_ = new Set(['situacional-2025', 'condiciones-2025', 'alta-2025']);

function siacDispatch_(action, payload, context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    return siacRun_(action, payload, context, actor);
  });
}

function siacRun_(action, payload, context, actor) {
  siacValidateRequest_(action, payload);
  if (SIAC_COORDINATOR_ACTIONS_.includes(action)) {
    siacRequireCoordinator_(actor);
  }
  const readDocumentLayouts = () => context.documentLayouts ?? {};
  return context.transaction((events, append) => {
    const state = siacReplay_(events);
    const appendEvent = event => {
      siacRequireEventCapacity_(events, context.eventCapacity);
      append(event);
    };
    const write = data => appendEvent({ v: 1, id: context.id(), at: context.now(), actor, action, data });
    if (typeof siacRouteWorkflow_ === 'function') {
      const result = siacRouteWorkflow_(state, action, payload, actor, context, readDocumentLayouts, appendEvent);
      if (result !== undefined) return result;
    }
    switch (action) {
      case 'list': return siacList_(state, actor, context);
      case 'syncPrograms': return siacSyncPrograms_(state, context.programSeed, write);
      case 'createProgram': return siacCreateProgram_(state, payload, context, write);
      case 'createReport': return siacCreateReport_(state, payload, context, actor, readDocumentLayouts, write);
      case 'getReport': return siacGetReport_(state, payload, actor, readDocumentLayouts);
      case 'assignSection': return siacAssignSection_(state, payload, context, write);
      case 'saveContent': return siacSaveContent_(state, payload, actor, write);
      case 'saveMaterials': return siacSaveMaterials_(state, payload, actor, readDocumentLayouts, write);
      case 'draft': return siacDraft_(state, payload);
      case 'documentModel': return siacDocumentModel_(state, payload, readDocumentLayouts);
    }
  });
}

function siacDocumentVersion_(template) {
  const { id, title, year, source, applicationStatus, validity, normativeReference } = template;
  return {
    id, title, year, source,
    ...(applicationStatus === undefined ? {} : { applicationStatus }),
    ...(validity === undefined ? {} : { validity }),
    ...(normativeReference === undefined ? {} : { normativeReference })
  };
}

function siacList_(state, actor, context) {
  const coordinator = actor.role === 'coordinator';
  const reports = [...state.reports.values()]
    .filter(entry => coordinator || entry.workflow?.reviewerEmail === actor.email ||
      siacAssignedSections_(entry, actor.email).length)
    .map(entry => entry.report);
  const programIds = new Set(reports.map(report => report.programId));
  return {
    actor,
    reports,
    programs: [...state.programs.values()].filter(program => coordinator || programIds.has(program.id)),
    macrostructures: context.catalog.map(template => ({
      ...siacDocumentVersion_(template), sectionCount: template.nodes.length
    })),
    assignees: coordinator ? Object.keys(context.actors).sort() : []
  };
}

function siacSyncPrograms_(state, seed, write) {
  if (!Array.isArray(seed)) throw new Error('Semilla de programas inválida.');
  const keysById = new Map([...state.programs.values()].map(program => [program.id, siacProgramNameKey_(program.name)]));
  const names = new Set(keysById.values());
  const programs = [];
  for (const item of seed) {
    if (!siacIsProgramRecord_(item)) throw new Error('Semilla de programas inválida.');
    const { id, name } = item;
    const key = siacProgramNameKey_(name);
    if (!key) throw new Error('Nombre inválido en la semilla de programas.');
    if (keysById.has(id) && keysById.get(id) !== key) {
      siacFail_('CONFLICT', 'Un identificador de la lista ya pertenece a otro programa.');
    }
    keysById.set(id, key);
    if (names.has(key)) continue;
    names.add(key);
    programs.push({ id, name });
  }
  if (programs.length) write({ programs });
  return { added: programs.length, existing: seed.length - programs.length };
}

function siacCreateProgram_(state, payload, context, write) {
  const name = siacLabel_(payload.name, 'el nombre', 180);
  const nameKey = siacProgramNameKey_(name);
  if (!nameKey) siacInput_('el nombre');
  const programs = [...state.programs.values()];
  if (programs.some(program => siacProgramNameKey_(program.name) === nameKey)) {
    siacFail_('CONFLICT', 'Ya existe un programa con ese nombre.');
  }
  const code = siacLabel_(payload.code, 'el código', 64, true);
  const campus = siacLabel_(payload.campus, 'el campus', 120, true);
  if (code && campus && programs.some(program =>
    program.code?.toLowerCase() === code.toLowerCase() && program.campus?.toLowerCase() === campus.toLowerCase()
  )) {
    siacFail_('CONFLICT', 'Ya existe un programa con ese código y campus.');
  }
  const id = context.id();
  if (state.programs.has(id)) siacFail_('CONFLICT', 'El identificador ya corresponde a otro programa.');
  const program = {
    id, name,
    ...(code === undefined ? {} : { code }),
    ...(campus === undefined ? {} : { campus })
  };
  write(program);
  return program;
}

function siacCreateReport_(state, payload, context, actor, readDocumentLayouts, write) {
  const programId = siacLabel_(payload.programId, 'el identificador del programa');
  const macrostructureId = siacLabel_(payload.macrostructureId, 'la macroestructura');
  const title = siacLabel_(payload.title, 'el título', 200);
  const period = siacLabel_(payload.period, 'el periodo', 64);
  const { reportYear } = payload;
  if (reportYear !== undefined && !siacFourDigitYear_(reportYear)) siacInput_('el año del informe');
  const normalized = { programId, macrostructureId, title, period };
  const requestId = siacUuid_(payload.requestId);
  if (payload.requestId !== undefined && !requestId) siacInput_('el identificador de la solicitud');
  if (requestId) {
    const previous = state.reportRequests.get(siacReportRequestKey_(actor.email, requestId));
    if (previous) {
      if (reportYear !== previous.reportYear || Object.keys(normalized).some(key => normalized[key] !== previous[key])) {
        siacFail_('CONFLICT', 'Esta clave de solicitud ya se usó para crear otro informe.');
      }
      return previous;
    }
  }
  if (reportYear === undefined) siacInput_('el año del informe');
  if (!state.programs.has(programId)) siacNotFound_();
  const template = context.catalog.find(entry => entry.id === macrostructureId);
  if (!template) siacNotFound_();
  const sections = siacInstantiateSections_(template.nodes);
  const nodes = [...sections.values()].map(section => ({
    ...siacNodeFields_(section),
    ...(section.guidance === undefined ? {} : { guidance: section.guidance })
  }));
  const report = { id: context.id(), ...normalized, reportYear };
  if (template.applicationStatus !== undefined) {
    const version = siacDocumentVersion_(template);
    if (!siacIsDocumentSnapshot_(version, macrostructureId, template.title)) {
      throw new Error('Metadatos de versión documental inválidos.');
    }
    report.macrostructure = version;
  }
  const layout = siacVersionLayout_(readDocumentLayouts(), macrostructureId);
  const documentLayout = layout === undefined ? undefined : siacReadDocumentLayout_(layout, sections);
  write({
    report, macrostructureTitle: template.title, nodes,
    ...(requestId ? { requestId } : {}),
    ...(documentLayout === undefined ? {} : { documentLayout })
  });
  return report;
}

function siacReport_(state, payload) {
  const id = siacLabel_(payload.reportId, 'el identificador del informe');
  const entry = state.reports.get(id);
  if (!entry) siacNotFound_();
  return entry;
}

function siacAssignedSections_(entry, email) {
  return [...entry.sections.values()].filter(section => section.assignees
    ? section.assignees.includes(email) : section.assignee === email);
}

function siacGetReport_(state, payload, actor, readDocumentLayouts) {
  const entry = siacReport_(state, payload);
  const sections = actor.role === 'coordinator' || entry.workflow?.reviewerEmail === actor.email
    ? [...entry.sections.values()]
    : siacAssignedSections_(entry, actor.email);
  if (!sections.length) siacNotFound_();
  const display = siacSectionDisplay_(entry.sections);
  const layout = siacReportLayout_(entry, readDocumentLayouts);
  return {
    report: siacReportDetails_(entry),
    sections: sections.map(section => {
      const { number: documentNumber, tables: tableTemplates } = layout[section.id] ?? {};
      return {
        ...section, ...display.get(section.id),
        ...(documentNumber === undefined ? {} : { documentNumber }),
        ...(tableTemplates?.length ? { tableTemplates } : {})
      };
    })
  };
}

function siacReportDetails_({ report, macrostructureTitle }) {
  if (report.macrostructure || report.reportYear !== undefined ||
      !SIAC_HISTORICAL_TEMPLATES_.has(report.macrostructureId)) return report;
  // Expose only what the legacy event recorded; the live catalog is not historical evidence.
  return { ...report, macrostructure: { id: report.macrostructureId, title: macrostructureTitle } };
}

function siacSectionDisplay_(sections) {
  const siblingCounts = new Map();
  const positions = new Map();
  for (const section of sections.values()) {
    const position = (siblingCounts.get(section.parentId) ?? 0) + 1;
    siblingCounts.set(section.parentId, position);
    positions.set(section.id, String(position));
  }
  return siacResolveSectionTree_(sections, (section, parent) => {
    const position = positions.get(section.id);
    if (!parent) return { number: position, path: '' };
    const parentTitle = sections.get(section.parentId).title;
    return {
      number: `${parent.number}.${position}`,
      path: parent.path ? `${parent.path} › ${parentTitle}` : parentTitle
    };
  });
}

function siacSection_(entry, payload) {
  return entry.sections.get(siacLabel_(payload.sectionId, 'el identificador de la sección'));
}

function siacAssignSection_(state, payload, context, write) {
  const entry = siacReport_(state, payload);
  const section = siacSection_(entry, payload);
  if (!section) siacNotFound_();
  const assignee = siacEmail_(payload.assignee);
  if (!assignee || !siacOwn_(context.actors, assignee)) siacInput_('el responsable');
  const dueDate = siacDate_(payload.dueDate);
  siacCheckRevision_(payload.revision, section.revision);
  const update = { assignee, dueDate, revision: section.revision + 1 };
  write({ reportId: entry.report.id, sectionId: section.id, ...update });
  return { ...section, ...update };
}

function siacEditableSection_(state, payload, actor) {
  const entry = siacReport_(state, payload);
  const section = siacSection_(entry, payload);
  if (!section || (actor.role !== 'coordinator' && section.assignee !== actor.email)) siacNotFound_();
  if (section.assignee !== actor.email) {
    siacFail_('FORBIDDEN', 'Solo el responsable asignado puede guardar el contenido.');
  }
  return { entry, section };
}

function siacSaveContent_(state, payload, actor, write) {
  const { entry, section } = siacEditableSection_(state, payload, actor);
  const content = siacContent_(payload.content);
  siacCheckRevision_(payload.revision, section.revision);
  const update = { content, revision: section.revision + 1 };
  write({ reportId: entry.report.id, sectionId: section.id, ...update });
  return { ...section, ...update };
}

function siacSaveMaterials_(state, payload, actor, readDocumentLayouts, write) {
  const { entry, section } = siacEditableSection_(state, payload, actor);
  const layout = siacReportLayout_(entry, readDocumentLayouts);
  const templates = layout[section.id]?.tables ?? [];
  const materials = siacMaterials_(payload.tables, payload.references, templates);
  siacCheckRevision_(payload.revision, section.revision);
  const update = { ...materials, revision: section.revision + 1 };
  write({
    reportId: entry.report.id, sectionId: section.id, ...update,
    ...(entry.documentLayout === undefined ? { documentLayout: layout } : {})
  });
  return { ...section, ...update };
}

function siacDraft_(state, payload) {
  const entry = siacReport_(state, payload);
  const { title, period, programId, reportYear, macrostructure: version } = entry.report;
  const program = state.programs.get(programId).name;
  const macrostructure = entry.macrostructureTitle;
  const sections = [...entry.sections.values()].map(section => ({
    ...siacNodeFields_(section), content: section.content
  }));
  const depths = siacSectionDepths_(entry.sections);
  const body = sections.map(section =>
    `${'  '.repeat(depths.get(section.id))}${section.title}\n${section.content.trim() ? section.content : '[Sin diligenciar]'}`
  );
  const applicationStatus = version?.applicationStatus;
  const application = applicationStatus === 'unconfirmed' ? 'sin confirmar' : (applicationStatus ?? 'no registrado');
  const header = [
    title,
    `Programa: ${program}`,
    `Macroestructura: ${macrostructure}`,
    `Versión documental: ${version?.year ?? 'no registrada'}`,
    `Fuente: ${version?.source ?? 'no registrada'}`,
    `Vigencia: ${version ? (version.validity ?? 'sin confirmar') : 'no registrada'}`,
    `Estado de aplicación: ${application}`,
    `Año del informe: ${reportYear ?? 'no registrado'}`,
    `Periodo: ${period}`
  ].join('\n');
  const text = [
    'BORRADOR — NO APROBADO',
    header,
    ...body
  ].join('\n\n');
  return {
    title, program, macrostructure, period, sections, text,
    ...(reportYear === undefined ? {} : { reportYear })
  };
}
