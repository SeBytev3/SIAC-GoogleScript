const SIAC_WORKFLOW_EDITS_ = ['assignSection', 'saveContent', 'saveMaterials'];
const SIAC_EVIDENCE_ACTIONS_ = ['evidenceLink', 'evidenceBlob'];
const SIAC_WORKFLOW_NOTICE_ = 'SOLO PILOTO — NO INSTITUCIONAL';
const SIAC_WORKFLOW_STATES_ = {
  submit: [['Borrador', 'Devuelto'], 'Enviado'],
  return: [['Enviado'], 'Devuelto'],
  validate: [['Enviado'], 'Validado'],
  approve: [['Validado'], 'Aprobado'],
  consolidate: [['Aprobado'], 'Consolidado'],
  correct: [['Aprobado', 'Consolidado'], 'Borrador']
};

function siacRouteWorkflow_(state, action, payload, actor, context, layouts, append) {
  const legacyEdit = SIAC_WORKFLOW_EDITS_.includes(action);
  if (!legacyEdit && !['workflowGet', 'workflowActivate', 'workflowAssign', 'workflowTransition',
    'draft', 'documentModel', 'workflowDocumentModel', 'workflowReadEdition',
    'evidenceList', 'evidenceLink', 'evidenceAttach'].includes(action)) return undefined;
  const entry = siacReport_(state, payload);
  if (action === 'workflowGet') return siacWorkflowView_(entry, actor, context);
  if (action === 'workflowActivate') siacRequireCoordinator_(actor);
  else if (!entry.workflow) {
    if (legacyEdit && ['operationId', 'editionId', 'expectedRevision'].some(key => siacOwn_(payload, key))) {
      siacInput_('la solicitud');
    }
    if (legacyEdit || action === 'draft' || action === 'documentModel') return undefined;
    siacWorkflowScope_(entry, actor);
    siacNotFound_();
  }
  if (action === 'draft' || action === 'documentModel') {
    siacFail_('FORBIDDEN', 'Use la exportación por edición para un informe activado.');
  }
  if (action === 'workflowDocumentModel') {
    siacWorkflowScope_(entry, actor);
    siacRequireCoordinator_(actor);
    return siacWorkflowDocumentModel_(state, entry, siacWorkflowEdition_(entry.workflow, payload.editionId), layouts);
  }
  if (action === 'workflowReadEdition') {
    if (!siacWorkflowScope_(entry, actor).full) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!edition.snapshot) siacFail_('INVALID_STATE', 'La edición aún no tiene un envío fijo.');
    const model = siacWorkflowDocumentModel_(state, entry, edition, layouts);
    return { ...model, documentLayout: edition.snapshot.documentLayout,
      sections: model.sections.map(section => {
        const saved = edition.snapshot.sections.get(section.id);
        return { ...section, savedTables: saved.tables ?? [], assignees: siacWorkflowAssignees_(saved),
          ...(saved.guidance === undefined ? {} : { guidance: saved.guidance }) };
      }) };
  }
  if (action === 'evidenceList') return siacEvidenceList_(entry, payload, actor);
  if (['workflowAssign', 'assignSection'].includes(action)) siacRequireCoordinator_(actor);
  else if (action !== 'workflowActivate') {
    const scope = siacWorkflowScope_(entry, actor);
    if (legacyEdit && !scope.sectionIds.has(siacLabel_(payload.sectionId, 'la sección'))) siacNotFound_();
  }
  const command = siacWorkflowCommand_(entry, action, payload, context, actor);
  return siacWorkflowWrite_(state, entry, action, command, actor, context, layouts, append);
}

function siacWorkflowScope_(entry, actor) {
  const full = actor.role === 'coordinator' || entry.workflow?.reviewerEmail === actor.email;
  const sectionIds = new Set((full ? [...entry.sections.values()] :
    siacAssignedSections_(entry, actor.email)).map(section => section.id));
  if (!full && !sectionIds.size) siacNotFound_();
  return { full, sectionIds };
}

function siacWorkflowPolicy_(value, entry) {
  const optional = ['requiredTableSectionIds', 'requiredEvidenceSectionIds'];
  if (!siacHasOnlyFields_(value, ['separateDuties', 'allowCoassignment', 'requiredSectionIds', ...optional]) ||
      typeof value.separateDuties !== 'boolean' || typeof value.allowCoassignment !== 'boolean' ||
      !Array.isArray(value.requiredSectionIds)) siacInput_('la política de flujo');
  const policy = {
    separateDuties: value.separateDuties,
    allowCoassignment: value.allowCoassignment,
    requiredSectionIds: siacWorkflowSectionIds_(entry, value.requiredSectionIds, true)
  };
  for (const key of optional) {
    if (value[key] !== undefined) policy[key] = siacWorkflowSectionIds_(entry, value[key], true);
  }
  return policy;
}

function siacWorkflowSectionIds_(entry, raw, allowEmpty = false) {
  if (!Array.isArray(raw) || (!allowEmpty && !raw.length) || raw.length > entry.sections.size ||
      [...raw].some(id => typeof id !== 'string' || !entry.sections.has(id)) || new Set(raw).size !== raw.length) {
    siacInput_('las secciones');
  }
  return [...raw].sort();
}

function siacWorkflowUuid_(raw, field) {
  const id = siacUuid_(raw);
  if (!id) siacInput_(field);
  return id;
}

function siacWorkflowRevision_(revision) {
  if (!Number.isSafeInteger(revision) || revision < 0) siacInput_('la revisión esperada');
  return revision;
}

function siacWorkflowCommand_(entry, action, payload, context, actor) {
  const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
  if (action === 'workflowActivate') {
    const prior = entry.workflow?.operations.get(siacWorkflowOperationKey_(actor, { operationId }));
    if (prior && prior.action !== action) siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
    if (!prior && !context.workflowPolicy) siacFail_('FORBIDDEN', 'El flujo de prueba no está habilitado.');
    const policy = prior ? prior.command.input.policy : siacWorkflowPolicy_(context.workflowPolicy, entry);
    const reviewerEmail = siacEmail_(payload.reviewerEmail);
    if (!reviewerEmail) siacInput_('el revisor');
    return { reportId: entry.report.id, operationId, input: { reviewerEmail, policy } };
  }
  return { ...siacWorkflowCommandKeys_(entry, payload, operationId), input: siacWorkflowInput_(entry, action, payload) };
}

function siacWorkflowCommandKeys_(entry, payload, operationId = siacWorkflowUuid_(payload.operationId, 'la operación')) {
  return { reportId: entry.report.id, operationId,
    editionId: siacWorkflowUuid_(payload.editionId, 'la edición'),
    expectedRevision: siacWorkflowRevision_(payload.expectedRevision) };
}

function siacWorkflowInput_(entry, action, raw) {
  if (SIAC_EVIDENCE_ACTIONS_.includes(action)) return siacEvidenceInput_(entry, action, raw);
  if (action === 'evidenceAttach') {
    if (Array.isArray(raw.sectionIds) && raw.sectionIds.some(id => typeof id === 'string' && !entry.sections.has(id))) {
      siacNotFound_();
    }
    return {
      evidenceId: siacWorkflowUuid_(raw.evidenceId, 'la evidencia'),
      versionId: siacWorkflowUuid_(raw.versionId, 'la versión'),
      sectionIds: siacWorkflowSectionIds_(entry, raw.sectionIds)
    };
  }
  if (action === 'workflowTransition') {
    if (typeof raw.transition !== 'string' || !siacOwn_(SIAC_WORKFLOW_STATES_, raw.transition)) {
      siacInput_('la transición');
    }
    let observation;
    if (raw.observation !== undefined || raw.transition === 'return') {
      if (!siacPlainText_(raw.observation, 2000) || !raw.observation.trim()) siacInput_('la observación');
      observation = raw.observation.trim();
    }
    return { transition: raw.transition, ...(observation === undefined ? {} : { observation }) };
  }
  const sectionId = siacLabel_(raw.sectionId, 'la sección');
  if (!entry.sections.has(sectionId)) siacNotFound_();
  if (action === 'workflowAssign' || action === 'assignSection') {
    const people = action === 'assignSection' ? [raw.assignee] : raw.assignees;
    if (!Array.isArray(people) || people.length > 32) siacInput_('los responsables');
    const assignees = [...people].map(siacEmail_).sort();
    if (assignees.includes(null) || new Set(assignees).size !== assignees.length) siacInput_('los responsables');
    const dueDate = siacDate_(raw.dueDate);
    if (dueDate && !assignees.length) siacInput_('el vencimiento sin responsables');
    return { sectionId, assignees, dueDate,
      ...(action === 'assignSection' ? { revision: siacWorkflowRevision_(raw.revision) } : {}) };
  }
  const revision = siacWorkflowRevision_(raw.revision);
  if (action === 'saveContent') return { sectionId, revision, content: siacContent_(raw.content) };
  if (action === 'saveMaterials') return { sectionId, revision, tables: raw.tables, references: raw.references };
  siacInput_('la acción de flujo');
}

function siacWorkflowEqual_(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => siacOwn_(right, key) && siacWorkflowEqual_(left[key], right[key]));
}

function siacWorkflowCurrent_(workflow) {
  return workflow.editions.get(workflow.editionId);
}

function siacWorkflowOperationKey_(actor, command) {
  return `${actor.email}:${command.operationId}`;
}

function siacWorkflowAuthorize_(entry, action, input, actor, repeatAttach = false) {
  if (['workflowActivate', 'workflowAssign', 'assignSection'].includes(action)) {
    siacRequireCoordinator_(actor);
    return;
  }
  const scope = siacWorkflowScope_(entry, actor);
  if (SIAC_EVIDENCE_ACTIONS_.includes(action) || action === 'evidenceAttach') {
    siacEvidenceAuthorizeWrite_(entry, action, input, actor, scope, repeatAttach);
    return;
  }
  if (action === 'workflowTransition') {
    if (['return', 'validate'].includes(input.transition) && entry.workflow.reviewerEmail !== actor.email) {
      siacFail_('FORBIDDEN', 'Esta decisión requiere el revisor designado.');
    }
    if (['approve', 'consolidate', 'correct'].includes(input.transition)) siacRequireCoordinator_(actor);
    if (input.transition === 'submit' && actor.role !== 'coordinator' &&
        !siacAssignedSections_(entry, actor.email).length) siacFail_('FORBIDDEN', 'No puede enviar esta edición.');
  } else {
    if (!scope.sectionIds.has(input.sectionId)) siacNotFound_();
    if (!siacWorkflowAssignees_(entry.sections.get(input.sectionId)).includes(actor.email)) {
      siacFail_('FORBIDDEN', 'Solo una persona responsable puede guardar la sección.');
    }
  }
}

function siacWorkflowAssignees_(section) {
  return section.assignees ?? (section.assignee ? [section.assignee] : []);
}

function siacWorkflowEditable_(edition) {
  return ['Borrador', 'Devuelto'].includes(edition.state);
}

function siacWorkflowRequireEditable_(edition) {
  if (!siacWorkflowEditable_(edition)) siacFail_('INVALID_STATE', 'La edición no admite cambios.');
}

function siacWorkflowAuthors_(entry, submittedBy) {
  const authors = new Set([submittedBy]);
  for (const { content, tables, references } of entry.provenance.values()) {
    for (const author of content ?? []) authors.add(author);
    for (const rows of tables?.values() ?? []) {
      for (const row of rows) for (const cell of row) for (const author of cell) authors.add(author);
    }
    for (const author of references ?? []) if (author) authors.add(author);
  }
  for (const { heads } of entry.workflow.evidence.values()) {
    for (const version of heads.values()) authors.add(version.author);
  }
  return authors;
}

function siacWorkflowHasApprover_(roster, reviewer, authors) {
  return Object.entries(roster).some(([email, role]) =>
    role === 'coordinator' && siacEmail_(email) === email && email !== reviewer && !authors?.has(email));
}

function siacWorkflowCheckTransition_(entry, edition, input, actor, { roster, getLayout } = {}) {
  const workflow = entry.workflow;
  const [from] = SIAC_WORKFLOW_STATES_[input.transition];
  if (!from.includes(edition.state)) siacFail_('INVALID_STATE', 'La transición no aplica a esta edición.');
  if (input.transition === 'submit' || input.transition === 'approve') {
    const snapshot = input.transition === 'approve' ? edition.snapshot : undefined;
    siacWorkflowRequireComplete_(entry, snapshot, getLayout);
  }
  const reviewer = workflow.reviewerEmail;
  if (input.transition === 'submit' && roster && !siacRosterIncludes_(roster, reviewer)) {
    siacFail_('INVALID_STATE', 'No hay revisor elegible para el envío.');
  }
  if (!workflow.policy.separateDuties) return;
  if (input.transition === 'submit') {
    const authors = siacWorkflowAuthors_(entry, actor.email);
    if (authors.has(reviewer) || siacAssignedSections_(entry, reviewer).length) {
      siacFail_('INVALID_STATE', 'No hay revisor elegible para el envío.');
    }
    // The allowlist is external and may change; only the structural conflicts replay.
    if (roster && !siacWorkflowHasApprover_(roster, reviewer, authors)) {
      siacFail_('INVALID_STATE', 'No hay una coordinación elegible para aprobar el envío.');
    }
  } else if (['return', 'validate', 'approve', 'consolidate'].includes(input.transition) && edition.authors.has(actor.email)) {
    siacFail_('FORBIDDEN', 'No puede decidir sobre su propia edición.');
  } else if (input.transition === 'approve' &&
      edition.decisions.some(decision => decision.transition === 'validate' && decision.actor === actor.email)) {
    siacFail_('FORBIDDEN', 'Quien validó la edición no puede aprobarla.');
  }
}

function siacWorkflowRequireComplete_(entry, snapshot, getLayout) {
  const { requiredSectionIds, requiredTableSectionIds = [], requiredEvidenceSectionIds = [] } = entry.workflow.policy;
  const sections = snapshot?.sections ?? entry.sections;
  if (requiredSectionIds.some(id => {
    const section = sections.get(id);
    return !siacWorkflowAssignees_(section).length || !section.content.trim();
  })) siacFail_('INVALID_STATE', 'Faltan responsables o contenido en secciones obligatorias.');
  if (requiredTableSectionIds.length) {
    const layout = snapshot?.documentLayout ?? getLayout?.();
    if (requiredTableSectionIds.some(id => {
      const templates = layout?.[id]?.tables ?? [];
      const saved = new Map((sections.get(id).tables ?? []).map(table => [table.templateId, table.rows]));
      return !templates.length || templates.some(template => {
        const rows = saved.get(template.id);
        return !rows?.length || rows.some(row => row.some(cell => !cell.trim()));
      });
    })) siacFail_('INVALID_STATE', 'Faltan tablas completas en secciones obligatorias.');
  }
  if (requiredEvidenceSectionIds.length) {
    const heads = snapshot ? snapshot.evidence.values() : [...entry.workflow.evidence.values()].map(item => item.heads);
    const supported = new Set();
    for (const links of heads) for (const id of links.keys()) supported.add(id);
    if (requiredEvidenceSectionIds.some(id => !supported.has(id))) {
      siacFail_('INVALID_STATE', 'Faltan soportes en secciones obligatorias.');
    }
  }
}

function siacWorkflowPrevious_(entry, action, command, actor) {
  const previous = entry.workflow?.operations.get(siacWorkflowOperationKey_(actor, command));
  if (previous && (previous.action !== action || !siacWorkflowEqual_(previous.command, command))) {
    siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
  }
  return previous;
}

function siacWorkflowCheckCurrent_(workflow, command) {
  const edition = siacWorkflowCurrent_(workflow);
  if (command.editionId !== edition.editionId || command.expectedRevision !== workflow.revision) {
    siacFail_('CONFLICT', 'La edición o revisión cambió; vuelva a cargar el informe.');
  }
  return edition;
}

function siacWorkflowWrite_(state, entry, action, command, actor, context, layouts, append, storageId) {
  const workflow = entry.workflow;
  const attached = action === 'evidenceAttach' && workflow.operations.get(siacWorkflowOperationKey_(actor, command));
  const repeatAttach = attached?.action === action && siacWorkflowEqual_(attached.command, command);
  siacWorkflowAuthorize_(entry, action, command.input, actor, repeatAttach);
  if (action === 'saveMaterials') {
    const layout = siacReportLayout_(entry, layouts);
    Object.assign(command.input, siacMaterials_(command.input.tables, command.input.references,
      layout[command.input.sectionId]?.tables ?? []));
  }
  const previous = siacWorkflowPrevious_(entry, action, command, actor);
  if (previous) {
    if (storageId !== undefined && previous.storageId !== storageId) siacFail_('CONFLICT', 'Custodia no coincide.');
    return previous.receipt;
  }
  const roster = context.actors;
  if (action === 'workflowActivate') {
    const { reviewerEmail, policy } = command.input;
    if (!siacRosterIncludes_(roster, reviewerEmail)) siacInput_('el revisor');
    // Roster eligibility applies only to new activations, never journal replay.
    if (!workflow && policy.separateDuties && !siacWorkflowHasApprover_(roster, reviewerEmail)) {
      siacFail_('INVALID_STATE', 'No hay otra coordinación elegible para aprobar el informe.');
    }
  }
  if (command.input.assignees?.some(email => !siacRosterIncludes_(roster, email))) siacInput_('los responsables');
  if (SIAC_EVIDENCE_ACTIONS_.includes(action)) siacEvidenceCheckMetadataRoster_(command.input, roster);
  const current = action === 'workflowActivate' ? undefined : siacWorkflowCheckCurrent_(workflow, command);
  if (action === 'workflowTransition') siacWorkflowCheckTransition_(entry, current, command.input, actor,
    { roster, getLayout: () => siacReportLayout_(entry, layouts) });
  else if (action !== 'workflowActivate') siacWorkflowRequireEditable_(current);
  const transition = command.input.transition;
  const createsEdition = action === 'workflowActivate' || transition === 'correct' ||
    (transition === 'submit' && current?.state === 'Devuelto');
  const capturesLayout = entry.documentLayout === undefined && (transition === 'submit' || action === 'saveMaterials');
  const event = {
    v: 2, id: context.id(), at: context.now(), actor, action,
    data: { command, ...(createsEdition ? { nextEditionId: context.id() } : {}),
      ...(capturesLayout ? { documentLayout: siacReportLayout_(entry, layouts) } : {}),
      ...(SIAC_EVIDENCE_ACTIONS_.includes(action) ? {
        evidenceId: command.input.evidenceId ?? context.id(), versionId: context.id()
      } : {}),
      ...(storageId === undefined ? {} : { storageId }) }
  };
  if (state.eventIds.has(event.id)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
  const receipt = siacProjectWorkflowEvent_(state, event);
  append(event);
  return receipt;
}

// Both a prospective event and a persisted v2 row pass through this projector.
function siacProjectWorkflowEvent_(state, event) {
  const { actor, action, data } = event;
  const isEvidence = SIAC_EVIDENCE_ACTIONS_.includes(action);
  if (!siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      event.v !== 2 || siacUuid_(event.id) !== event.id || siacEmail_(actor.email) !== actor.email ||
      !siacHasOnlyFields_(actor, ['email', 'role']) || !SIAC_ROLES_.includes(actor.role) ||
      !Number.isFinite(Date.parse(event.at)) || new Date(event.at).toISOString() !== event.at ||
      !siacHasOnlyFields_(data, ['command', 'nextEditionId', 'documentLayout',
        ...(isEvidence ? ['evidenceId', 'versionId'] : []), ...(action === 'evidenceBlob' ? ['storageId'] : [])]) ||
      !siacHasOnlyFields_(data.command, [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'input'])) {
    throw new Error('Formato de evento v2 inválido.');
  }
  const command = data.command;
  if (siacUuid_(command.operationId) !== command.operationId) throw new Error('Operación v2 inválida.');
  const entry = siacReport_(state, command);
  if (command.reportId !== entry.report.id || !siacObject_(command.input)) throw new Error('Ámbito v2 inválido.');
  if (action === 'workflowActivate') return siacWorkflowProjectActivation_(state, entry, event);
  const workflow = entry.workflow;
  if (!workflow) siacNotFound_();
  const edition = siacWorkflowCheckCurrent_(workflow, command);
  const key = siacWorkflowOperationKey_(actor, command);
  if (workflow.operations.has(key)) throw new Error('Clave de operación repetida en el diario.');
  const raw = command.input;
  const input = siacWorkflowInput_(entry, action, action === 'assignSection' ? { ...raw, assignee: raw.assignees?.[0] } : raw);
  siacWorkflowAuthorize_(entry, action, input, actor);
  if (action !== 'workflowTransition') siacWorkflowRequireEditable_(edition);
  const createsEdition = input.transition === 'correct' || (input.transition === 'submit' && edition.state === 'Devuelto');
  if (createsEdition !== siacOwn_(data, 'nextEditionId')) throw new Error('Siguiente edición inesperada.');
  const capturesLayout = entry.documentLayout === undefined && (input.transition === 'submit' || action === 'saveMaterials');
  if (capturesLayout !== siacOwn_(data, 'documentLayout')) throw new Error('Captura documental inesperada.');
  const layout = capturesLayout ? siacReadDocumentLayout_(data.documentLayout, entry.sections) : entry.documentLayout;
  if (capturesLayout && !siacWorkflowEqual_(layout, data.documentLayout)) throw new Error('Estructura no normalizada.');
  if (action === 'workflowTransition') {
    siacWorkflowCheckTransition_(entry, edition, input, actor, { getLayout: () => layout });
  }
  if (action === 'saveMaterials') {
    Object.assign(input, siacMaterials_(input.tables, input.references, layout[input.sectionId]?.tables ?? []));
  }
  if (!siacWorkflowEqual_(raw, input)) throw new Error('Contenido de operación no normalizado.');
  let next;
  if (createsEdition) next = siacWorkflowNewEdition_(state, workflow, data.nextEditionId, edition.editionId);
  if (input.transition) {
    entry.documentLayout = layout;
    siacWorkflowProjectTransition_(entry, edition, next, event);
  } else if (action === 'evidenceAttach') {
    siacEvidenceProjectAttach_(entry, input);
  } else if (isEvidence) {
    siacEvidenceProject_(state, entry, event);
  } else {
    siacWorkflowProjectEdit_(entry, action, input, actor);
    entry.documentLayout = layout;
  }
  workflow.revision++;
  return siacWorkflowRecord_(entry, event);
}

function siacWorkflowNewEdition_(state, workflow, editionId, predecessorEditionId) {
  const ids = state.editionIds ?? (state.editionIds = new Set());
  if (siacUuid_(editionId) !== editionId || ids.has(editionId)) siacFail_('CONFLICT', 'Colisión en la edición.');
  const edition = { editionId, predecessorEditionId, state: 'Borrador', decisions: [] };
  workflow.editionId = editionId;
  workflow.editions.set(editionId, edition);
  ids.add(editionId);
  return edition;
}

function siacWorkflowProjectActivation_(state, entry, event) {
  const { actor, data } = event;
  const { command, nextEditionId } = data;
  const { input } = command;
  siacRequireCoordinator_(actor);
  if (entry.workflow) siacFail_('CONFLICT', 'El informe ya tiene un flujo activado.');
  if (!siacHasOnlyFields_(command, ['reportId', 'operationId', 'input']) || siacOwn_(data, 'documentLayout') ||
      !siacHasOnlyFields_(input, ['reviewerEmail', 'policy']) || !siacEmail_(input.reviewerEmail) ||
      siacEmail_(input.reviewerEmail) !== input.reviewerEmail ||
      !siacWorkflowEqual_(input.policy, siacWorkflowPolicy_(input.policy, entry))) {
    throw new Error('Activación inválida.');
  }
  const workflow = { reviewerEmail: input.reviewerEmail, policy: input.policy, revision: 0,
    editions: new Map(), operations: new Map(), history: [], notifications: [], evidence: new Map(),
    activationEventId: event.id, assignmentEvents: new Map() };
  siacWorkflowNewEdition_(state, workflow, nextEditionId, null);
  entry.workflow = workflow;
  return siacWorkflowRecord_(entry, event);
}

function siacWorkflowProjectTransition_(entry, previous, next, event) {
  const { transition } = event.data.command.input;
  const edition = next ?? previous;
  edition.state = SIAC_WORKFLOW_STATES_[transition][1];
  if (transition === 'submit') {
    edition.snapshot = {
      sections: new Map(entry.sections), documentLayout: entry.documentLayout,
      evidence: siacEvidenceHeads_(entry.workflow)
    };
    edition.authors = siacWorkflowAuthors_(entry, event.actor.email);
    edition.submittedAt = event.at;
  }
}

function siacWorkflowProjectEdit_(entry, action, input, actor) {
  const section = entry.sections.get(input.sectionId);
  if (input.revision !== undefined) siacCheckRevision_(input.revision, section.revision);
  let update;
  if (action === 'workflowAssign' || action === 'assignSection') {
    const { assignees, dueDate } = input;
    if (!entry.workflow.policy.allowCoassignment && assignees.length > 1) siacInput_('la coasignación');
    update = { assignee: assignees[0] ?? null, assignees, dueDate };
  } else if (action === 'saveContent') {
    update = { content: input.content };
    siacTrackContent_(entry, section, input.content, actor.email);
  } else {
    update = { tables: input.tables, references: input.references };
    siacTrackMaterials_(entry, section, update, actor.email);
  }
  entry.sections.set(section.id, { ...section, ...update, revision: section.revision + 1 });
}

function siacWorkflowRecord_(entry, event) {
  const workflow = entry.workflow;
  const edition = siacWorkflowCurrent_(workflow);
  const { command } = event.data;
  const { evidenceId, versionId } = event.action === 'evidenceAttach' ? command.input : event.data;
  const { storageId } = event.data;
  const evidenceFields = evidenceId === undefined ? {} : { evidenceId, versionId };
  const { sectionId, transition, observation, assignees, dueDate } = command.input;
  const receipt = { reportId: entry.report.id, operationId: command.operationId,
    editionId: edition.editionId, revision: workflow.revision, state: edition.state,
    ...evidenceFields,
    ...(sectionId === undefined ? {} : { sectionId, sectionRevision: entry.sections.get(sectionId).revision }) };
  workflow.operations.set(siacWorkflowOperationKey_(event.actor, command), { action: event.action, command, receipt, storageId });
  const item = { action: event.action, editionId: edition.editionId, revision: workflow.revision, ...evidenceFields,
    ...(evidenceId === undefined ? {} : { sectionIds: command.input.sectionIds }),
    at: event.at, actor: event.actor.email, ...(sectionId === undefined ? {} : { sectionId }),
    ...(transition === undefined ? {} : { transition }),
    ...(observation === undefined ? {} : { observation }),
    ...(assignees === undefined ? {} : { assignees, dueDate }) };
  workflow.history.push(item);
  if (transition && transition !== 'submit' && transition !== 'correct') edition.decisions.push(item);
  if (assignees !== undefined) workflow.assignmentEvents.set(sectionId, event.id);
  const recipients = assignees ?? (transition === 'submit' ? [workflow.reviewerEmail] :
    transition ? [...entry.sections.values()].flatMap(siacWorkflowAssignees_) : []);
  for (const recipient of new Set(recipients)) {
    workflow.notifications.push({
      id: `${event.id}:${recipient}`, type: transition ?? 'assignment', recipient, simulated: true,
      at: event.at, editionId: edition.editionId, ...(sectionId === undefined ? {} : { sectionId }),
      ...(assignees === undefined ? {} : { dueDate })
    });
  }
  return receipt;
}

function siacWorkflowView_(entry, actor, context) {
  const scope = siacWorkflowScope_(entry, actor);
  const workflow = entry.workflow;
  if (!workflow) {
    if (actor.role !== 'coordinator') return { active: false, canActivate: false };
    const roster = context.actors;
    const policy = context.workflowPolicy ? siacWorkflowPolicy_(context.workflowPolicy, entry) : null;
    const reviewerCandidates = policy ? Object.keys(roster).filter(email => siacRosterIncludes_(roster, email) &&
      (!policy.separateDuties || siacWorkflowHasApprover_(roster, email))).sort() : [];
    return { active: false, canActivate: Boolean(policy), reviewerCandidates };
  }
  const strictReviewer = context.strictReviewerHistory === true && actor.role !== 'coordinator' &&
    actor.email === workflow.reviewerEmail;
  const historySections = strictReviewer ? new Set(siacAssignedSections_(entry, actor.email).map(section => section.id))
    : scope.sectionIds;
  const edition = siacWorkflowCurrent_(workflow);
  const transitions = Object.keys(SIAC_WORKFLOW_STATES_).filter(transition => {
    try {
      siacWorkflowAuthorize_(entry, 'workflowTransition', { transition }, actor);
      siacWorkflowCheckTransition_(entry, edition, { transition }, actor, {
        roster: context.actors, getLayout: () => siacReportLayout_(entry, () => context.documentLayouts ?? {})
      });
      return true;
    } catch (error) {
      if (error instanceof SiacError_) return false;
      throw error;
    }
  });
  const observationAccess = new Map();
  const visibleObservation = ({ editionId, transition, observation }) => {
    if (observation === undefined) return {};
    const edition = workflow.editions.get(editionId);
    // A correction explains the prior submission, never the new draft or
    // a future submission that could have different assignees.
    const sourceId = transition === 'correct' ? edition.predecessorEditionId : editionId;
    if (!observationAccess.has(sourceId)) {
      const sections = workflow.editions.get(sourceId)?.snapshot?.sections;
      observationAccess.set(sourceId, scope.full || Boolean(sections && [...scope.sectionIds].some(id =>
        siacWorkflowAssignees_(sections.get(id)).includes(actor.email))));
    }
    return observationAccess.get(sourceId) ? { observation } : {};
  };
  return {
    active: true, reportId: entry.report.id, reviewerEmail: workflow.reviewerEmail,
    revision: workflow.revision, editionId: edition.editionId, state: edition.state,
    editable: siacWorkflowEditable_(edition), transitions,
    canAssign: actor.role === 'coordinator' && siacWorkflowEditable_(edition), canExport: actor.role === 'coordinator',
    editions: [...workflow.editions.values()].filter(item => !strictReviewer || item.snapshot)
      .map(({ editionId, predecessorEditionId, state, submittedAt, decisions }) =>
      ({ editionId, predecessorEditionId, state, submittedAt: submittedAt ?? null,
        decisions: decisions.map(item => ({ transition: item.transition, actor: item.actor, at: item.at,
          ...visibleObservation(item) })) })),
    history: workflow.history.flatMap(({ observation, ...item }) => {
      if (item.sectionIds) {
        const sectionIds = item.sectionIds.filter(id => historySections.has(id));
        if (!sectionIds.length) return [];
        if (!strictReviewer) return [{ ...item, sectionIds }];
        // IDs of material stay behind the authorized snapshot RPC.
        const { evidenceId, versionId, ...detail } = item;
        return [{ ...detail, sectionIds }];
      }
      return item.sectionId === undefined || historySections.has(item.sectionId)
        ? [{ ...item, ...visibleObservation({ editionId: item.editionId, transition: item.transition, observation }) }] : [];
    }),
    notifications: [...workflow.notifications, ...siacWorkflowDueNotices_(entry, edition, context.now())]
      .filter(item => actor.role === 'coordinator' ||
        (item.recipient === actor.email && (item.sectionId === undefined || historySections.has(item.sectionId))))
  };
}

function siacWorkflowDueNotices_(entry, edition, now) {
  if (!siacWorkflowEditable_(edition)) return [];
  const today = new Date(now).toISOString().slice(0, 10);
  const workflow = entry.workflow;
  const notices = [];
  for (const { id: sectionId, dueDate, ...section } of entry.sections.values()) {
    if (!dueDate || dueDate >= today) continue;
    const at = new Date(Date.parse(`${dueDate}T00:00:00.000Z`) + 86400000).toISOString();
    const assignedBy = workflow.assignmentEvents.get(sectionId) ?? workflow.activationEventId;
    for (const recipient of siacWorkflowAssignees_(section)) {
      notices.push({ id: JSON.stringify(['overdue', edition.editionId, assignedBy, sectionId, recipient]),
        type: 'overdue', recipient, simulated: true, at, editionId: edition.editionId, sectionId, dueDate });
    }
  }
  return notices;
}

function siacWorkflowEdition_(workflow, raw) {
  const id = siacWorkflowUuid_(raw, 'la edición');
  const edition = workflow.editions.get(id);
  if (!edition) siacNotFound_();
  return edition;
}

function siacWorkflowDocumentModel_(state, entry, edition, layouts) {
  const source = edition.snapshot ? { ...entry, ...edition.snapshot } : entry;
  const reports = new Map([[entry.report.id, source]]);
  const model = siacDocumentModel_({ programs: state.programs, reports }, { reportId: entry.report.id }, layouts);
  const evidence = edition.snapshot?.evidence ?? siacEvidenceHeads_(entry.workflow);
  const evidenceIndex = [...evidence].flatMap(([id, heads]) =>
    [...siacEvidenceBoundVersions_(heads)].map(([version, sectionIds]) =>
      ({ evidenceId: id, kind: version.kind, ...siacEvidencePublicVersion_(version, sectionIds) })));
  const references = new Map();
  for (const { evidenceId, versionId, sectionIds } of evidenceIndex) {
    for (const sectionId of sectionIds) {
      if (!references.has(sectionId)) references.set(sectionId, []);
      references.get(sectionId).push({ evidenceId, versionId });
    }
  }
  return {
    ...model, status: `${SIAC_WORKFLOW_NOTICE_} · ${edition.state}`, notice: SIAC_WORKFLOW_NOTICE_,
    editionId: edition.editionId, predecessorEditionId: edition.predecessorEditionId, editionState: edition.state,
    evidenceIndex, sections: model.sections.map(section => ({
      ...section, evidenceReferences: references.get(section.id) ?? []
    }))
  };
}

function siacEvidenceManifest_(raw) {
  const { sha256, byteLength, mimeType } = raw;
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(byteLength) || byteLength <= 0 ||
      typeof mimeType !== 'string' || mimeType.length > 127 ||
      !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mimeType)) siacInput_('los metadatos verificados');
  return { sha256, byteLength, mimeType };
}

function siacEvidenceStorageId_(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(raw)) siacInput_('la clave de custodia');
  return raw;
}

function siacEvidenceBaseInput_(entry, raw) {
  const title = siacLabel_(raw.title, 'el título de la evidencia', 200);
  const sectionIds = siacWorkflowSectionIds_(entry, raw.sectionIds);
  const evidenceId = raw.evidenceId === undefined ? undefined : siacWorkflowUuid_(raw.evidenceId, 'la evidencia');
  const metadata = siacEvidenceMetadata_(raw.metadata);
  return { title, sectionIds, ...(evidenceId === undefined ? {} : { evidenceId }),
    ...(metadata === undefined ? {} : { metadata }) };
}

function siacEvidenceMetadata_(raw) {
  if (raw === undefined) return undefined;
  if (!siacHasOnlyFields_(raw, ['code', 'description', 'responsible', 'date', 'origin', 'validUntil'])) {
    siacInput_('los metadatos de la evidencia');
  }
  const metadata = {};
  for (const [key, limit] of [['code', 64], ['origin', 160]]) {
    if (raw[key] !== undefined) {
      const value = siacLabel_(raw[key], 'los metadatos de la evidencia', limit, true);
      if (value) metadata[key] = value;
    }
  }
  if (raw.description !== undefined) {
    if (!siacPlainText_(raw.description, 1500)) siacInput_('la descripción de la evidencia');
    const description = raw.description.trim();
    if (description) metadata.description = description;
  }
  if (raw.responsible !== undefined) {
    const responsible = siacEmail_(raw.responsible);
    if (!responsible) siacInput_('el responsable de la evidencia');
    metadata.responsible = responsible;
  }
  const date = siacDate_(raw.date);
  const validUntil = siacDate_(raw.validUntil);
  if (date && validUntil && validUntil < date) siacInput_('la vigencia de la evidencia');
  if (date) metadata.date = date;
  if (validUntil) metadata.validUntil = validUntil;
  return Object.keys(metadata).length ? metadata : undefined;
}

function siacEvidenceCheckMetadataRoster_(input, roster) {
  const responsible = input.metadata?.responsible;
  if (responsible && (!siacOwn_(roster, responsible) || !SIAC_ROLES_.includes(roster[responsible]))) {
    siacInput_('el responsable de la evidencia');
  }
}

function siacEvidenceInput_(entry, action, raw) {
  const input = siacEvidenceBaseInput_(entry, raw);
  if (action === 'evidenceBlob') return { ...input, ...siacEvidenceManifest_(raw) };
  const url = siacLabel_(raw.url, 'el enlace de evidencia', 2048);
  if (!siacHttpsReference_(url)) siacInput_('el enlace de evidencia');
  return { ...input, url };
}

function siacEvidenceAuthorizeWrite_(entry, action, input, actor, scope, repeatAttach) {
  const mayWrite = sectionIds => actor.role === 'coordinator' ||
    sectionIds.every(id => scope.sectionIds.has(id) && siacWorkflowAssignees_(entry.sections.get(id)).includes(actor.email));
  if (!mayWrite(input.sectionIds)) siacNotFound_();
  if (input.evidenceId !== undefined) {
    const evidence = entry.workflow.evidence.get(input.evidenceId);
    if (!evidence) siacNotFound_();
    if (action === 'evidenceAttach') {
      const version = evidence.versions.find(item => item.versionId === input.versionId);
      if (!version || ![...evidence.linksByVersion.get(version)].some(id =>
        scope.sectionIds.has(id) && (repeatAttach || evidence.heads.get(id) === version))) siacNotFound_();
      return;
    }
    if (!input.sectionIds.every(id => evidence.heads.has(id))) siacNotFound_();
    const kind = action === 'evidenceLink' ? 'link' : 'blob';
    if (evidence.kind !== kind) siacFail_('CONFLICT', 'No se puede cambiar el tipo de evidencia.');
  }
}

function siacEvidenceHeads_(workflow) {
  return new Map([...workflow.evidence].map(([id, evidence]) => [id, new Map(evidence.heads)]));
}

function siacEvidenceBoundVersions_(heads) {
  const groups = new Map();
  for (const [sectionId, version] of heads ?? []) {
    if (!groups.has(version)) groups.set(version, []);
    groups.get(version).push(sectionId);
  }
  return groups;
}

function siacEvidenceBindVersion_(evidence, version, sectionIds) {
  if (!evidence.linksByVersion.has(version)) evidence.linksByVersion.set(version, new Set());
  for (const id of sectionIds) {
    evidence.heads.set(id, version);
    evidence.linksByVersion.get(version).add(id);
  }
}

function siacEvidenceProjectAttach_(entry, { evidenceId, versionId, sectionIds }) {
  const evidence = entry.workflow.evidence.get(evidenceId);
  if (sectionIds.some(id => evidence.heads.has(id))) {
    siacFail_('CONFLICT', 'La evidencia ya tiene vínculo en al menos una sección destino.');
  }
  const version = evidence.versions.find(item => item.versionId === versionId);
  siacEvidenceBindVersion_(evidence, version, sectionIds);
}

function siacEvidenceProject_(state, entry, { action, data, at, actor }) {
  const { command: { input }, evidenceId, versionId, storageId } = data;
  const kind = action === 'evidenceLink' ? 'link' : 'blob';
  const evidence = entry.workflow.evidence;
  const ids = state.evidenceIds ?? (state.evidenceIds = new Set());
  const versions = state.evidenceVersionIds ?? (state.evidenceVersionIds = new Set());
  const blobs = state.blobStorageIds ?? (state.blobStorageIds = new Set());
  if (siacUuid_(evidenceId) !== evidenceId || siacUuid_(versionId) !== versionId || versions.has(versionId) ||
      (input.evidenceId === undefined ? ids.has(evidenceId) : input.evidenceId !== evidenceId)) {
    siacFail_('CONFLICT', 'Colisión en la evidencia o su versión.');
  }
  if (kind === 'blob') {
    siacEvidenceStorageId_(storageId);
    if (blobs.has(storageId)) siacFail_('CONFLICT', 'La clave de custodia ya se registró.');
  }
  const { evidenceId: replacing, sectionIds, ...fields } = input;
  const version = { ...fields, versionId, kind, createdAt: at, author: actor.email,
    ...(kind === 'blob' ? { storageId } : {}) };
  if (!evidence.has(evidenceId)) evidence.set(evidenceId, { kind, versions: [], heads: new Map(), linksByVersion: new Map() });
  const projected = evidence.get(evidenceId);
  projected.versions.push(version);
  siacEvidenceBindVersion_(projected, version, sectionIds);
  ids.add(evidenceId);
  versions.add(versionId);
  if (kind === 'blob') blobs.add(storageId);
}

function siacEvidencePublicVersion_(version, sectionIds, currentSectionIds = sectionIds) {
  const { title, versionId, createdAt, author, metadata } = version;
  return { versionId, title, sectionIds, currentSectionIds, createdAt, author,
    state: currentSectionIds.length ? 'current' : 'historical',
    ...(metadata === undefined ? {} : { metadata }),
    ...(version.kind === 'link' ? { url: version.url } : { mimeType: version.mimeType, byteLength: version.byteLength }) };
}

function siacEvidenceList_(entry, payload, actor) {
  const scope = siacWorkflowScope_(entry, actor);
  const sectionId = siacLabel_(payload.sectionId, 'la sección', 160, true);
  if (sectionId !== undefined && !scope.sectionIds.has(sectionId)) siacNotFound_();
  const query = siacLabel_(payload.query, 'la búsqueda', 200, true)?.toLowerCase();
  const wf = entry.workflow;
  const edition = payload.editionId === undefined ? undefined : siacWorkflowEdition_(wf, payload.editionId);
  const items = [];
  for (const [evidenceId, evidence] of wf.evidence) {
    const heads = edition?.snapshot ? edition.snapshot.evidence.get(evidenceId) : evidence.heads;
    const bound = siacEvidenceBoundVersions_(heads);
    const candidates = edition ? [...bound.keys()] : [...evidence.versions].reverse();
    const versions = [];
    for (const version of candidates) {
      const visible = (edition ? bound.get(version) : [...evidence.linksByVersion.get(version)]).filter(id =>
        scope.sectionIds.has(id) && (sectionId === undefined || id === sectionId));
      if (!visible.length || (query && ![version.title, version.author, ...Object.values(version.metadata ?? {})]
        .some(value => value.toLowerCase().includes(query)))) continue;
      versions.push(siacEvidencePublicVersion_(version, visible, visible.filter(id => heads?.get(id) === version)));
    }
    if (versions.length) items.push({ evidenceId, kind: evidence.kind, versions });
  }
  return { items };
}

// Private adapter entry points. Never register them as actions or serialize an intent to an RPC client.
function siacEvidenceAdmit_(payload, context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    return context.transaction(events => {
      const { previous } = siacEvidenceBlobAdmission_(events, payload, actor, context.actors, context.eventCapacity);
      if (!previous) siacEvidenceRequireKeyDeriver_(context);
      return { retry: Boolean(previous) };
    });
  });
}

function siacEvidenceRequireKeyDeriver_(context) {
  if (typeof context.deriveEvidenceStorageId !== 'function') {
    throw new Error('Derivación de clave de custodia no configurada.');
  }
}

function siacEvidenceExpectedKey_(context, actor, command) {
  siacEvidenceRequireKeyDeriver_(context);
  const { reportId, operationId } = command;
  return siacEvidenceStorageId_(context.deriveEvidenceStorageId({ actorEmail: actor.email, reportId, operationId }));
}

function siacEvidenceBlobAdmission_(events, payload, actor, roster, eventCapacity) {
  if (!siacHasOnlyFields_(payload, SIAC_EVIDENCE_FIELDS_)) siacInput_('la carga');
  const entry = siacReport_(siacReplay_(events), payload);
  siacWorkflowScope_(entry, actor);
  if (!entry.workflow) siacNotFound_();
  const command = { ...siacWorkflowCommandKeys_(entry, payload), input: siacEvidenceBaseInput_(entry, payload) };
  siacWorkflowAuthorize_(entry, 'evidenceBlob', command.input, actor);
  const previous = entry.workflow.operations.get(siacWorkflowOperationKey_(actor, command));
  if (previous) {
    const { input, ...keys } = previous.command;
    if (previous.action !== 'evidenceBlob' ||
        !siacWorkflowEqual_(command, { ...keys, input: siacEvidenceBaseInput_(entry, input) })) {
      siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
    }
  } else {
    siacEvidenceCheckMetadataRoster_(command.input, roster);
    siacWorkflowRequireEditable_(siacWorkflowCheckCurrent_(entry.workflow, command));
    siacRequireEventCapacity_(events, eventCapacity);
  }
  return { command, previous };
}

function siacEvidencePrepare_(payload, verified, context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    if (!siacHasOnlyFields_(verified, ['sha256', 'byteLength', 'mimeType'])) siacInput_('la carga');
    return context.transaction(events => {
      const { command, previous } = siacEvidenceBlobAdmission_(events, payload, actor, context.actors, context.eventCapacity);
      Object.assign(command.input, siacEvidenceManifest_(verified));
      if (previous) {
        if (!siacWorkflowEqual_(command, previous.command)) {
          siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
        }
        return { committed: true, receipt: previous.receipt };
      }
      const storageId = siacEvidenceExpectedKey_(context, actor, command);
      return { committed: false, intent: { actorEmail: actor.email, command, storageId } };
    });
  });
}

function siacEvidenceOperationStatus_(payload, context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    if (!siacHasOnlyFields_(payload, ['reportId', 'operationId', 'editionId', 'expectedRevision'])) {
      siacInput_('la consulta de confirmación');
    }
    const hasEdition = siacOwn_(payload, 'editionId');
    if (hasEdition !== siacOwn_(payload, 'expectedRevision')) siacInput_('la consulta de confirmación');
    const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
    const editionId = hasEdition ? siacWorkflowUuid_(payload.editionId, 'la edición') : undefined;
    const expectedRevision = hasEdition ? siacWorkflowRevision_(payload.expectedRevision) : undefined;
    return context.transaction(events => {
      const entry = siacReport_(siacReplay_(events), payload);
      const { workflow } = entry;
      // An actor may learn whether their own write committed, not regain access to its data.
      const operation = workflow?.operations.get(siacWorkflowOperationKey_(actor, { operationId }));
      if (operation?.action === 'evidenceBlob') {
        if (context.strictEvidenceStatus === true && hasEdition &&
            (operation.command.editionId !== editionId || operation.command.expectedRevision !== expectedRevision)) siacNotFound_();
        return { committed: true };
      }
      if (expectedRevision === undefined || !workflow) siacNotFound_();
      siacWorkflowScope_(entry, actor);
      // The report revision increases across editions. This says nothing about any other actor's operation.
      if (workflow.revision > expectedRevision) return { committed: false, expired: true };
      siacNotFound_();
    });
  });
}

function siacEvidenceCommit_(intent, stored, context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    if (!siacHasOnlyFields_(intent, ['actorEmail', 'command', 'storageId']) || actor.email !== intent.actorEmail) {
      siacFail_('FORBIDDEN', 'La intención de carga no pertenece a esta identidad.');
    }
    if (!siacHasOnlyFields_(stored, ['storageId', 'sha256', 'byteLength', 'mimeType']) ||
        !siacHasOnlyFields_(intent.command, [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'input']) ||
        !siacObject_(intent.command.input)) siacInput_('la confirmación de custodia');
    const manifest = siacEvidenceManifest_(stored);
    const storageId = siacEvidenceStorageId_(stored.storageId);
    return context.transaction((events, append) => {
      const state = siacReplay_(events);
      const entry = siacReport_(state, intent.command);
      siacWorkflowScope_(entry, actor);
      if (!entry.workflow) siacNotFound_();
      const { input, ...keys } = intent.command;
      const command = siacWorkflowCommand_(entry, 'evidenceBlob', { ...input, ...keys }, context, actor);
      if (!siacWorkflowEqual_(command, intent.command) ||
          !siacWorkflowEqual_(manifest, siacEvidenceManifest_(command.input))) {
        siacFail_('CONFLICT', 'El blob confirmado no corresponde a la carga preparada.');
      }
      if (storageId !== intent.storageId || storageId !== siacEvidenceExpectedKey_(context, actor, command)) {
        siacFail_('CONFLICT', 'La clave de custodia no corresponde a la operación preparada.');
      }
      return siacWorkflowWrite_(state, entry, 'evidenceBlob', command, actor, context, () => ({}), event => {
        siacRequireEventCapacity_(events, context.eventCapacity);
        append(event);
      }, storageId);
    });
  });
}

function siacEvidenceResolve_(payload, context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    if (!siacHasOnlyFields_(payload, ['reportId', 'evidenceId', 'versionId', 'editionId'])) siacInput_('la descarga');
    return context.transaction(events => {
      const entry = siacReport_(siacReplay_(events), payload);
      const scope = siacWorkflowScope_(entry, actor);
      if (!entry.workflow) siacNotFound_();
      const evidenceId = siacWorkflowUuid_(payload.evidenceId, 'la evidencia');
      const versionId = siacWorkflowUuid_(payload.versionId, 'la versión');
      const evidence = entry.workflow.evidence.get(evidenceId);
      const edition = payload.editionId === undefined ? undefined : siacWorkflowEdition_(entry.workflow, payload.editionId);
      const version = evidence?.versions.find(item => item.versionId === versionId);
      const heads = edition?.snapshot ? edition.snapshot.evidence.get(evidenceId) : evidence?.heads;
      if (!version || version.kind !== 'blob' || ![...evidence.linksByVersion.get(version)].some(id =>
        scope.sectionIds.has(id) && (!edition || heads?.get(id) === version))) siacNotFound_();
      const { title, storageId, mimeType, byteLength, sha256 } = version;
      return { evidenceId, versionId, title, storageId, mimeType, byteLength, sha256 };
    });
  });
}

function siacEvidenceInventory_(context) {
  return siacEnvelope_(() => {
    const actor = siacActor_(context.actors, context.email);
    siacRequireCoordinator_(actor);
    return context.transaction(events => {
      const state = siacReplay_(events);
      const items = [];
      for (const entry of state.reports.values()) {
        if (!entry.workflow) continue;
        for (const [evidenceId, evidence] of entry.workflow.evidence) {
          if (evidence.kind !== 'blob') continue;
          for (const { versionId, storageId, sha256, byteLength, mimeType } of evidence.versions) {
            items.push({ reportId: entry.report.id, evidenceId, versionId, storageId, sha256, byteLength, mimeType });
          }
        }
      }
      return { items };
    });
  });
}
