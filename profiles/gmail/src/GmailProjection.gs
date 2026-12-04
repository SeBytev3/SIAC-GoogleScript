function siacGmailPrivateIdentifiers_(config) {
  return [config.spreadsheetId, config.journalId, config.evidenceFolderId, config.docsFolderId, config.secret];
}

function siacGmailText_(config) {
  // Browser projections never include structured custody fields. Also omit
  // private addresses and known custody identifiers if pasted into text.
  return siacGoogleEditionRedactor_({}, siacGmailPrivateIdentifiers_(config), []);
}

function siacGmailProgramDto_(program, text) {
  return { id: program.id, name: text(program.name),
    ...(program.code === undefined ? {} : { code: text(program.code) }),
    ...(program.campus === undefined ? {} : { campus: text(program.campus) }) };
}

function siacGmailReportDto_(entry, text) {
  const { id, programId, title, period, macrostructureId, reportYear } = entry.report;
  return { id, programId, title: text(title), period: text(period), macrostructureId,
    macrostructureTitle: text(entry.macrostructureTitle), reportYear: reportYear ?? null };
}

function siacGmailPersonDto_(principal) {
  return { id: principal.id, email: principal.email };
}

function siacGmailList_(state, principal, config) {
  const text = siacGmailText_(config);
  const admin = siacGmailGrant_(principal, 'admin');
  const reports = [];
  for (const entry of state.reports.values()) {
    let view;
    try { view = siacGmailReportView_(entry, principal); }
    catch (error) { if (error instanceof SiacError_ && error.code === 'NOT_FOUND') continue; throw error; }
    reports.push({ ...siacGmailReportDto_(entry, text), scope: siacGmailViewRef_(view) });
  }
  const visible = new Set(reports.map(report => report.programId));
  const programs = [];
  for (const program of state.programs.values()) {
    const canCreateReport = siacGmailGrant_(principal, 'coordination', program.id);
    if (admin || canCreateReport || visible.has(program.id)) {
      programs.push({ ...siacGmailProgramDto_(program, text), canCreateReport });
    }
  }
  return {
    actor: { principalId: principal.id },
    capabilities: { version: 1, mode: 'gmail', registry: admin, createProgram: admin, hasExportFeature: config.docsExport === true,
      maxUploadBytes: SIAC_WORKSPACE_MAX_UPLOAD_BYTES_, maxDownloadBytes: SIAC_WORKSPACE_MAX_DOWNLOAD_BYTES_,
      maxExportBytes: SIAC_WORKSPACE_MAX_EXPORT_BYTES_, uploadMimeTypes: [...SIAC_WORKSPACE_EVIDENCE_EXTENSIONS_.keys()] },
    reports, programs,
    macrostructures: programs.some(program => program.canCreateReport) ? siacCatalog_().map(template =>
      ({ id: template.id, title: text(template.title), year: template.year, sectionCount: template.nodes.length })) : [],
  };
}

function siacGmailViewRef_(scope) {
  return { source: scope.frozen ? 'frozen' : 'live', editionId: scope.edition?.editionId ?? null,
    state: scope.edition?.state ?? null,
    full: scope.fullRole !== null, sectionIds: [...scope.sectionIds] };
}

function siacGmailScopes_(scope, p, registry, config) {
  const { entry, edition } = scope;
  const wf = entry.workflow;
  const current = wf && siacWorkflowCurrent_(wf);
  const editable = edition === current && edition && !scope.frozen && siacWorkflowEditable_(edition);
  const canAssign = Boolean(editable && scope.fullRole === 'coordination');
  const writable = editable ? [...scope.sectionIds].filter(id => siacGmailAuthor_(entry, p, entry.sections.get(id))) : [];
  const evidenceWritable = canAssign ? [...scope.sectionIds] : writable;
  const transitions = [];
  if (edition && edition === current && scope.fullRole !== null) {
    for (const [transition, [from]] of Object.entries(SIAC_WORKFLOW_STATES_)) {
      if (!from.includes(edition.state)) continue;
      const role = siacGmailTransitionRole_(entry, p, edition, transition);
      if (!role) continue;
      const actor = { email: p.journalActorKey, role };
      try {
        const options = transition === 'submit' ? siacGmailSubmitRoster_(entry, registry, actor) : {};
        siacWorkflowCheckTransition_(entry, edition, { transition }, actor, {
          roster: siacGmailRoster_(entry, registry, actor, options),
          getLayout: () => siacReportLayout_(entry, siacGmailLayouts_),
        });
        transitions.push(transition);
      } catch (error) { if (!(error instanceof SiacError_)) throw error; }
    }
  }
  const canExport = scope.fullRole === 'coordination' && scope.frozen && config.docsExport === true;
  return { canAssign, canExport, transitions, writableSectionIds: writable, evidenceWritableSectionIds: evidenceWritable,
    ...(canAssign || writable.length || evidenceWritable.length || transitions.length ? { revision: wf.revision } : {}) };
}

function siacGmailWorkflowDto_(scope, principal, registry, config,
  capabilities = siacGmailScopes_(scope, principal, registry, config)) {
  const { entry } = scope;
  const { workflow } = entry;
  const coord = scope.fullRole === 'coordination';
  const text = siacGmailText_(config);
  const people = [...registry.principals.values()];
  const designated = workflow && coord && people.find(p => p.journalActorKey === workflow.reviewerEmail);
  let reviewerCandidates = [];
  if (!workflow && coord && config.workflowPolicy?.separateDuties === true) {
    reviewerCandidates = siacGmailEligibleReviewers_(entry, registry).filter(p => people.some(candidate =>
      candidate.id !== p.id && siacGmailForReport_(entry, candidate, 'approver'))).map(siacGmailPersonDto_);
  }
  const editions = [];
  for (const edition of workflow?.editions.values() ?? []) {
    const candidate = siacGmailReadScope_(entry, principal, edition, true);
    if (!candidate || (scope.requestedSectionId !== undefined && !candidate.sectionIds.has(scope.requestedSectionId))) continue;
    const decisions = candidate.fullRole && coord ? edition.decisions.map(decision => ({
      transition: decision.transition, at: decision.at,
      ...(decision.observation === undefined ? {} : { observation: text(decision.observation) }),
    })) : [];
    editions.push({ editionId: edition.editionId, state: edition.state, submittedAt: edition.submittedAt, decisions,
      canExport: coord && config.docsExport === true });
  }
  return { active: Boolean(workflow), reportId: entry.report.id, ...siacGmailViewRef_(scope),
    ...capabilities, canActivate: reviewerCandidates.length > 0, reviewerCandidates, editions,
    ...(designated ? { reviewer: siacGmailPersonDto_(designated) } : {}) };
}

function siacGmailEvidenceDtos_(scope, text, query) {
  const { source, sectionIds, frozen } = scope;
  const result = [];
  const items = frozen ? source.evidence : source.workflow?.evidence;
  for (const [evidenceId, item] of items ?? []) {
    const authorized = [...(frozen ? item : item.heads)].filter(([id]) => sectionIds.has(id));
    for (const [version, ids] of siacEvidenceBoundVersions_(authorized)) {
      const title = text(version.title);
      const metadata = {};
      for (const key of ['code', 'description', 'date', 'origin', 'validUntil']) {
        if (version.metadata?.[key] !== undefined) metadata[key] = text(version.metadata[key]);
      }
      if (query && ![title, ...Object.values(metadata)].some(value => value.toLowerCase().includes(query))) continue;
      const uri = version.kind === 'link' ? text(version.url) : null;
      result.push({ evidenceId, versionId: version.versionId, kind: version.kind, sectionIds: ids, title,
        metadata, createdAt: version.createdAt,
        ...(version.kind === 'blob' ? { mimeType: version.mimeType, byteLength: version.byteLength,
          canDownload: ids.some(id => scope.binarySectionIds.has(id)) } :
          (uri === version.url ? { url: uri } : {})) });
    }
  }
  return result;
}

function siacGmailMaterialReferenceDto_(reference, text) {
  const uri = reference.url === undefined ? undefined : text(reference.url);
  return { title: text(reference.title), ...(uri !== undefined && uri === reference.url ? { url: uri } : {}) };
}

function siacGmailReportViewDto_(scope, principal, registry, config, bundle = {}) {
  const { source, sectionIds, frozen, entry } = scope;
  const text = siacGmailText_(config);
  const layout = frozen ? source.documentLayout :
    (entry.documentLayout ?? siacVersionLayout_(siacGmailLayouts_(), entry.report.macrostructureId));
  const permitted = new Map();
  const tablesAt = new Map();
  for (const id of sectionIds) {
    const section = source.sections.get(id);
    const saved = new Map((section.tables ?? []).map(table => [table.templateId, table.rows]));
    const tables = [];
    for (const template of layout?.[id]?.tables ?? []) {
      const anchorId = template.anchorId ?? id;
      if (!sectionIds.has(anchorId)) continue;
      const table = { id: template.id, title: text(template.title), headers: template.headers.map(text), anchorId };
      const rows = saved.get(table.id)?.map(row => row.map(text));
      tables.push({ table, rows });
      if (!tablesAt.has(anchorId)) tablesAt.set(anchorId, []);
      tablesAt.get(anchorId).push({ ...table, sourceSectionId: id, rows: rows ?? [] });
    }
    permitted.set(id, tables);
  }
  const annexesAt = new Map();
  for (const annex of bundle.evidence ?? siacGmailEvidenceDtos_(scope, text)) {
    const { sectionIds: bindings, ...annexDto } = annex;
    for (const id of bindings) {
      if (!annexesAt.has(id)) annexesAt.set(id, []);
      annexesAt.get(id).push({ ...annexDto, ...(annex.kind === 'blob' ?
        { canDownload: scope.binarySectionIds.has(id) } : {}) });
    }
  }
  const capabilities = bundle.capabilities ?? siacGmailScopes_(scope, principal, registry, config);
  const writers = new Set(capabilities.writableSectionIds);
  const positions = siacSectionDisplay_(source.sections);
  const sectionHeading = section => text(siacDocumentHeading_(section.title,
    layout?.[section.id]?.number ?? (/^\s*\d+(?:\.\d+)*(?:[.)]|\s)/.test(section.title) ? '' : positions.get(section.id)?.number)));
  const placements = [...source.sections.values()].filter(section => sectionIds.has(section.id));
  const sections = placements.map(section => {
    const { id, title, kind, parentId, content, guidance, dueDate, revision } = section;
    const templates = permitted.get(id);
    const references = (section.references ?? []).map(reference => siacGmailMaterialReferenceDto_(reference, text));
    const mayEdit = writers.has(id);
    // A single-section view may omit other writable anchors. Require the
    // full *authorized* report view for the replacement-style materials form.
    const canEditMaterials = mayEdit && scope.requestedSectionId === undefined;
    const assignable = capabilities.canAssign ? siacGmailAssignedCandidates_(entry, registry, section) : [];
    const actualAssignees = capabilities.canAssign ? [...registry.principals.values()].filter(p =>
      siacWorkflowAssignees_(section).includes(p.journalActorKey)).map(siacGmailPersonDto_) : [];
    return { id, title: text(title), heading: sectionHeading(section), kind: text(kind), parentId: sectionIds.has(parentId) ? parentId : null,
      content: text(content), dueDate, ...(guidance === undefined ? {} : { guidance: text(guidance) }),
      canEdit: mayEdit, canEditMaterials, ...(mayEdit || capabilities.canAssign ? { revision } : {}),
      ...(capabilities.canAssign ? { assignees: actualAssignees, assigneeCandidates: assignable.map(siacGmailPersonDto_) } : {}),
      tableTemplates: templates.map(({ table }) => ({ ...table, canEdit: canEditMaterials && writers.has(table.anchorId) })),
      savedTables: templates.flatMap(({ table, rows }) => rows ? [{ templateId: table.id, rows }] : []),
      tables: tablesAt.get(id) ?? [], references, annexes: annexesAt.get(id) ?? [] };
  });
  return { report: siacGmailReportDto_(entry, text), ...siacGmailViewRef_(scope), capabilities, sections };
}

function siacGmailRegistryDto_(view) {
  return { principals: [...view.principals.values()].map(p => ({
    ...siacGmailPersonDto_(p), status: p.status, grants: p.grants.map(grant =>
      siacWorkspaceProjectKeys_(grant, ['role', 'programId', 'reportId', 'sectionId'])),
    ...(p.status === 'pending' && p.observation ? { pendingSub: p.observation.sub } : {}),
  })) };
}
