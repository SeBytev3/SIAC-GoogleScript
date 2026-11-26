// This policy consumes the canonical replay and the fresh, authenticated roster.
// The two historical domain roles are a compatibility output, never an input.
function siacGmailGrant_(p, role, programId, reportId, sectionId) {
  if (p?.active !== true) return false;
  return p.grants.some(grant => {
    if (grant.role !== role) return false;
    if (role === 'admin') return !siacOwn_(grant, 'programId') &&
      !siacOwn_(grant, 'reportId') && !siacOwn_(grant, 'sectionId');
    return grant.programId === programId &&
      (grant.reportId === undefined || grant.reportId === reportId) &&
      (grant.sectionId === undefined || grant.sectionId === sectionId) &&
      (role !== 'reviewer' || (grant.reportId !== undefined && grant.sectionId === undefined)) &&
      (role !== 'author' || (grant.reportId !== undefined && grant.sectionId !== undefined)) &&
      (!['coordination', 'approver'].includes(role) || grant.sectionId === undefined);
  });
}

function siacGmailForReport_(entry, p, role, sectionId) {
  return siacGmailGrant_(p, role, entry.report.programId, entry.report.id, sectionId);
}

function siacGmailAuthor_(entry, p, section) {
  return Boolean(section && siacGmailForReport_(entry, p, 'author', section.id) &&
    siacWorkflowAssignees_(section).includes(p.journalActorKey));
}

function siacGmailReviewer_(entry, p) {
  return siacGmailForReport_(entry, p, 'reviewer') && entry.workflow?.reviewerEmail === p.journalActorKey;
}

function siacGmailAttachAuthors_(entry, edition) {
  const authors = new Set();
  const wf = entry.workflow;
  if (!wf) return authors;
  for (const item of wf.history) {
    // The submit record names the resulting edition, including resubmissions.
    // Position in the replay (not wall-clock time) is the snapshot boundary.
    if (edition && item.transition === 'submit' && item.editionId === edition.editionId) return authors;
    if (item.action !== 'evidenceAttach') continue;
    const heads = edition ? edition.snapshot.evidence.get(item.evidenceId) : wf.evidence.get(item.evidenceId)?.heads;
    if (item.sectionIds.some(id => heads?.get(id)?.versionId === item.versionId)) authors.add(item.actor);
  }
  if (edition) siacGmailDeny_();
  return authors;
}

function siacGmailMayDecide_(entry, edition, p) {
  return edition?.snapshot && edition.authors instanceof Set && !edition.authors.has(p.journalActorKey) &&
    !siacGmailAttachAuthors_(entry, edition).has(p.journalActorKey);
}

function siacGmailMayApprove_(entry, edition, p) {
  return siacGmailForReport_(entry, p, 'approver') && siacGmailMayDecide_(entry, edition, p) &&
    entry.workflow.reviewerEmail !== p.journalActorKey &&
    !edition.decisions.some(decision => decision.transition === 'validate' && decision.actor === p.journalActorKey);
}

function siacGmailApproved_(edition) {
  return ['Aprobado', 'Consolidado'].includes(edition?.state);
}

// Select the source before walking sections or their table/annex bindings.
function siacGmailReadScope_(entry, p, edition, frozen) {
  if (frozen && !edition?.snapshot) return null;
  const source = frozen ? edition.snapshot : entry;
  const fullRole = siacGmailForReport_(entry, p, 'coordination') ? 'coordination' :
    frozen && siacGmailReviewer_(entry, p) && siacGmailMayDecide_(entry, edition, p) ? 'reviewer' :
    frozen && ['Validado', 'Aprobado', 'Consolidado'].includes(edition.state) &&
      siacGmailMayApprove_(entry, edition, p) ? 'approver' :
    frozen && siacGmailApproved_(edition) && siacGmailForReport_(entry, p, 'reader') ? 'reader' : null;
  const sectionIds = new Set(), binarySectionIds = new Set();
  const liveAuthor = !frozen && edition && siacWorkflowEditable_(edition);
  for (const section of source.sections.values()) {
    const author = (frozen || liveAuthor) && siacGmailAuthor_(entry, p, entry.sections.get(section.id)) &&
      (!frozen || siacGmailAuthor_(entry, p, section));
    const reader = frozen && siacGmailApproved_(edition) && siacGmailForReport_(entry, p, 'reader', section.id);
    if (fullRole || author || reader) sectionIds.add(section.id);
    if (fullRole || author) binarySectionIds.add(section.id);
  }
  return fullRole || sectionIds.size ? { entry, edition, source, frozen, fullRole, sectionIds, binarySectionIds } : null;
}

function siacGmailReportView_(entry, p, payload = {}) {
  const wf = entry.workflow, current = wf && siacWorkflowCurrent_(wf);
  const requested = siacLabel_(payload.sectionId, 'la sección', 160, true);
  const covers = candidate => candidate && (requested === undefined || candidate.sectionIds.has(requested));
  let scope;
  if (payload.editionId !== undefined) {
    if (!wf) siacNotFound_();
    const edition = siacWorkflowEdition_(wf, payload.editionId);
    const frozen = payload.source !== 'live';
    if (!frozen && (edition !== current || !siacWorkflowEditable_(edition))) siacNotFound_();
    scope = siacGmailReadScope_(entry, p, edition, frozen);
  } else if (!wf || siacWorkflowEditable_(current)) {
    scope = siacGmailReadScope_(entry, p, current, false);
  }
  if (!covers(scope) && payload.editionId === undefined && wf) {
    const editions = [...wf.editions.values()].reverse();
    for (const edition of editions) {
      scope = siacGmailReadScope_(entry, p, edition, true);
      if (covers(scope)) break;
    }
  }
  if (!covers(scope)) siacNotFound_();
  if (requested !== undefined) {
    scope.requestedSectionId = requested;
    scope.sectionIds = new Set([requested]);
    scope.binarySectionIds = new Set(scope.binarySectionIds.has(requested) ? [requested] : []);
    scope.fullRole = null; // Requested view is partial, independent of the participant's broader grant.
  }
  return scope;
}

function siacGmailEligibleReviewers_(entry, registry, edition, authors = siacGmailAttachAuthors_(entry, edition)) {
  const sections = edition ? edition.snapshot.sections : entry.sections;
  return [...registry.principals.values()].filter(p => siacGmailForReport_(entry, p, 'reviewer') &&
    !authors.has(p.journalActorKey) && ![...sections.values()].some(section =>
      siacWorkflowAssignees_(section).includes(p.journalActorKey)));
}

function siacGmailAssignedCandidates_(entry, registry, section) {
  return [...registry.principals.values()].filter(p => siacGmailForReport_(entry, p, 'author', section.id) &&
    entry.workflow?.reviewerEmail !== p.journalActorKey);
}

function siacGmailEvidenceResponsible_(entry, principal, destinations) {
  return siacGmailForReport_(entry, principal, 'coordination') ||
    destinations.every(id => siacGmailAuthor_(entry, principal, entry.sections.get(id)));
}

function siacGmailRoster_(entry, registry, actor, { reviewer, section, destinations, isSubmit, authors } = {}) {
  const roster = Object.create(null);
  for (const p of registry.principals.values()) {
    if (p.active !== true) continue;
    // SIAC 3 interprets this role as approval eligibility on activate/submit.
    if ((reviewer || isSubmit) && !authors?.has(p.journalActorKey) && siacGmailForReport_(entry, p, 'approver')) {
      roster[p.journalActorKey] = 'coordinator';
    }
    if (p.id === reviewer?.id || (isSubmit && siacGmailReviewer_(entry, p)) ||
        (section && siacGmailForReport_(entry, p, 'author', section.id)) ||
        (destinations && siacGmailEvidenceResponsible_(entry, p, destinations))) {
      if (!siacOwn_(roster, p.journalActorKey)) roster[p.journalActorKey] = 'contributor';
    }
  }
  if (actor && !siacOwn_(roster, actor.email)) roster[actor.email] = reviewer || isSubmit ? 'contributor' : actor.role;
  return roster;
}

function siacGmailSubmitRoster_(entry, registry, historical, payload) {
  const wf = entry.workflow;
  let saved;
  if (payload) {
    const cmd = { ...siacWorkflowCommandKeys_(entry, payload), input: siacWorkflowInput_(entry, 'workflowTransition', payload) };
    const previous = siacWorkflowPrevious_(entry, 'workflowTransition', cmd, historical);
    if (previous) {
      saved = wf.editions.get(previous.receipt.editionId);
      if (!saved?.snapshot || !(saved.authors instanceof Set)) siacGmailDeny_();
    }
  }
  const authors = new Set(saved ? saved.authors : siacWorkflowAuthors_(entry, historical.email));
  for (const actor of siacGmailAttachAuthors_(entry, saved)) authors.add(actor);
  const reviewer = siacGmailEligibleReviewers_(entry, registry, saved, authors).find(p => p.journalActorKey === wf.reviewerEmail);
  if (!reviewer) siacFail_('INVALID_STATE', 'No hay revisor elegible para el envío.');
  const options = { reviewer, isSubmit: true, authors };
  if (!siacWorkflowHasApprover_(siacGmailRoster_(entry, registry, historical, options), reviewer.journalActorKey, authors)) {
    siacFail_('INVALID_STATE', 'No hay un aprobador elegible para el envío.');
  }
  return options;
}

function siacGmailTransitionRole_(entry, p, edition, transition) {
  switch (transition) {
    case 'submit': case 'correct':
      return siacGmailForReport_(entry, p, 'coordination') &&
        (transition === 'submit' || Boolean(edition.snapshot)) ? 'coordinator' : null;
    case 'consolidate':
      return siacGmailForReport_(entry, p, 'coordination') && siacGmailMayDecide_(entry, edition, p) ? 'coordinator' : null;
    case 'return': case 'validate':
      return siacGmailReviewer_(entry, p) && siacGmailMayDecide_(entry, edition, p) ? 'contributor' : null;
    case 'approve':
      return siacGmailMayApprove_(entry, edition, p) ? 'coordinator' : null;
    default: siacInput_('la transición');
  }
}

function siacGmailEvidenceWrite_(entry, p, action, payload, coordinator) {
  if (Array.isArray(payload.sectionIds) && payload.sectionIds.some(id => typeof id === 'string' && !entry.sections.has(id))) {
    siacNotFound_();
  }
  const ids = siacWorkflowSectionIds_(entry, payload.sectionIds);
  const canWrite = id => coordinator || siacGmailAuthor_(entry, p, entry.sections.get(id));
  if (!ids.every(canWrite)) siacNotFound_();
  if (action === 'evidenceAttach') {
    const evidenceId = siacWorkflowUuid_(payload.evidenceId, 'la evidencia');
    const versionId = siacWorkflowUuid_(payload.versionId, 'la versión');
    const item = entry.workflow.evidence.get(evidenceId);
    const introduction = entry.workflow.history.find(event => event.evidenceId === evidenceId &&
      event.versionId === versionId && SIAC_EVIDENCE_ACTIONS_.includes(event.action));
    // A later attachment is a destination, not a new source. Do not allow
    // SIAC 3's relaxed repeatAttach semantics to resurrect an obsolete source.
    if (!item || !introduction?.sectionIds.some(id => canWrite(id) && item.heads.get(id)?.versionId === versionId)) siacNotFound_();
  } else if (payload.evidenceId !== undefined) {
    const item = entry.workflow.evidence.get(siacWorkflowUuid_(payload.evidenceId, 'la evidencia'));
    if (!item || !ids.every(id => item.heads.has(id))) siacNotFound_();
  }
  return ids;
}

function siacGmailAuthorize_(state, registry, principal, action, payload) {
  if (principal?.active !== true) siacNotFound_();
  const actor = role => ({ email: principal.journalActorKey, role });
  if (['registryList', 'registryMutate', 'createProgram', 'syncPrograms'].includes(action)) {
    if (!siacGmailGrant_(principal, 'admin')) siacNotFound_();
    return { actor: actor('coordinator') };
  }
  if (action === 'list') return {};
  if (action === 'createReport') {
    const id = siacLabel_(payload.programId, 'el programa');
    if (!state.programs.has(id) || !siacGmailGrant_(principal, 'coordination', id)) siacNotFound_();
    const previous = state.reportRequests.get(siacReportRequestKey_(principal.journalActorKey, siacUuid_(payload.requestId)));
    if (previous && previous.programId !== id) siacNotFound_();
    return { actor: actor('coordinator') };
  }
  const entry = siacReport_(state, payload);
  const { programId, id: reportId } = entry.report;
  if (!state.programs.has(programId) || (payload.programId !== undefined && payload.programId !== programId)) siacNotFound_();
  if (['workflowGet', 'getReport', 'workflowReadEdition', 'evidenceList', 'evidenceDownload'].includes(action)) {
    return siacGmailReportView_(entry, principal, payload);
  }
  const coordinator = siacGmailForReport_(entry, principal, 'coordination');
  const wf = entry.workflow;
  let domainPayload = { ...payload, reportId };
  delete domainPayload.programId;
  if (action === 'workflowActivate') {
    if (!coordinator) siacNotFound_();
    const reviewer = siacGmailEligibleReviewers_(entry, registry).find(p => p.id === payload.reviewerId);
    if (!reviewer) siacNotFound_();
    delete domainPayload.reviewerId;
    domainPayload.reviewerEmail = reviewer.journalActorKey;
    const historical = actor('coordinator');
    return { entry, actor: historical, domainPayload,
      roster: siacGmailRoster_(entry, registry, historical, { reviewer, authors: siacGmailAttachAuthors_(entry) }) };
  }
  if (!wf) siacNotFound_();
  const edition = siacWorkflowEdition_(wf, payload.editionId);
  if (action === 'exportDocument') {
    const scope = coordinator && siacGmailReadScope_(entry, principal, edition, true);
    if (!scope) siacNotFound_();
    return scope;
  }
  const section = payload.sectionId === undefined ? undefined : entry.sections.get(siacLabel_(payload.sectionId, 'la sección'));
  if (payload.sectionId !== undefined && !section) siacNotFound_();
  let role, rosterOptions = {};
  switch (action) {
    case 'workflowAssign': case 'assignSection': {
      if (!coordinator || !section) siacNotFound_();
      const candidates = siacGmailAssignedCandidates_(entry, registry, section);
      const resolve = id => candidates.find(p => p.id === id)?.journalActorKey ?? siacNotFound_();
      if (action === 'assignSection') domainPayload.assignee = resolve(payload.assignee);
      else {
        if (!Array.isArray(payload.assignees) || payload.assignees.length > 32) siacInput_('los responsables');
        domainPayload.assignees = Array.from(payload.assignees, resolve);
      }
      role = 'coordinator'; rosterOptions = { section };
      break;
    }
    case 'saveContent': case 'saveMaterials':
      if (!siacGmailAuthor_(entry, principal, section)) siacNotFound_();
      role = 'contributor';
      break;
    case 'workflowTransition':
      role = siacGmailTransitionRole_(entry, principal, edition, payload.transition);
      if (!role) siacNotFound_();
      if (payload.transition === 'submit') {
        rosterOptions = siacGmailSubmitRoster_(entry, registry, actor(role), payload);
      }
      break;
    case 'evidenceOperationStatus': {
      const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
      const revision = siacWorkflowRevision_(payload.expectedRevision);
      const op = wf.operations.get(siacWorkflowOperationKey_(actor('contributor'), { operationId }));
      if (op?.action !== 'evidenceBlob' || op.command.editionId !== edition.editionId ||
          op.command.expectedRevision !== revision) siacNotFound_();
      siacGmailEvidenceWrite_(entry, principal, 'evidenceBlob', op.command.input, coordinator);
      role = coordinator ? 'coordinator' : 'contributor';
      break;
    }
    case 'evidenceLink': case 'evidenceBlob': case 'evidenceAttach': {
      const destinations = siacGmailEvidenceWrite_(entry, principal, action, payload, coordinator);
      const responsible = payload.metadata?.responsible;
      if (responsible !== undefined) {
        const p = registry.principals.get(responsible);
        if (!siacGmailEvidenceResponsible_(entry, p, destinations)) siacNotFound_();
        domainPayload.metadata = { ...payload.metadata, responsible: p.journalActorKey };
      }
      role = coordinator ? 'coordinator' : 'contributor';
      rosterOptions = { destinations };
      break;
    }
    default: siacNotFound_();
  }
  const historical = actor(role);
  return { entry, edition, actor: historical, domainPayload,
    roster: siacGmailRoster_(entry, registry, historical, rosterOptions) };
}
