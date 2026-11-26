function siac42HierarchyId_(id) {
  return typeof id === 'string' && id.length > 0 && id.trim() === id;
}

function siac42HierarchyReport_(entry, programId, reportId) {
  const report = entry?.report;
  return siac42HierarchyId_(report?.programId) && siac42HierarchyId_(report.id) &&
    (programId === undefined || programId === report.programId) &&
    (reportId === undefined || reportId === report.id) ? report : null;
}

// Validate all edges through the explicit null root before considering any grant.
// A match found early cannot authorize a broken or cyclic branch.
function siac42HierarchyPath_(report, sections, sectionId) {
  if (!report || !(sections instanceof Map)) return null;
  const path = new Map();
  for (let id = sectionId; ; ) {
    if (!siac42HierarchyId_(id) || path.has(id)) return null;
    const section = sections.get(id);
    if (section?.id !== id || !Object.prototype.hasOwnProperty.call(section, 'parentId') ||
        (section.programId !== undefined && section.programId !== report.programId) ||
        (section.reportId !== undefined && section.reportId !== report.id)) return null;
    path.set(id, section);
    if (section.parentId === null) return path;
    id = section.parentId;
  }
}

function siac42HierarchyGrants_(report, principal, role) {
  if (!report || principal?.active !== true || !Array.isArray(principal.grants)) return [];
  return principal.grants.filter(grant => grant?.role === role && grant.programId === report.programId &&
    (grant.reportId === undefined || grant.reportId === report.id));
}

function siac42HierarchyGrantedPath_(report, grants, path) {
  return Boolean(path && grants.some(grant => grant.reportId === report.id && path.has(grant.sectionId)));
}

function siac42HierarchyAssignedPath_(path, actorKey) {
  if (!path || typeof actorKey !== 'string' || !actorKey) return false;
  for (const section of path.values()) {
    const assignees = section.assignees ?? [section.assignee];
    if (Array.isArray(assignees) && assignees.includes(actorKey)) return true;
  }
  return false;
}

// Live grant-only check for assignee candidates; not authorization to edit/read.
function siac42HierarchyAuthorGrant_(entry, principal, sectionId) {
  const report = siac42HierarchyReport_(entry);
  const grants = siac42HierarchyGrants_(report, principal, 'author');
  return siac42HierarchyGrantedPath_(report, grants, siac42HierarchyPath_(report, entry?.sections, sectionId));
}

// Assignment-only for the domain/replay. The Gmail boundary must ALSO check the
// active registry grant for new commands. Do not persist derived assignments.
function siac42HierarchyAssigned_(entry, actorKey, sectionId) {
  const report = siac42HierarchyReport_(entry);
  return siac42HierarchyAssignedPath_(siac42HierarchyPath_(report, entry?.sections, sectionId), actorKey);
}

// Live author entitlement for a section ID; the caller enforces action/state.
function siac42HierarchyAuthor_(entry, principal, sectionId) {
  const report = siac42HierarchyReport_(entry);
  const grants = siac42HierarchyGrants_(report, principal, 'author');
  const path = siac42HierarchyPath_(report, entry?.sections, sectionId);
  return siac42HierarchyGrantedPath_(report, grants, path) &&
    siac42HierarchyAssignedPath_(path, principal.journalActorKey);
}

function siac42HierarchyFullRole_(entry, report, principal, edition, frozen, fullRole) {
  switch (fullRole) {
    case 'coordination': break;
    case 'reviewer':
      if (!frozen || entry.workflow.reviewerEmail !== principal.journalActorKey) return null;
      break;
    case 'approver':
      if (!frozen || !['Validado', 'Aprobado', 'Consolidado'].includes(edition.state)) return null;
      break;
    case 'reader':
      if (!frozen || !['Aprobado', 'Consolidado'].includes(edition.state)) return null;
      break;
    default: return null;
  }
  return siac42HierarchyGrants_(report, principal, fullRole).some(grant =>
    grant.sectionId === undefined && (fullRole !== 'reviewer' || grant.reportId === report.id)) ? fullRole : null;
}

// Server-only scope port. Supply a canonical replay entry/edition and the fresh
// principal. The caller resolves state/program membership and fullRole using
// Gmail policy (including separation of duties); never take fullRole from RPC.
// The optional requestedSectionId must be passed here, not applied after export.
function siac42HierarchyScope_(entry, principal, edition, {
  frozen = false, fullRole = null, requestedSectionId, programId, reportId,
} = {}) {
  const report = siac42HierarchyReport_(entry, programId, reportId);
  if (!report || principal?.active !== true || !siac42HierarchyId_(principal.journalActorKey) ||
      !(entry.sections instanceof Map)) return null;
  const workflow = entry.workflow;
  if (edition != null) {
    if (!siac42HierarchyId_(edition.editionId) || !(workflow?.editions instanceof Map) ||
        workflow.editions.get(edition.editionId) !== edition || (!frozen && workflow.editionId !== edition.editionId)) {
      return null;
    }
  } else if (frozen || workflow) {
    return null;
  }
  const source = frozen ? edition.snapshot : entry;
  if (!(source?.sections instanceof Map)) return null;

  const authorizedRole = siac42HierarchyFullRole_(entry, report, principal, edition, frozen, fullRole);
  const liveAuthor = !frozen && ['Borrador', 'Devuelto'].includes(edition?.state);
  const authorGrants = frozen || liveAuthor ? siac42HierarchyGrants_(report, principal, 'author') : [];
  const readerGrants = frozen && ['Aprobado', 'Consolidado'].includes(edition.state) ?
    siac42HierarchyGrants_(report, principal, 'reader').filter(grant => grant.reportId === report.id) : [];
  const isAuthor = path => siac42HierarchyGrantedPath_(report, authorGrants, path) &&
    siac42HierarchyAssignedPath_(path, principal.journalActorKey);
  const sectionIds = new Set(), binarySectionIds = new Set();
  const candidates = requestedSectionId === undefined ? source.sections.keys() : [requestedSectionId];
  for (const id of candidates) {
    const path = siac42HierarchyPath_(report, source.sections, id);
    if (!path) continue;
    if (authorizedRole) {
      sectionIds.add(id);
      binarySectionIds.add(id);
      continue;
    }
    const livePath = frozen ? siac42HierarchyPath_(report, entry.sections, id) : path;
    const author = isAuthor(path) && (!frozen || isAuthor(livePath));
    const reader = livePath && readerGrants.some(grant => grant.sectionId === id);
    if (author || reader) sectionIds.add(id);
    if (author) binarySectionIds.add(id);
  }
  if (!sectionIds.size) return null;

  const integralRole = requestedSectionId === undefined && sectionIds.size === source.sections.size ? authorizedRole : null;
  return {
    entry, edition, source, frozen, fullRole: integralRole, requestedSectionId,
    sectionIds, binarySectionIds,
    allowsTable(sourceId, anchorId = sourceId) { return sectionIds.has(sourceId) && sectionIds.has(anchorId); },
    allowsAnnex(sectionId, binary = false) { return (binary ? binarySectionIds : sectionIds).has(sectionId); },
    // Still subject to the export feature flag and workflow/export gates.
    canExport: frozen && integralRole === 'coordination',
  };
}

// Apply only on the catalog passed to NEW report creation/selection. The
// journal's pinned nodes and existing/frozen views must bypass this helper.
function siac42CatalogRenameFactor9_(catalog, newTitle) {
  if (!Array.isArray(catalog) || typeof newTitle !== 'string' || !newTitle.trim()) return catalog;
  const title = newTitle.trim();
  return catalog.map(macro => {
    if (!siac42HierarchyId_(macro?.id) || !Array.isArray(macro.nodes)) return macro;
    const factors = macro.nodes.filter(node => node?.kind === 'factor' &&
      siac42HierarchyId_(node.id) && typeof node.title === 'string');
    // Verified in src/Catalog.gs. This identity does not imply any synthetic node.
    const known = macro.id === 'alta-2025' ? factors.filter(node => node.id === 'p5035') : [];
    const matches = known.length ? known : factors.filter(node =>
      /^\s*(?:\d+(?:\.\d+)+\.?\s+)?factor\s+9(?:\s*$|\s*[.:\-–—](?:\s|$))/i.test(node.title));
    if (matches.length !== 1) return macro;
    const [factor] = matches;
    if (factor.title === title || macro.nodes.filter(node => node?.id === factor.id).length !== 1) return macro;
    return { ...macro, nodes: macro.nodes.map(node => node === factor ? { ...node, title } : node) };
  });
}
