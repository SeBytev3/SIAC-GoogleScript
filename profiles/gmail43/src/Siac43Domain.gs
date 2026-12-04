// SIAC 4.3 Domain, User Administration, Personalized Workspace, Matrix Assignment & Review Workflow.
// Compatible with Google Apps Script V8 / ES2020 subset (gas-syntax-guard.cjs).

const SIAC43_SECTION_STATUSES_ = Object.freeze([
  'pendiente',
  'en_elaboracion',
  'en_revision',
  'aprobado',
  'requiere_ajustes',
]);

const SIAC43_SECTION_WEIGHTS_ = Object.freeze({
  pendiente: 0,
  en_elaboracion: 0.4,
  requiere_ajustes: 0.4,
  en_revision: 0.75,
  aprobado: 1,
});

const SIAC43_MATRIX_ACTION_FIELDS_ = new Map([
  ['siac43UsersList', ['query']],
  ['siac43UserInvite', ['requestId', 'email', 'fullName', 'areaId', 'grants']],
  ['siac43UserUpdate', ['requestId', 'principalId', 'fullName', 'areaId', 'grants']],
  ['siac43UserToggle', ['requestId', 'principalId', 'action']],
  ['siac43UserAudit', ['principalId']],
  ['siac43OwnerTransferPropose', ['requestId', 'toPrincipalId', 'priorAdminMode']],
  ['siac43OwnerTransferCancel', ['requestId', 'reason']],
  ['siac43OwnerTransferAccept', ['requestId', 'confirmTransfer']],
  ['siac43NotificationsList', []],
  ['siac43NotifyAck', ['dedupeKey']],
  ['siac43NotifyMarkAll', ['watermarkAt']],
  ['siac43MyWorkspace', ['includeBundle']],
  ['siac43AssignMatrix', ['reportId', 'editionId', 'expectedRevision', 'operationId', 'assignments', 'programId']],
  ['siac43SectionDecision', ['reportId', 'editionId', 'expectedRevision', 'operationId', 'sectionId', 'status', 'observation', 'programId', 'content', 'contentRevision']],
  ['siac43SyncMatrixToReport', ['reportId', 'editionId', 'expectedRevision', 'operationId', 'matrixFactorId', 'targetSectionId', 'aspectEntries', 'mode', 'programId']],
  ['siac43ModelGet', []],
  ['siac43ModelMutate', [
    'operationId', 'expectedModelRevision', 'targetLayer', 'mutationAction',
    'macrostructureId', 'parentId', 'nodeId', 'title', 'guidance', 'defaultAreaIds', 'defaultAssigneeKeys', 'orderedNodeIds', 'active',
    'characteristicCode', 'aspectCode', 'text', 'leadAreas', 'supportAreas', 'recommendationIds', 'suggestedAssignees', 'orderedAspectCodes',
  ]],
  ['siac43ModelReconcile', ['operationId', 'expectedModelRevision', 'targetLayer', 'targetId', 'macrostructureId', 'decision', 'merged']],
  ['siac43ModelPropagateDrafts', ['operationId', 'expectedModelRevision', 'macrostructureId', 'reportIds']],
  ['siac43CreateProgram', ['operationId', 'name', 'levelId', 'facultyId', 'code', 'campus', 'snies', 'confirmSimilar', 'justification']],
  ['siac43CheckProgramName', ['name', 'snies']],
  ['siac43ReconcileCatalog', ['operationId', 'programAliases', 'officialPrograms', 'archiveProgramIds', 'archiveReportIds', 'archiveModelItems', 'restoreOfficialModelItems']],
  ['siac43ProgramApproversSet', ['operationId', 'principalIds']],
  ['siac43ProgramRequestCreate', ['operationId', 'kind', 'programId', 'name', 'levelId', 'facultyId', 'code', 'campus', 'snies', 'confirmSimilar', 'justification', 'reason']],
  ['siac43ProgramRequestDecide', ['operationId', 'requestId', 'decision', 'observation']],
  ['siac43ProgramRequestResubmit', ['operationId', 'requestId', 'name', 'levelId', 'facultyId', 'code', 'campus', 'snies', 'confirmSimilar', 'justification', 'reason']],
  ['siac43ReportArchive', ['operationId', 'reportId', 'action', 'reason']],
]);

function siac43ResolveActor_(actorKey, registry, text) {
  const sanitize = typeof text === 'function' ? text : value => value;
  const raw = typeof actorKey === 'string' ? actorKey.trim() : '';
  if (!raw) {
    return { principalId: null, actorName: 'Administración', actorEmail: '' };
  }
  if (raw === 'editor') {
    return { principalId: null, actorName: 'Custodio del sistema', actorEmail: '' };
  }
  if (raw === 'oidc') {
    return { principalId: null, actorName: 'Google OIDC', actorEmail: '' };
  }
  if (raw === 'system' || raw === 'sistema') {
    return { principalId: null, actorName: 'Sistema', actorEmail: '' };
  }
  if (registry && registry.principals instanceof Map) {
    let found = registry.principals.get(raw) || null;
    if (!found) {
      const lower = raw.toLowerCase();
      for (const p of registry.principals.values()) {
        if (p.journalActorKey === raw || p.journalActorKey === lower ||
            (p.email && p.email.toLowerCase() === lower)) {
          found = p;
          break;
        }
      }
    }
    if (found) {
      const actorName = sanitize(found.fullName || found.name || found.email || 'Usuario');
      const actorEmail = found.email ? sanitize(found.email) : '';
      return { principalId: found.id, actorName, actorEmail };
    }
  }
  if (raw.toLowerCase().includes('@actors.siac.invalid')) {
    return { principalId: null, actorName: 'Usuario del sistema', actorEmail: '' };
  }
  if (siacEmail_(raw)) {
    const safe = sanitize(raw);
    return { principalId: null, actorName: safe, actorEmail: safe };
  }
  return { principalId: null, actorName: sanitize(raw), actorEmail: '' };
}

// Identidad histórica para proyección; no verifica actividad ni concede permisos.
function siac43ProgramRef_(state, storedId) {
  const { programs, programAliases } = state ?? {};
  if (typeof storedId !== 'string' || !storedId || !(programs instanceof Map) || !programs.has(storedId)) {
    return null;
  }
  if (programAliases !== undefined && !(programAliases instanceof Map)) return null;
  if (!programAliases?.has(storedId)) return { sealedId: storedId, publicId: storedId };

  const publicId = programAliases.get(storedId);
  if (typeof publicId !== 'string' || !publicId || publicId === storedId ||
      !programs.has(publicId) || programAliases.has(publicId)) {
    return null;
  }
  return { sealedId: storedId, publicId };
}

// La fuente de esta tabla es el diario verificado, no el payload ni el padrón.
function siac43ReportOrigins_(events) {
  const origins = new Map();
  for (const event of events) {
    if (event.v === 1 && event.action === 'createReport') {
      const { id, programId } = event.data.report;
      origins.set(id, programId);
    }
  }
  return origins;
}

function siac43ReportRef_(state, origins, reportId, requestedProgramId) {
  if (!siac42HierarchyId_(reportId) || !(origins instanceof Map)) return null;
  const entry = state.reports.get(reportId);
  const report = siac42HierarchyReport_(entry, undefined, reportId);
  if (!report) return null;
  const ref = siac43ProgramRef_(state, origins.get(reportId));
  if (!ref) return null;
  const { sealedId, publicId } = ref;
  // Solo admitir la materialización del proyector v3 cuando concuerda con el alta y el alias directo.
  if (report.programId !== sealedId && (report.legacyProgramId !== sealedId || report.programId !== publicId)) {
    return null;
  }
  if (requestedProgramId !== undefined && requestedProgramId !== sealedId && requestedProgramId !== publicId) {
    return null;
  }
  return { ...ref, entry };
}

// Coincidencia de ámbitos; el consumidor todavía debe verificar actor, rol, fuente y acción.
function siac43ReportGrantMatches_(ref, grant) {
  if (!ref || !grant) return false;
  const { sealedId, publicId, entry } = ref;
  const { programId, reportId, sectionId } = grant;
  if (reportId === undefined) return programId === sealedId && sectionId === undefined;
  return reportId === entry.report.id && (programId === sealedId || programId === publicId) &&
    (sectionId === undefined || Boolean(siac42HierarchyPath_(entry.report, entry.sections, sectionId)));
}

function siac43ActiveProgramExact_(state, programId) {
  const ref = siac43ProgramRef_(state, programId);
  const program = ref && state.programs.get(ref.sealedId);
  return Boolean(program && program.id === programId && ref.publicId === programId && program.archived !== true);
}

function siac43CanCreateReportForProgram_(state, principal, programId) {
  return siac43ActiveProgramExact_(state, programId) &&
    (siacGmailGrant_(principal, 'admin') || siacGmailGrant_(principal, 'coordination', programId));
}

function siac43PrincipalWithAliases_(state, principal) {
  if (!principal || !state || !(state.programAliases instanceof Map) || !state.programAliases.size) {
    return principal;
  }
  const aliases = state.programAliases;
  const resolveProgramId = id => {
    let cur = id;
    const seen = new Set();
    while (typeof cur === 'string' && aliases.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = aliases.get(cur);
    }
    return cur;
  };
  const mapGrants = grants => {
    if (!Array.isArray(grants)) return grants;
    let changed = false;
    const mapped = grants.map(grant => {
      if (!grant || typeof grant.programId !== 'string') return grant;
      const canonical = resolveProgramId(grant.programId);
      if (canonical === grant.programId) return grant;
      changed = true;
      return { ...grant, programId: canonical };
    });
    return changed ? mapped : grants;
  };
  const nextGrants = mapGrants(principal.grants);
  const nextIntended = mapGrants(principal.intendedGrants);
  if (nextGrants === principal.grants && nextIntended === principal.intendedGrants) {
    return principal;
  }
  return {
    ...principal,
    grants: nextGrants,
    ...(nextIntended !== undefined ? { intendedGrants: nextIntended } : {}),
  };
}

function siac43RegistryWithAliases_(state, registry) {
  if (!registry || !state || !(state.programAliases instanceof Map) || !state.programAliases.size) {
    return registry;
  }
  const nextPrincipals = new Map();
  for (const [id, p] of registry.principals.entries()) {
    nextPrincipals.set(id, siac43PrincipalWithAliases_(state, p));
  }
  return { ...registry, principals: nextPrincipals };
}

function siac43AssignmentSource_(entry, sectionId) {
  const path = siac42HierarchyPath_(entry.report, entry.sections, sectionId);
  for (const section of path?.values() ?? []) {
    if (siacWorkflowAssignees_(section).length) return section;
  }
  return null;
}

function siac43EffectiveSectionDeadline_(entry, sectionId, today, assignment = siac43AssignmentSource_(entry, sectionId)) {
  return assignment?.dueDate ? { sectionId: assignment.id, overdue: assignment.dueDate < today } : null;
}

function siac43RequireOpenDeadline_(entry, sectionId, today = siac43BogotaDate_()) {
  if (siac43EffectiveSectionDeadline_(entry, sectionId, today)?.overdue) {
    siacFail_('CONFLICT', 'El plazo de la sección venció. Solicite una ampliación para volver a editar.');
  }
}

function siac43RequireSectionWritable_(entry, sectionId) {
  const status = entry?.workflow?.sectionStatuses?.get(sectionId)?.status;
  if (status === 'en_revision' || status === 'aprobado') {
    siacFail_('CONFLICT', 'La sección está en revisión o aprobada y no admite edición hasta ser devuelta.');
  }
}

function siac43UserName_(value) {
  return siac42PlanningName_(value);
}

function siac43AreaSet_() {
  return new Set(siac43MatrixData_().areas.map(area => area.code));
}

function siac43ValidAreaId_(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || !siac43AreaSet_().has(value)) siacGmailDeny_();
  return value;
}

function siac43StripProgramStopwords_(key) {
  if (typeof key !== 'string') return '';
  return key.replace(/\b(?:de|en|del|la|el|los|las|para|y|a)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function siac43ProgramDistance_(a, b) {
  const s = typeof a === 'string' ? a : '';
  const t = typeof b === 'string' ? b : '';
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = new Array(m + 1);
  for (let i = 0; i <= m; i++) {
    dp[i] = new Array(n + 1);
    dp[i][0] = i;
  }
  for (let j = 0; j <= n; j++) {
    dp[0][j] = j;
  }
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        const trans = dp[i - 2][j - 2] + cost;
        if (trans < val) val = trans;
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

function siac43SniesValue_(raw, optional = true) {
  if (raw === undefined) {
    if (optional) return undefined;
    siacInput_('el código SNIES');
  }
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f\u2028\u2029]/.test(raw)) {
    siacInput_('el código SNIES');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (optional) return undefined;
    siacInput_('el código SNIES');
  }
  if (!/^\d{4,12}$/.test(trimmed)) {
    siacInput_('el código SNIES');
  }
  return trimmed;
}

function siac43Sha256Hex_(value) {
  if (typeof siac43CatalogDigest_ === 'function') return siac43CatalogDigest_(value);
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value), Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] & 255).toString(16).padStart(2, '0');
  }
  return hex;
}

function siac43FindSimilarPrograms_(state, rawName, rawSnies, excludeProgramId = null) {
  const taxonomy = siac43Taxonomy_();
  const levelMap = new Map(taxonomy.levels.map(l => [l.id, l.name]));
  const facultyMap = new Map(taxonomy.faculties.map(f => [f.id, f.name]));
  const byId = new Map();

  for (const official of taxonomy.programs) {
    byId.set(official.id, {
      id: official.id,
      name: official.name,
      normalizedKey: official.normalizedKey || siac43NormalizeProgramKey_(official.name),
      levelId: official.levelId || '',
      levelName: official.levelName || '',
      facultyId: official.facultyId || '',
      facultyName: official.facultyName || '',
      snies: '',
    });
  }
  if (state && state.programs) {
    for (const stored of state.programs.values()) {
      if (stored.archived === true) {
        byId.delete(stored.id);
        continue;
      }
      const existing = byId.get(stored.id);
      if (existing) {
        if (stored.name) {
          existing.name = stored.name;
          existing.normalizedKey = stored.normalizedKey || siac43NormalizeProgramKey_(stored.name);
        }
        if (stored.levelId) {
          existing.levelId = stored.levelId;
          existing.levelName = stored.levelName || (levelMap.get(stored.levelId) || existing.levelName);
        }
        if (stored.facultyId) {
          existing.facultyId = stored.facultyId;
          existing.facultyName = stored.facultyName || (facultyMap.get(stored.facultyId) || existing.facultyName);
        }
        if (stored.snies !== undefined) existing.snies = stored.snies || '';
      } else {
        const levelId = stored.levelId || '';
        const facultyId = stored.facultyId || '';
        byId.set(stored.id, {
          id: stored.id,
          name: stored.name,
          normalizedKey: stored.normalizedKey || siac43NormalizeProgramKey_(stored.name),
          levelId,
          levelName: stored.levelName || (levelId ? (levelMap.get(levelId) || '') : ''),
          facultyId,
          facultyName: stored.facultyName || (facultyId ? (facultyMap.get(facultyId) || '') : ''),
          snies: stored.snies || '',
        });
      }
    }
  }
  if (excludeProgramId) byId.delete(excludeProgramId);

  const key = siac43NormalizeProgramKey_(typeof rawName === 'string' ? rawName : '');
  const coreKey = key ? siac43StripProgramStopwords_(key) : '';
  const sniesKey = typeof rawSnies === 'string' ? rawSnies.trim() : '';

  let exactMatch = null;
  let sniesMatch = null;
  const similar = [];

  for (const cand of byId.values()) {
    const dto = {
      id: cand.id,
      name: cand.name,
      levelId: cand.levelId,
      levelName: cand.levelName,
      facultyId: cand.facultyId,
      facultyName: cand.facultyName,
    };
    if (sniesKey && cand.snies && cand.snies === sniesKey && !sniesMatch) {
      sniesMatch = dto;
    }
    const candKey = cand.normalizedKey || siac43NormalizeProgramKey_(cand.name);
    if (!key || !candKey) continue;
    if (candKey === key) {
      if (!exactMatch) exactMatch = dto;
      continue;
    }
    const dist = siac43ProgramDistance_(key, candKey);
    const maxLen = Math.max(key.length, candKey.length);
    const sim = maxLen ? (1 - dist / maxLen) : 0;
    const candCore = siac43StripProgramStopwords_(candKey);
    const coreDist = coreKey && candCore ? siac43ProgramDistance_(coreKey, candCore) : dist;
    const coreMaxLen = Math.max(coreKey.length, candCore.length);
    const coreSim = coreMaxLen ? (1 - coreDist / coreMaxLen) : 0;
    const isSimilar = (coreKey && candCore && coreKey === candCore) ||
      sim >= 0.82 ||
      (coreSim >= 0.85 && coreMaxLen >= 10);
    if (isSimilar) {
      similar.push({ dto, score: Math.max(sim, coreSim), dist });
    }
  }

  similar.sort((a, b) => (b.score - a.score) || (a.dist - b.dist) || a.dto.name.localeCompare(b.dto.name, 'es'));

  return {
    normalizedKey: key,
    exactMatch,
    sniesMatch,
    similarMatches: similar.map(item => item.dto),
  };
}

function siac43ValidateNewProgram_(state, rawName, options) {
  const name = siacLabel_(rawName, 'el nombre', 180);
  const key = siac43NormalizeProgramKey_(name);
  if (!key) siacInput_('el nombre');

  const excludeProgramId = options && options.excludeProgramId ? options.excludeProgramId : null;
  const snies = options && options.snies !== undefined ? siac43SniesValue_(options.snies, true) : undefined;
  const found = siac43FindSimilarPrograms_(state, name, snies, excludeProgramId);

  if (found.exactMatch) {
    siacFail_('CONFLICT', `Ya existe un programa equivalente (${found.exactMatch.name}).`);
  }
  if (found.sniesMatch) {
    siacFail_('CONFLICT', `Ya existe un programa registrado con ese código SNIES (${found.sniesMatch.name}).`);
  }
  if (options && options.code && options.campus && state && state.programs) {
    const codeLow = options.code.toLowerCase();
    const campusLow = options.campus.toLowerCase();
    for (const prog of state.programs.values()) {
      if (prog.archived === true || (excludeProgramId && prog.id === excludeProgramId)) continue;
      if (prog.code && prog.campus &&
          prog.code.toLowerCase() === codeLow && prog.campus.toLowerCase() === campusLow) {
        siacFail_('CONFLICT', 'Ya existe un programa con ese código y campus.');
      }
    }
  }

  if (options && options.confirmSimilar !== undefined && typeof options.confirmSimilar !== 'boolean') {
    siacInput_('la confirmación de similitud');
  }
  const confirmSimilar = Boolean(options && options.confirmSimilar === true);
  let justification;
  if (options && options.justification !== undefined) {
    const rawJust = siacLabel_(options.justification, 'la justificación', 500, !confirmSimilar);
    if (rawJust) justification = rawJust;
  }
  if (confirmSimilar && (!justification || justification.length < 10)) {
    siacInput_('la justificación (mínimo 10 caracteres)');
  }

  if (found.similarMatches.length && !confirmSimilar) {
    const top = found.similarMatches[0];
    siacFail_(
      'CONFLICT',
      `Existe un programa similar en el catálogo (${top.name}). Confirme explícitamente con justificación si se trata de un programa distinto.`
    );
  }

  return {
    name,
    normalizedKey: key,
    ...(justification !== undefined ? { justification } : {}),
  };
}

function siac43CatalogPayload_(text, state, isAdmin = false, options = {}) {
  const sanitize = typeof text === 'function' ? text : value => value;
  const registry = options && options.registry ? options.registry : null;
  const allowedProgramIds = !isAdmin && options && options.allowedProgramIds instanceof Set
    ? options.allowedProgramIds
    : null;
  const coordinationProgramIds = options && options.coordinationProgramIds instanceof Set
    ? options.coordinationProgramIds
    : null;
  const canCreateAnyReport = Boolean(isAdmin || (options && options.canCreateAnyReport));
  const taxonomy = siac43Taxonomy_();
  const levelMap = new Map(taxonomy.levels.map(l => [l.id, l.name]));
  const facultyMap = new Map(taxonomy.faculties.map(f => [f.id, f.name]));
  const rawMatrix = typeof siac43EffectiveMatrix_ === 'function'
    ? siac43EffectiveMatrix_(state, { includeAdminMeta: isAdmin })
    : siac43MatrixData_();
  const matrix = {
    ...rawMatrix,
    ...(rawMatrix.sourceFile === undefined ? {} : { sourceFile: sanitize(rawMatrix.sourceFile) }),
    ...(rawMatrix.discrepancyNote === undefined ? {} : { discrepancyNote: sanitize(rawMatrix.discrepancyNote) }),
    factors: (rawMatrix.factors || []).map(factor => ({
      ...factor,
      name: sanitize(factor.name),
    })),
    characteristics: (rawMatrix.characteristics || []).map(ch => ({
      ...ch,
      name: sanitize(ch.name),
    })),
    recommendations: (rawMatrix.recommendations || []).map(rec => ({
      ...rec,
      summary: sanitize(rec.summary),
    })),
    aspects: (rawMatrix.aspects || []).map(asp => {
      const item = {
        ...asp,
        factorName: sanitize(asp.factorName),
        characteristicName: sanitize(asp.characteristicName),
        text: sanitize(asp.text),
      };
      if (asp.officialText !== undefined && asp.officialText !== null) {
        item.officialText = sanitize(asp.officialText);
      }
      if (!isAdmin) {
        delete item.suggestedAssignees;
        delete item.usageCount;
        delete item.deletable;
        delete item.customized;
        delete item.officialText;
        delete item.createdBy;
        delete item.createdAt;
        delete item.updatedBy;
        delete item.updatedAt;
        delete item.createdByName;
        delete item.createdByEmail;
        delete item.updatedByName;
        delete item.updatedByEmail;
        delete item.archived;
      } else {
        if (item.createdBy !== undefined) {
          const cActor = siac43ResolveActor_(item.createdBy, registry, sanitize);
          item.createdByName = cActor.actorName;
          item.createdByEmail = cActor.actorEmail;
          delete item.createdBy;
        }
        if (item.updatedBy !== undefined) {
          const uActor = siac43ResolveActor_(item.updatedBy, registry, sanitize);
          item.updatedByName = uActor.actorName;
          item.updatedByEmail = uActor.actorEmail;
          delete item.updatedBy;
        }
        if (Array.isArray(item.suggestedAssignees) && typeof siac43SanitizeModelAssigneeKeys_ === 'function') {
          item.suggestedAssignees = siac43SanitizeModelAssigneeKeys_(item.suggestedAssignees, registry, sanitize);
        }
      }
      return item;
    }),
  };
  const alta2025Map = siac43Alta2025Map_();
  const effectiveMacrostructures = typeof siac43EffectiveCatalog_ === 'function'
    ? siac43EffectiveCatalog_(state)
    : siacCatalog_();

  const officialById = new Map();
  const seenIds = new Set();
  const seenKeys = new Set();
  const programs = [];
  const archivedPrograms = [];

  for (const program of taxonomy.programs) {
    officialById.set(program.id, program);
    seenIds.add(program.id);
    const stored = state && state.programs ? state.programs.get(program.id) : null;
    if (stored && stored.archived === true) {
      if (isAdmin) {
        const archActor = siac43ResolveActor_(stored.archivedBy || '', registry, sanitize);
        archivedPrograms.push({
          id: program.id,
          name: sanitize(stored.name || program.name),
          levelId: stored.levelId || program.levelId,
          levelName: sanitize(stored.levelName || program.levelName),
          facultyId: stored.facultyId || program.facultyId,
          facultyName: sanitize(stored.facultyName || program.facultyName),
          origin: 'official',
          archivedAt: stored.archivedAt || null,
          archivedByName: archActor.actorName,
          archivedByEmail: archActor.actorEmail,
          archiveReason: stored.archiveReason ? sanitize(stored.archiveReason) : '',
        });
      }
      continue;
    }
    const effName = stored && stored.name ? stored.name : program.name;
    const safeName = sanitize(effName);
    const normKey = siac43NormalizeProgramKey_(safeName);
    if (normKey && seenKeys.has(normKey)) continue;
    if (normKey) seenKeys.add(normKey);
    if (allowedProgramIds && !allowedProgramIds.has(program.id)) continue;
    const effLevelId = (stored && stored.levelId) || program.levelId;
    const effLevelName = (stored && stored.levelName) || (effLevelId ? (levelMap.get(effLevelId) || '') : '') || program.levelName;
    const effFacultyId = (stored && stored.facultyId) || program.facultyId;
    const effFacultyName = (stored && stored.facultyName) || (effFacultyId ? (facultyMap.get(effFacultyId) || '') : '') || program.facultyName;
    const includeCoordMeta = isAdmin || Boolean(coordinationProgramIds && coordinationProgramIds.has(program.id));
    programs.push({
      id: program.id,
      name: safeName,
      normalizedKey: normKey,
      levelId: effLevelId,
      levelName: sanitize(effLevelName),
      facultyId: effFacultyId,
      facultyName: sanitize(effFacultyName),
      ...(includeCoordMeta && stored?.code ? { code: sanitize(stored.code) } : {}),
      ...(includeCoordMeta && stored?.campus ? { campus: sanitize(stored.campus) } : {}),
      ...(includeCoordMeta && stored?.snies ? { snies: sanitize(stored.snies) } : {}),
      origin: 'official',
    });
  }
  if (state && state.programs) {
    const customCandidates = [...state.programs.values()].filter(stored => !officialById.has(stored.id));
    // Prefer active records with full taxonomy metadata over legacy bare records on key collisions
    customCandidates.sort((a, b) => {
      const aRich = (a.levelId && a.facultyId) ? 0 : 1;
      const bRich = (b.levelId && b.facultyId) ? 0 : 1;
      if (aRich !== bRich) return aRich - bRich;
      return String(a.name || '').localeCompare(String(b.name || ''), 'es');
    });
    const customPrograms = [];
    for (const stored of customCandidates) {
      if (seenIds.has(stored.id)) continue;
      seenIds.add(stored.id);
      const levelId = stored.levelId || '';
      const levelName = stored.levelName || (levelId ? (levelMap.get(levelId) || '') : '');
      const facultyId = stored.facultyId || '';
      const facultyName = stored.facultyName || (facultyId ? (facultyMap.get(facultyId) || '') : '');
      const safeName = sanitize(stored.name);
      if (stored.archived === true) {
        if (isAdmin) {
          const archActor = siac43ResolveActor_(stored.archivedBy || '', registry, sanitize);
          archivedPrograms.push({
            id: stored.id,
            name: safeName,
            levelId,
            levelName: sanitize(levelName),
            facultyId,
            facultyName: sanitize(facultyName),
            origin: stored.origin || 'custom',
            mergedInto: stored.mergedInto || null,
            archivedAt: stored.archivedAt || null,
            archivedByName: archActor.actorName,
            archivedByEmail: archActor.actorEmail,
            archiveReason: stored.archiveReason ? sanitize(stored.archiveReason) : '',
          });
        }
        continue;
      }
      const normKey = siac43NormalizeProgramKey_(safeName);
      if (normKey && seenKeys.has(normKey)) continue;
      if (normKey) seenKeys.add(normKey);
      if (allowedProgramIds && !allowedProgramIds.has(stored.id)) continue;
      const includeCoordMeta = isAdmin || Boolean(coordinationProgramIds && coordinationProgramIds.has(stored.id));
      customPrograms.push({
        id: stored.id,
        name: safeName,
        normalizedKey: normKey,
        levelId,
        levelName: sanitize(levelName),
        facultyId,
        facultyName: sanitize(facultyName),
        ...(includeCoordMeta && stored.code !== undefined && stored.code !== '' ? { code: sanitize(stored.code) } : {}),
        ...(includeCoordMeta && stored.campus !== undefined && stored.campus !== '' ? { campus: sanitize(stored.campus) } : {}),
        ...(includeCoordMeta && stored.snies !== undefined && stored.snies !== '' ? { snies: sanitize(stored.snies) } : {}),
        origin: stored.origin || 'custom',
      });
    }
    customPrograms.sort((a, b) => a.name.localeCompare(b.name, 'es'));
    for (const customProg of customPrograms) programs.push(customProg);
  }

  return {
    version: taxonomy.version,
    levels: taxonomy.levels.map(level => ({ id: level.id, name: sanitize(level.name) })),
    faculties: taxonomy.faculties.map(faculty => ({
      id: faculty.id,
      name: sanitize(faculty.name),
      areaCode: faculty.areaCode,
    })),
    programs,
    ...(isAdmin ? { archivedPrograms } : {}),
    matrix,
    alta2025Map,
    macrostructures: canCreateAnyReport
      ? effectiveMacrostructures.map(template => ({
        id: template.id,
        title: sanitize(template.title),
        year: template.year,
        sectionCount: template.nodes.length,
      }))
      : [],
  };
}

function siac44HasPlanningAdministrationGrant_(grant) {
  return ['admin', 'owner_admin', 'superadministrador', 'superadmin_delegado', 'gestor_planeacion',
    'coordination', 'reviewer', 'approver'].includes(grant?.role);
}

function siac44HasCap_(principal, _cap) {
  return principal?.active === true && Array.isArray(principal.grants) &&
    principal.grants.some(siac44HasPlanningAdministrationGrant_);
}

const SIAC44_PROFILE_EQUIVALENTS_ = new Map([
  ['owner_admin', ['superadministrador']],
  ['superadmin_delegado', ['superadministrador']],
  ['admin', ['gestor_planeacion']],
  ['author', ['autor', 'assigned']],
  ['reader', ['consultor', 'approved']],
  ['coordination', ['gestor_planeacion', 'coordinate']],
  ['reviewer', ['gestor_planeacion', 'review']],
  ['approver', ['gestor_planeacion', 'approve']],
]);

function siac44CumulativeProfiles_(grants) {
  const list = Array.isArray(grants) ? grants : [];
  const set = new Set(list.map(grant => SIAC44_PROFILE_EQUIVALENTS_.get(grant?.role)?.[0] ?? grant?.role));
  const order = ['consultor', 'autor', 'gestor_planeacion', 'superadministrador'];
  return order.filter(item => set.has(item));
}

function siac44GrantDto_(grant, text) {
  const base = siac42PlanningGrantDto_(grant, text);
  const equivalent = SIAC44_PROFILE_EQUIVALENTS_.get(base.role);
  if (equivalent) {
    const [role, capability] = equivalent;
    return { ...base, role, ...(capability ? { capabilities: [capability] } : {}) };
  }
  if (grant?.role === 'gestor_planeacion' && Array.isArray(grant.capabilities)) {
    base.capabilities = grant.capabilities.slice();
  }
  return base;
}

// A canonical profile can hold scoped rights without granting the global profile's rights.
// The signed registry keeps the original policy keys so replay and session epochs stay valid.
function siac44RegistryGrant_(grant, currentGrants) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return grant;
  if (grant.programId !== undefined && Array.isArray(grant.capabilities) && grant.capabilities.length === 1) {
    for (const [policyRole, [role, capability]] of SIAC44_PROFILE_EQUIVALENTS_) {
      if (capability && role === grant.role && capability === grant.capabilities[0]) {
        const { capabilities, ...scope } = grant;
        return { ...scope, role: policyRole };
      }
    }
  }
  if (grant.programId === undefined && grant.capabilities === undefined) {
    for (const current of currentGrants) {
      const equivalent = SIAC44_PROFILE_EQUIVALENTS_.get(current.role);
      if (equivalent?.length === 1 && equivalent[0] === grant.role) return { ...grant, role: current.role };
    }
  }
  return grant.role === 'superadministrador' ? { ...grant, role: 'superadmin_delegado' } : grant;
}

function siac43IsOwnerAdmin_(principal, view) {
  if (principal?.active !== true || !Array.isArray(principal.grants)) return false;
  if (!principal.grants.some(grant => grant.role === 'owner_admin' || grant.role === 'superadministrador')) return false;
  return !view || view.ownerAdminId === principal.id;
}

function siac43CanManageAdmins_(principal, view) {
  if (view && view.ownerAdminId === null) return siacGmailGrant_(principal, 'admin');
  return siac43IsOwnerAdmin_(principal, view);
}

function siac43OwnershipTransferDto_(view, text) {
  const t = view?.ownershipTransfer;
  if (!t) return null;
  const fromP = view.principals.get(t.fromPrincipalId);
  const toP = view.principals.get(t.toPrincipalId);
  return {
    requestId: t.requestId,
    fromPrincipalId: t.fromPrincipalId,
    fromEmail: fromP ? fromP.email : '',
    fromName: fromP ? text(fromP.fullName || fromP.name || '') : '',
    toPrincipalId: t.toPrincipalId,
    toEmail: toP ? toP.email : '',
    toName: toP ? text(toP.fullName || toP.name || '') : '',
    priorAdminMode: t.priorAdminMode,
    proposedAt: t.proposedAt,
    expiresAt: t.expiresAt,
  };
}

function siac43RequireAdmin_(runtime, token, store, view, cap) {
  const principal = siacGmailSession_(runtime, token, store, view);
  if (cap ? !siac44HasCap_(principal, cap) : !siacGmailGrant_(principal, 'admin')) siacNotFound_();
  return principal;
}

function siac43SanitizePrincipalDto_(p, text, view) {
  const fullName = text(p.fullName || p.name || '');
  const effectiveGrants = (p.status === 'pending' ? p.intendedGrants : p.grants) ?? [];
  const grants = (p.grants ?? []).map(grant => siac44GrantDto_(grant, text));
  const intendedGrants = (p.intendedGrants ?? []).map(grant => siac44GrantDto_(grant, text));
  const isOwnerAdmin = Boolean(effectiveGrants.some(g => g.role === 'owner_admin' || g.role === 'superadministrador') ||
    (view && view.ownerAdminId === p.id));
  const isAdmin = isOwnerAdmin || effectiveGrants.some(siac44HasPlanningAdministrationGrant_);
  return {
    id: p.id,
    email: p.email,
    fullName,
    name: fullName,
    areaId: p.areaId || '',
    status: p.status,
    active: p.active === true,
    invitedByAdmin: p.invitedByAdmin === true,
    isAdmin,
    isOwnerAdmin,
    cumulativeProfiles: siac44CumulativeProfiles_(effectiveGrants),
    grants,
    intendedGrants,
    canDirectLogin: p.status === 'bound' ? p.active === true : (p.status === 'pending' && p.invitedByAdmin === true),
  };
}

function siac43ValidateGrantsAgainstJournal_(runtime, store, grants, stateRef, currentGrants = []) {
  const normalized = siacGmailRegistryGrants_(Array.isArray(grants)
    ? grants.map(grant => siac44RegistryGrant_(grant, currentGrants)) : grants);
  const needsJournal = grant => !['admin', 'owner_admin', 'superadministrador', 'superadmin_delegado', 'gestor_planeacion'].includes(grant.role) &&
    !(grant.role === 'autor' && grant.programId === undefined);
  if (normalized.some(needsJournal)) {
    if (!stateRef.journal) stateRef.journal = siac42PlanningJournal_(runtime, store);
    for (const grant of normalized) {
      if (needsJournal(grant) && !siac42PlanningGrantExists_(stateRef.journal, grant)) {
        siacNotFound_();
      }
    }
  }
  return normalized;
}

function siac43UsersListDto_(view, admin, text, query = '') {
  let principals = [...view.principals.values()].map(p => siac43SanitizePrincipalDto_(p, text, view));
  if (query) {
    principals = principals.filter(p =>
      p.email.toLowerCase().includes(query) ||
      p.fullName.toLowerCase().includes(query) ||
      p.areaId.toLowerCase().includes(query));
  }
  return {
    principals,
    areas: siac43MatrixData_().areas.map(area => area.code),
    isOwnerAdmin: siac43IsOwnerAdmin_(admin, view),
    ownerAdminId: view.ownerAdminId ?? null,
    ownershipTransfer: siac43OwnershipTransferDto_(view, text),
  };
}

function siac43UsersListRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, ['query'])) siacInput_('la solicitud');
  const query = payload.query === undefined ? '' : siacLabel_(payload.query, 'la búsqueda', 120, true).toLowerCase();
  return runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const admin = siac43RequireAdmin_(runtime, token, store, view, 'users');
    const text = siacGmailText_(runtime.config);
    const dto = siac43UsersListDto_(view, admin, text, query);
    siac43RequireAdmin_(runtime, token, store, view, 'users');
    return dto;
  });
}

function siac43UserInviteRpc_(runtime, payload, token) {
  if (!siacObject_(payload) ||
      !siacHasOnlyFields_(payload, ['requestId', 'email', 'fullName', 'areaId', 'grants']) ||
      !siacOwn_(payload, 'requestId') || !siacOwn_(payload, 'email') || !siacOwn_(payload, 'fullName')) {
    siacInput_('la invitación');
  }
  let fullName, areaId;
  try {
    fullName = siac43UserName_(payload.fullName);
    areaId = siac43ValidAreaId_(payload.areaId);
  } catch (_) {
    siacInput_('los datos del usuario');
  }
  const email = siacGmailCanonicalEmail_(typeof payload.email === 'string' ? payload.email.trim() : '');
  if (!email) siacInput_('el correo Gmail');
  if (siacGmailMailboxKey_(email) === siacGmailMailboxKey_(runtime.config.ownerEmail)) {
    siacInput_('el correo del usuario');
  }
  const rawGrants = payload.grants === undefined ? [] : payload.grants;

  const result = runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const admin = siac43RequireAdmin_(runtime, token, store, view, 'users');
    const grants = siac43ValidateGrantsAgainstJournal_(runtime, store, rawGrants, {});
    if (grants.some(g => g.role === 'owner_admin' || g.role === 'superadministrador')) {
      siacFail_('FORBIDDEN', 'El rol de administrador principal no puede asignarse por invitación.');
    }
    if (grants.some(g => g.role === 'superadmin_delegado') && !siac43IsOwnerAdmin_(admin, view)) {
      siacFail_('FORBIDDEN', 'Solo el titular puede asignar Superadministradores.');
    }
    const receipt = runtime.registry.mutate(store, { id: admin.id, epoch: admin.epoch }, {
      action: 'inviteUser',
      requestId: payload.requestId,
      email,
      fullName,
      areaId,
      grants,
    });
    const fresh = runtime.registry.state(store);
    siac43RequireAdmin_(runtime, token, store, fresh, 'users');
    const text = siacGmailText_(runtime.config);
    const created = fresh.principals.get(receipt.principalId);
    return {
      requestId: receipt.requestId,
      action: receipt.action,
      principalId: receipt.principalId,
      ordinal: receipt.ordinal,
      replayed: receipt.replayed,
      email: created.email,
      fullName: text(created.fullName || created.name || ''),
      areaId: created.areaId || '',
      status: created.status,
      invitedByAdmin: created.invitedByAdmin === true,
      intendedGrants: (created.intendedGrants ?? []).map(g => siac44GrantDto_(g, text)),
      user: siac43SanitizePrincipalDto_(created, text, fresh),
    };
  });
  if (!result.replayed && result.status === 'pending') {
    siac43DispatchMailNotices_(runtime, [{
      dedupeKey: `invite:${result.principalId}:${result.ordinal}`,
      toEmail: result.email, recipientName: result.fullName, type: 'user_registered',
    }]);
  }
  return result;
}

function siac43UserUpdateRpc_(runtime, payload, token) {
  if (!siacObject_(payload) ||
      !siacHasOnlyFields_(payload, ['requestId', 'principalId', 'fullName', 'areaId', 'grants']) ||
      !siacOwn_(payload, 'requestId') || !siacOwn_(payload, 'principalId') ||
      !siacGmailValue32_(payload.principalId)) {
    siacInput_('la actualización de usuario');
  }
  return runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const admin = siac43RequireAdmin_(runtime, token, store, view, 'users');
    const target = view.principals.get(payload.principalId);
    if (!target) siacNotFound_();
    let fullName, areaId;
    try {
      fullName = siacOwn_(payload, 'fullName') ? siac43UserName_(payload.fullName) : siac43UserName_(target.fullName || target.name || target.email);
      areaId = siacOwn_(payload, 'areaId') ? siac43ValidAreaId_(payload.areaId) : (target.areaId || '');
    } catch (_) {
      siacInput_('los datos del usuario');
    }
    const targetGrants = target.status === 'pending' ? (target.intendedGrants ?? []) : (target.grants ?? []);
    const rawGrants = siacOwn_(payload, 'grants') ? payload.grants : targetGrants;
    const grants = siac43ValidateGrantsAgainstJournal_(runtime, store, rawGrants, {}, targetGrants);
    const actorIsOwner = siac43CanManageAdmins_(admin, view);
    const isOwnerGrant = g => g.role === 'owner_admin' || g.role === 'superadministrador';
    if (!siac43IsOwnerAdmin_(admin, view) && [...targetGrants, ...grants].some(g => g.role === 'superadmin_delegado')) {
      siacFail_('FORBIDDEN', 'Solo el titular puede gestionar un Superadministrador.');
    }
    const targetIsOwner = target.id === view.ownerAdminId || targetGrants.some(isOwnerGrant);
    if (targetIsOwner) {
      if (!actorIsOwner || target.id !== admin.id) {
        siacFail_('FORBIDDEN', 'No tiene autorización para modificar al administrador principal.');
      }
      if (!grants.some(isOwnerGrant)) {
        siacFail_('FORBIDDEN', 'No puede retirar el rol de administrador principal directamente.');
      }
    } else {
      if (grants.some(isOwnerGrant)) {
        siacFail_('FORBIDDEN', 'El rol de administrador principal solo se asigna por transferencia autorizada.');
      }
    }
    const receipt = runtime.registry.mutate(store, { id: admin.id, epoch: admin.epoch }, {
      action: 'updateUser43',
      requestId: payload.requestId,
      principalId: payload.principalId,
      fullName,
      areaId,
      grants,
    });
    const fresh = runtime.registry.state(store);
    let rotated = null;
    if (receipt.principalId === admin.id) {
      const self = fresh.principals.get(admin.id);
      if (self?.active !== true || !siacGmailGrant_(self, 'admin')) siacNotFound_();
      if (!receipt.replayed && self.epoch !== admin.epoch) {
        rotated = runtime.auth.rotate(token, self, store);
      }
    } else {
      siac43RequireAdmin_(runtime, token, store, fresh, 'users');
    }
    const text = siacGmailText_(runtime.config);
    return {
      requestId: receipt.requestId,
      action: receipt.action,
      principalId: receipt.principalId,
      ordinal: receipt.ordinal,
      replayed: receipt.replayed,
      user: siac43SanitizePrincipalDto_(fresh.principals.get(receipt.principalId), text, fresh),
      ...(rotated ? { nextSession: rotated.session, nextExpiresAt: rotated.expiresAt } : {}),
    };
  });
}

function siac43UserToggleRpc_(runtime, payload, token) {
  if (!siacObject_(payload) ||
      !siacHasOnlyFields_(payload, ['requestId', 'principalId', 'action']) ||
      !siacOwn_(payload, 'requestId') || !siacOwn_(payload, 'principalId') || !siacOwn_(payload, 'action') ||
      !siacGmailValue32_(payload.principalId) ||
      !['suspend', 'restore', 'revoke'].includes(payload.action)) {
    siacInput_('el cambio de estado');
  }
  return runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const admin = siac43RequireAdmin_(runtime, token, store, view, 'users');
    const target = view.principals.get(payload.principalId);
    if (!target) siacNotFound_();
    const targetGrants = target.status === 'pending' ? (target.intendedGrants ?? []) : (target.grants ?? []);
    if (target.id === view.ownerAdminId || targetGrants.some(g => g.role === 'owner_admin' || g.role === 'superadministrador')) {
      siacFail_('FORBIDDEN', 'No se puede suspender ni revocar al administrador principal.');
    }
    if (!siac43IsOwnerAdmin_(admin, view) && targetGrants.some(g => g.role === 'superadmin_delegado')) {
      siacFail_('FORBIDDEN', 'Solo el titular puede cambiar el acceso de un Superadministrador.');
    }
    const receipt = runtime.registry.mutate(store, { id: admin.id, epoch: admin.epoch }, {
      action: payload.action,
      requestId: payload.requestId,
      principalId: payload.principalId,
    });
    const fresh = runtime.registry.state(store);
    siac43RequireAdmin_(runtime, token, store, fresh, 'users');
    const text = siacGmailText_(runtime.config);
    return {
      requestId: receipt.requestId,
      action: receipt.action,
      principalId: receipt.principalId,
      ordinal: receipt.ordinal,
      replayed: receipt.replayed,
      user: siac43SanitizePrincipalDto_(fresh.principals.get(receipt.principalId), text, fresh),
    };
  });
}

function siac43OwnerTransferProposeRpc_(runtime, payload, token) {
  if (!siacObject_(payload) ||
      !siacHasOnlyFields_(payload, ['requestId', 'toPrincipalId', 'priorAdminMode']) ||
      !siacOwn_(payload, 'requestId') || !siacOwn_(payload, 'toPrincipalId') || !siacOwn_(payload, 'priorAdminMode') ||
      !siacGmailValue32_(payload.toPrincipalId) ||
      !['keep_admin', 'demote_none'].includes(payload.priorAdminMode)) {
    siacInput_('la propuesta de transferencia');
  }
  let mailNotices = [];
  const res = runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const actor = siacGmailSession_(runtime, token, store, view);
    if (!siac43IsOwnerAdmin_(actor, view)) {
      siacFail_('FORBIDDEN', 'Solo el administrador principal activo puede proponer la transferencia.');
    }
    const target = view.principals.get(payload.toPrincipalId);
    if (!target) siacNotFound_();
    if (target.id === actor.id || target.status !== 'bound' || target.active !== true || !target.identity?.sub) {
      siacFail_('INVALID_STATE', 'El usuario destinatario debe estar activo y verificado.');
    }
    const prior = view.receipts.get(payload.requestId);
    if (view.ownershipTransfer !== null && !(prior && prior.action === 'ownerTransferPropose')) {
      siacFail_('CONFLICT', 'Ya existe una transferencia de administración principal pendiente.');
    }
    const receipt = runtime.registry.mutate(store, { id: actor.id, epoch: actor.epoch }, {
      action: 'ownerTransferPropose',
      requestId: payload.requestId,
      toPrincipalId: payload.toPrincipalId,
      priorAdminMode: payload.priorAdminMode,
    });
    const fresh = runtime.registry.state(store);
    siacGmailSession_(runtime, token, store, fresh);
    const text = siacGmailText_(runtime.config);
    if (!receipt.replayed && runtime.mail?.enabled?.() && fresh.ownershipTransfer) {
      const toP = fresh.principals.get(fresh.ownershipTransfer.toPrincipalId);
      if (toP?.email) {
        mailNotices = [{
          dedupeKey: `own-prop:${fresh.ownershipTransfer.requestId}`,
          toEmail: toP.email,
          type: 'owner_transfer_proposed',
          programName: '',
          reportTitle: '',
          dueDate: null,
        }];
      }
    }
    return {
      requestId: receipt.requestId,
      action: receipt.action,
      principalId: receipt.principalId,
      ordinal: receipt.ordinal,
      replayed: receipt.replayed,
      ownershipTransfer: siac43OwnershipTransferDto_(fresh, text),
    };
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return res;
}

function siac43OwnerTransferCancelRpc_(runtime, payload, token) {
  if (!siacObject_(payload) ||
      !siacHasOnlyFields_(payload, ['requestId', 'reason']) ||
      !siacOwn_(payload, 'requestId')) {
    siacInput_('la cancelación de transferencia');
  }
  const rawReason = payload.reason === undefined || payload.reason === null ? '' : payload.reason;
  if (typeof rawReason !== 'string' || !siacPlainText_(rawReason, 500)) {
    siacInput_('el motivo de cancelación');
  }
  const reason = rawReason.trim();
  let mailNotices = [];
  const res = runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const actor = siacGmailSession_(runtime, token, store, view);
    if (!siac43IsOwnerAdmin_(actor, view)) {
      siacFail_('FORBIDDEN', 'Solo el administrador principal puede cancelar la transferencia.');
    }
    const prior = view.receipts.get(payload.requestId);
    if (view.ownershipTransfer === null && !(prior && prior.action === 'ownerTransferCancel')) {
      siacFail_('INVALID_STATE', 'No hay una transferencia pendiente para cancelar.');
    }
    const prevTransfer = view.ownershipTransfer;
    const receipt = runtime.registry.mutate(store, { id: actor.id, epoch: actor.epoch }, {
      action: 'ownerTransferCancel',
      requestId: payload.requestId,
      reason,
    });
    const fresh = runtime.registry.state(store);
    siacGmailSession_(runtime, token, store, fresh);
    if (!receipt.replayed && runtime.mail?.enabled?.() && prevTransfer) {
      const toP = fresh.principals.get(prevTransfer.toPrincipalId);
      if (toP?.email) {
        mailNotices = [{
          dedupeKey: `own-res:${payload.requestId}:cancelled`,
          toEmail: toP.email,
          type: 'owner_transfer_resolved',
          programName: '',
          reportTitle: '',
          dueDate: null,
        }];
      }
    }
    return {
      requestId: receipt.requestId,
      action: receipt.action,
      principalId: receipt.principalId,
      ordinal: receipt.ordinal,
      replayed: receipt.replayed,
      ownershipTransfer: null,
    };
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return res;
}

function siac43OwnerTransferAcceptRpc_(runtime, payload, token) {
  if (!siacObject_(payload) ||
      !siacHasOnlyFields_(payload, ['requestId', 'confirmTransfer']) ||
      !siacOwn_(payload, 'requestId') || payload.confirmTransfer !== true) {
    siacInput_('la aceptación de transferencia');
  }
  let mailNotices = [];
  const res = runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const actor = siacGmailSession_(runtime, token, store, view);
    const authSession = runtime.auth.session(token, store);
    if (authSession?.issuedAt !== undefined &&
        (!Number.isSafeInteger(authSession.issuedAt) || Date.now() - authSession.issuedAt > 30 * 60000)) {
      siacFail_('UNAUTHENTICATED', 'La sesión OIDC debe revalidarse antes de aceptar la transferencia.');
    }
    if (!view.ownershipTransfer) {
      siacFail_('INVALID_STATE', 'No hay una transferencia de administración principal pendiente.');
    }
    if (actor.id !== view.ownershipTransfer.toPrincipalId) {
      siacFail_('FORBIDDEN', 'Solo el destinatario designado puede aceptar la transferencia.');
    }
    if (Date.now() >= view.ownershipTransfer.expiresAt) {
      siacFail_('INVALID_STATE', 'La propuesta de transferencia expiró.');
    }
    const prevFromId = view.ownershipTransfer.fromPrincipalId;
    const receipt = runtime.registry.mutate(store, { id: actor.id, epoch: actor.epoch }, {
      action: 'ownerTransferAccept',
      requestId: payload.requestId,
      confirmTransfer: true,
    });
    const fresh = runtime.registry.state(store);
    const updated = fresh.principals.get(actor.id);
    if (fresh.ownerAdminId !== actor.id || !siac43IsOwnerAdmin_(updated, fresh)) {
      siacGmailDeny_();
    }
    let rotated = null;
    if (!receipt.replayed && updated.epoch !== actor.epoch) {
      rotated = runtime.auth.rotate(token, updated, store);
    }
    if (!receipt.replayed && runtime.mail?.enabled?.()) {
      const fromP = fresh.principals.get(prevFromId);
      if (fromP?.email) {
        mailNotices.push({
          dedupeKey: `own-res:${payload.requestId}:accepted:${fromP.id}`,
          toEmail: fromP.email,
          type: 'owner_transfer_resolved',
          programName: '',
          reportTitle: '',
          dueDate: null,
        });
      }
      if (updated?.email) {
        mailNotices.push({
          dedupeKey: `own-res:${payload.requestId}:accepted:${updated.id}`,
          toEmail: updated.email,
          type: 'owner_transfer_resolved',
          programName: '',
          reportTitle: '',
          dueDate: null,
        });
      }
    }
    return {
      requestId: receipt.requestId,
      action: receipt.action,
      principalId: receipt.principalId,
      ordinal: receipt.ordinal,
      replayed: receipt.replayed,
      ownerAdminId: fresh.ownerAdminId,
      ownershipTransfer: null,
      ...(rotated ? { nextSession: rotated.session, nextExpiresAt: rotated.expiresAt } : {}),
    };
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return res;
}

function siac43FounderBootstrapFromEditor_(input) {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().founderBootstrap(input));
}

function siac43MigrateFounderFromEditor_(input) {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().migrateFounder(input));
}

function siac43RecoverOwnerFromEditor_(input) {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().recoverOwner(input));
}

function siac43UpgradeRegistryGridFromEditor_() {
  return siacGmailGuard_(() => siacGmailRuntimeBuilder_().upgradeRegistryGrid());
}

function siac43UserAuditRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, ['principalId']) ||
      (siacOwn_(payload, 'principalId') && payload.principalId !== undefined && !siacGmailValue32_(payload.principalId))) {
    siacInput_('la consulta de auditoría');
  }
  return runtime.transaction(store => {
    const view = runtime.registry.state(store);
    siac43RequireAdmin_(runtime, token, store, view);
    const filterId = payload.principalId;
    if (filterId !== undefined && !view.principals.has(filterId)) siacNotFound_();
    const text = siacGmailText_(runtime.config);
    const items = [];
    for (const event of view.receipts.values()) {
      const actorPrincipal = view.principals.get(event.actor);
      const actorLabel = actorPrincipal ? actorPrincipal.email :
        (event.actor === 'editor' ? 'custodio' : event.actor === 'oidc' ? 'google-oidc' : 'sistema');
      const actorResolved = siac43ResolveActor_(event.actor, view, text);
      if (event.action === 'excelRosterBatch' && Array.isArray(event.input?.changes)) {
        const createdByEmail = new Map((event.data?.createdIds ?? []).map(item => [item.email, item.principalId]));
        for (const change of event.input.changes) {
          const changePid = change.id ?? createdByEmail.get(change.email) ?? null;
          if (filterId !== undefined && changePid !== filterId) continue;
          const target = changePid ? view.principals.get(changePid) : null;
          const changeGrants = Array.isArray(change.grants) ? change.grants : [];
          items.push({
            ordinal: event.ordinal,
            action: event.action,
            at: event.at ?? null,
            principalId: changePid,
            email: change.email ?? target?.email ?? null,
            fullName: text(change.name ?? target?.fullName ?? target?.name ?? ''),
            areaId: target?.areaId ?? '',
            status: target?.status ?? (change.id === null ? 'pending' : ''),
            changeKind: change.id === null ? 'create' : 'update',
            actor: actorLabel,
            actorName: actorResolved.actorName,
            actorEmail: actorResolved.actorEmail,
            grants: changeGrants.map(g => siac44GrantDto_(g, text)),
          });
        }
        continue;
      }
      const targetId = event.principalId;
      if (filterId !== undefined && targetId !== filterId) continue;
      const target = view.principals.get(targetId);
      const rawGrants = event.input?.grants ?? [];
      items.push({
        ordinal: event.ordinal,
        action: event.action,
        at: event.at ?? null,
        principalId: targetId ?? null,
        email: target ? target.email : null,
        fullName: text(event.input?.fullName ?? event.input?.name ?? target?.fullName ?? target?.name ?? ''),
        areaId: event.input?.areaId ?? target?.areaId ?? '',
        actor: actorLabel,
        actorName: actorResolved.actorName,
        actorEmail: actorResolved.actorEmail,
        grants: Array.isArray(rawGrants) ? rawGrants.map(g => siac44GrantDto_(g, text)) : [],
      });
    }
    siac43RequireAdmin_(runtime, token, store, view);
    return { items };
  });
}

function siac43AspectCatalog_(state) {
  const matrix = typeof siac43EffectiveMatrix_ === 'function' ? siac43EffectiveMatrix_(state) : siac43MatrixData_();
  const aspects = matrix.aspects;
  const byCode = new Map();
  const byNumber = new Map();
  for (const asp of aspects) {
    byCode.set(asp.code, asp);
    byNumber.set(asp.number, asp);
  }
  return { byCode, byNumber };
}

function siac43ResolveAspectCode_(raw, aspectCatalog, allowMissing) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && aspectCatalog.byNumber.has(raw)) {
    return aspectCatalog.byNumber.get(raw).code;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (aspectCatalog.byCode.has(trimmed)) {
      return aspectCatalog.byCode.get(trimmed).code;
    }
    if (allowMissing === true && /^ASP-(?:EXT-\d{3,}|\d{2,})$/.test(trimmed)) {
      return trimmed;
    }
  }
  siacInput_('el aspecto de la matriz');
}

function siac43SectionAuthors_(entry, sectionId) {
  const authors = new Set();
  const statusRec = entry.workflow?.sectionStatuses?.get(sectionId);
  if (statusRec?.author) authors.add(statusRec.author);
  if (statusRec?.submittedBy) authors.add(statusRec.submittedBy);
  const prov = entry.provenance?.get(sectionId);
  for (const author of prov?.content ?? []) authors.add(author);
  for (const rows of prov?.tables?.values() ?? []) {
    for (const row of rows) {
      for (const cell of row) {
        for (const author of cell) {
          if (author) authors.add(author);
        }
      }
    }
  }
  for (const author of prov?.references ?? []) {
    if (author) authors.add(author);
  }
  for (const { heads } of entry.workflow?.evidence?.values() ?? []) {
    const ver = heads?.get(sectionId);
    if (ver?.author) authors.add(ver.author);
  }
  for (const item of entry.workflow?.history ?? []) {
    if (['evidenceAttach', 'evidenceLink', 'evidenceBlob'].includes(item.action) &&
        item.actor &&
        (item.sectionId === sectionId || (Array.isArray(item.sectionIds) && item.sectionIds.includes(sectionId)))) {
      authors.add(item.actor);
    }
  }
  const section = entry.sections.get(sectionId);
  for (const assignee of siacWorkflowAssignees_(section ?? {})) authors.add(assignee);
  return authors;
}

function siac43EffectiveStatus_(entry, section) {
  const statusRec = entry.workflow?.sectionStatuses?.get(section.id);
  if (statusRec) return statusRec.status;
  return section.content && section.content.trim() ? 'en_elaboracion' : 'pendiente';
}

function siac43SavedSection_(entry, receipt, config) {
  if (entry.workflow.revision !== receipt.revision) return null;
  const section = entry.sections.get(receipt.sectionId);
  if (!section || section.revision !== receipt.sectionRevision) return null;
  return {
    content: siacGmailText_(config)(section.content),
    status: siac43EffectiveStatus_(entry, section),
  };
}

function siac43BuildPathLabel_(taxonomy, entry, sectionId, text) {
  const report = entry.report;
  const prog = taxonomy.programs.find(p => p.id === report.programId);
  const parts = [];
  if (prog) {
    parts.push(text(prog.facultyName));
    parts.push(text(prog.name));
  }
  parts.push(text(report.title));
  const chain = [];
  let curId = sectionId;
  const seen = new Set();
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const sec = entry.sections.get(curId);
    if (!sec) break;
    chain.unshift(text(sec.title));
    curId = sec.parentId;
  }
  return parts.concat(chain).join(' › ');
}

function siac43EvidenceCounts_(entry) {
  const counts = new Map();
  const items = entry.workflow?.evidence;
  if (!items) return counts;
  for (const item of items.values()) {
    for (const sectionId of item.heads.keys()) {
      counts.set(sectionId, (counts.get(sectionId) ?? 0) + 1);
    }
  }
  return counts;
}

function siac43PendingExtension_(entry, sectionId) {
  if (!entry.workflow?.deadlineEvents?.has(sectionId)) return null;
  const projected = siac42DeadlinesProject_(siac42DeadlineSnapshot_(entry, sectionId));
  const pending = projected.requests.find(item => item.status === 'pending');
  return pending ? { requestId: pending.requestId, newDueDate: pending.newDueDate } : null;
}

function siac43BogotaDate_(ms) {
  const at = Number.isFinite(ms) ? ms : Date.now();
  if (typeof Utilities !== 'undefined' && Utilities && typeof Utilities.formatDate === 'function') {
    return Utilities.formatDate(new Date(at), 'America/Bogota', 'yyyy-MM-dd');
  }
  const shifted = new Date(at - 5 * 3600000);
  return shifted.toISOString().slice(0, 10);
}

function siac43DiffCalendarDays_(fromIsoDate, toIsoDate) {
  if (typeof fromIsoDate !== 'string' || typeof toIsoDate !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIsoDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toIsoDate)) return null;
  const fromMs = Date.parse(`${fromIsoDate}T00:00:00.000Z`);
  const toMs = Date.parse(`${toIsoDate}T00:00:00.000Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  return Math.round((toMs - fromMs) / 86400000);
}

function siac43DueState_(daysRemaining, effStatus) {
  if (daysRemaining === null) return 'none';
  if (effStatus === 'aprobado') return 'on_track';
  if (daysRemaining < 0) return 'overdue';
  if (daysRemaining <= 7) return 'upcoming';
  return 'on_track';
}

function siac43IsUserEligibleForSection_(entry, target, sectionId) {
  if (!target || target.status === 'revoked' || target.status === 'suspended') return false;
  if (target.journalActorKey === entry.workflow?.reviewerEmail) return false;
  const targetPath = siac42HierarchyPath_(entry.report, entry.sections, sectionId);
  if (!targetPath) return false;
  if (target.active === true) {
    if (siacGmailGrant_(target, 'owner_admin') || target.grants?.some(g => g.role === 'superadmin_delegado')) return true;
    if (siacGmailForReport_(entry, target, 'coordination')) return true;
    if (siac42HierarchyAuthorGrant_(entry, target, sectionId)) return true;
    const authorGrants = siac42HierarchyGrants_(entry.report, target, 'author');
    return authorGrants.some(g => g?.reportId === entry.report.id &&
      Boolean(siac42HierarchyPath_(entry.report, entry.sections, g.sectionId)?.has(sectionId)));
  }
  if (target.status === 'pending' && target.invitedByAdmin === true) {
    const intended = target.intendedGrants ?? [];
    if (intended.some(g => ['owner_admin', 'superadministrador', 'superadmin_delegado'].includes(g?.role))) return true;
    if (intended.some(g => g?.role === 'autor' && (g.programId === undefined ||
        (g.programId === entry.report.programId && (g.reportId === undefined || g.reportId === entry.report.id) &&
          (g.sectionId === undefined || targetPath.has(g.sectionId)))))) return true;
    if (intended.some(g => g?.role === 'coordination' && g.programId === entry.report.programId &&
        (g.reportId === undefined || g.reportId === entry.report.id))) return true;
    const intendedAuthors = intended.filter(g => g?.role === 'author' && g.programId === entry.report.programId &&
      g.reportId === entry.report.id);
    if (siac42HierarchyGrantedPath_(entry.report, intendedAuthors, targetPath)) return true;
    return intendedAuthors.some(g => Boolean(siac42HierarchyPath_(entry.report, entry.sections, g.sectionId)?.has(sectionId)));
  }
  return false;
}

function siac43IndexSectionComments_(wf, actorDirectory, text, registry = null) {
  const bySection = new Map();
  for (const item of wf?.history ?? []) {
    if (!item.sectionId || !item.observation) continue;
    const actor = item.actor || '';
    const person = actorDirectory?.get(actor);
    const resolved = person ?? siac43ResolveActor_(actor, registry, text);
    if (!bySection.has(item.sectionId)) bySection.set(item.sectionId, []);
    bySection.get(item.sectionId).push({
      at: item.at || null,
      actorName: person ? person.fullName : resolved.actorName,
      actorEmail: person ? person.email : resolved.actorEmail,
      status: item.status || '',
      observation: text(item.observation),
    });
  }
  return bySection;
}

function siac43SectionChildren_(sections) {
  const childrenByParent = new Map();
  for (const sec of sections.values()) {
    if (sec.parentId) {
      if (!childrenByParent.has(sec.parentId)) childrenByParent.set(sec.parentId, []);
      childrenByParent.get(sec.parentId).push(sec.id);
    }
  }
  return childrenByParent;
}

function siac43FactorSubtreeIds_(entry, rootId, childrenByParent) {
  const visited = [];
  const seen = new Set();
  const queue = [rootId];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (!current || seen.has(current) || !entry.sections.has(current)) continue;
    seen.add(current);
    visited.push(current);
    const children = childrenByParent.get(current) ?? [];
    for (const childId of children) queue.push(childId);
  }
  return visited;
}

function siac43ComputeProgressPct_(counts, total) {
  if (!total) return { approvedPct: 0, progressPct: 0 };
  let weighted = 0;
  for (const k of SIAC43_SECTION_STATUSES_) {
    weighted += (counts[k] ?? 0) * (SIAC43_SECTION_WEIGHTS_[k] ?? 0);
  }
  return {
    approvedPct: Math.round(((counts.aprobado ?? 0) / total) * 100),
    progressPct: Math.round((weighted / total) * 100),
  };
}

function siac43MailTypeLabel_(type) {
  const labels = {
    user_registered: 'Registro autorizado en SIAC',
    assignment: 'Nueva asignación de sección',
    section_submitted: 'Sección enviada a revisión',
    section_returned: 'Sección devuelta para ajustes',
    section_approved: 'Sección aprobada',
    report_transition: 'Actualización de estado de informe',
    deadline_due_soon: 'Recordatorio de fecha límite próxima',
    deadline_overdue: 'Aviso de fecha límite vencida',
    deadline_request: 'Nueva solicitud de prórroga',
    deadline_decision: 'Respuesta a solicitud de prórroga',
    owner_transfer_proposed: 'Propuesta de transferencia de administración',
    owner_transfer_resolved: 'Resolución de transferencia de administración',
    model_updated: 'Actualización del modelo de evaluación',
    program_request_pending: 'Solicitud de programa pendiente de autorización',
    program_request_decided: 'Resolución de solicitud de programa',
  };
  return labels[type] ?? 'Notificación SIAC';
}

function siac43MailMessage_(notice, redirectUri) {
  const text = value => typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
  const escape = value => value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
  const link = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(redirectUri) ? redirectUri : '';
  const label = siac43MailTypeLabel_(notice.type);
  const name = text(notice.recipientName);
  const lines = [
    ['Programa', text(notice.programName)], ['Informe', text(notice.reportTitle)],
    ['Actividad', text(notice.activity)], ['Responsable', text(notice.responsible)],
    ['Fecha límite', text(notice.dueDate)],
  ].filter(([, value]) => value).map(([key, value]) => `${key}: ${value}`);
  return {
    to: notice.toEmail,
    subject: `[SIAC UCC] ${label}${notice.programName ? ` — ${text(notice.programName)}` : ''}`,
    body: [...(name ? [`Hola, ${name}.`] : []), label + '.', ...lines, ...(link ? [link] : [])].join('\n'),
    htmlBody: '<div lang="es" style="font-family:Arial,sans-serif;color:#002642">' +
      '<h1>SIAC · Universidad Cooperativa de Colombia</h1>' +
      (name ? `<p>Hola, ${escape(name)}.</p>` : '') +
      `<p>${escape(label)}.</p>` + (lines.length ? `<ul>${lines.map(line => `<li>${escape(line)}</li>`).join('')}</ul>` : '') +
      (link ? `<p><a href="${escape(link)}">Abrir SIAC</a></p>` : '') + '</div>',
  };
}

function siac43DispatchMailNotices_(runtime, notices) {
  const skippedAll = { dispatched: 0, skipped: Array.isArray(notices) ? notices.length : 0 };
  const list = Array.isArray(notices) ? notices : [];
  if (!list.length && !runtime?.mailQueue) return skippedAll;
  let cache;
  try {
    if (!runtime?.mail?.enabled?.()) return skippedAll;
    cache = typeof CacheService !== 'undefined' && CacheService &&
      typeof CacheService.getScriptCache === 'function' ? CacheService.getScriptCache() : null;
  } catch (_) { return skippedAll; }
  const redirectUri = runtime.mail.redirectUri || '';
  let dispatched = 0;
  let skipped = 0;
  if (runtime.mailQueue && typeof runtime.mailQueue.enqueueAndClaimDue === 'function') {
    const valid = [];
    for (const notice of list) {
      if (!notice || typeof notice.dedupeKey !== 'string' || !notice.dedupeKey ||
          typeof notice.toEmail !== 'string' || !siacEmail_(notice.toEmail)) {
        skipped++;
      } else {
        valid.push(notice);
      }
    }
    const due = runtime.mailQueue.enqueueAndClaimDue(valid, Date.now());
    const outcomes = [];
    for (const item of due) {
      try {
        if (runtime.mail.remainingQuota() < 1) {
          skipped++;
          break;
        }
        const sent = runtime.mail.send(siac43MailMessage_(item.notice, redirectUri));
        if (sent) {
          dispatched++;
          outcomes.push({ dedupeHash: item.dedupeHash, sent: true });
        } else {
          skipped++;
          outcomes.push({ dedupeHash: item.dedupeHash, sent: false });
        }
      } catch (_) {
        skipped++;
        outcomes.push({ dedupeHash: item.dedupeHash, sent: false });
      }
    }
    if (outcomes.length) {
      runtime.mailQueue.commitResults(outcomes, Date.now());
    }
    return { dispatched, skipped };
  }
  for (const notice of list) {
    try {
      if (!notice || typeof notice.dedupeKey !== 'string' || !notice.dedupeKey ||
          typeof notice.toEmail !== 'string' || !siacEmail_(notice.toEmail)) {
        skipped++;
        continue;
      }
      const cacheKey = `siac43:mail:${siacGmailDigest_(notice.dedupeKey)}`;
      if (cache && cache.get(cacheKey)) {
        skipped++;
        continue;
      }
      if (runtime.mail.remainingQuota() < 1) {
        skipped++;
        continue;
      }
      const sent = runtime.mail.send(siac43MailMessage_(notice, redirectUri));
      if (sent) {
        dispatched++;
        if (cache) {
          try { cache.put(cacheKey, '1', 86400); }
          catch (_) { try { cache.put(cacheKey, '1', 21600); } catch (__) {} }
        }
      } else {
        skipped++;
      }
    } catch (_) {
      skipped++;
    }
  }
  return { dispatched, skipped };
}

function siac43CollectMutationMail_(state, registry, action, payload, receipt, actorPrincipal, config) {
  const notices = [];
  if (!state || !registry) return notices;
  const entry = state.reports.get(payload?.reportId ?? receipt?.reportId);
  if (!entry) return notices;
  const redact = config ? siacGmailText_(config) : value => value;
  const text = value => redact(typeof value === 'string' ? value : '');
  const progName = text(state.programs.get(entry.report.programId)?.name ?? '');
  const repTitle = text(entry.report.title ?? '');
  const byActorKey = new Map();
  for (const p of registry.principals.values()) {
    if (p.active === true && p.email) byActorKey.set(p.journalActorKey, p);
  }
  const hasSectionEntitlement = (p, sectionId) => Boolean(p && p.active === true && sectionId &&
    (siac42HierarchyAuthorGrant_(entry, p, sectionId) || siacGmailForReport_(entry, p, 'coordination')));
  const addForPrincipal = (p, dedupeKey, type, dueDate = null, section) => {
    if (!p?.email || p.id === actorPrincipal?.id) return;
    const responsible = section && siacWorkflowAssignees_(section).map(key => byActorKey.get(key))
      .map(user => text(user?.fullName || user?.name)).filter(Boolean).join(', ');
    notices.push({ dedupeKey, toEmail: p.email, type, programName: progName, reportTitle: repTitle, dueDate,
      recipientName: text(p.fullName || p.name), activity: text(section?.title), responsible });
  };
  if (action === 'siac43AssignMatrix' && Array.isArray(payload?.assignments)) {
    for (const item of payload.assignments) {
      const sec = entry.sections.get(item.sectionId);
      const due = sec?.dueDate ?? item.dueDate ?? null;
      const keys = siacWorkflowAssignees_(sec ?? {});
      for (const k of keys) {
        const target = byActorKey.get(k);
        if (hasSectionEntitlement(target, item.sectionId)) {
          addForPrincipal(target, `assign:${entry.report.id}:${item.sectionId}:${receipt.revision}:${target.id}`, 'assignment', due, sec);
        }
      }
    }
  } else if (action === 'workflowAssign' || action === 'assignSection') {
    const sec = entry.sections.get(payload?.sectionId);
    for (const k of siacWorkflowAssignees_(sec ?? {})) {
      const target = byActorKey.get(k);
      if (hasSectionEntitlement(target, payload?.sectionId)) {
        addForPrincipal(target, `assign:${entry.report.id}:${payload.sectionId}:${receipt.revision}:${target.id}`, 'assignment', sec?.dueDate ?? null, sec);
      }
    }
  } else if (action === 'siac43SectionDecision') {
    const secId = payload?.sectionId;
    const sec = entry.sections.get(secId);
    if (payload.status === 'en_revision') {
      for (const p of registry.principals.values()) {
        if (p.active !== true || p.id === actorPrincipal?.id) continue;
        if (siacGmailReviewer_(entry, p) || siacGmailForReport_(entry, p, 'coordination')) {
          addForPrincipal(p, `sec-sub:${entry.report.id}:${secId}:${receipt.revision}:${p.id}`, 'section_submitted', sec?.dueDate ?? null, sec);
        }
      }
    } else if (payload.status === 'requiere_ajustes' || payload.status === 'aprobado') {
      const nType = payload.status === 'requiere_ajustes' ? 'section_returned' : 'section_approved';
      for (const k of siacWorkflowAssignees_(sec ?? {})) {
        const target = byActorKey.get(k);
        if (hasSectionEntitlement(target, secId)) {
          addForPrincipal(target, `sec-dec:${entry.report.id}:${secId}:${receipt.revision}:${target.id}`, nType, sec?.dueDate ?? null, sec);
        }
      }
      for (const p of registry.principals.values()) {
        if (p.active === true && siacGmailForReport_(entry, p, 'coordination')) {
          addForPrincipal(p, `sec-dec:${entry.report.id}:${secId}:${receipt.revision}:${p.id}`, nType, sec?.dueDate ?? null, sec);
        }
      }
    }
  } else if (action === 'workflowTransition') {
    const tr = payload?.transition;
    for (const p of registry.principals.values()) {
      if (p.active !== true || p.id === actorPrincipal?.id) continue;
      let relevant = false;
      if (tr === 'submit') relevant = siacGmailReviewer_(entry, p);
      else if (tr === 'validate') relevant = siacGmailForReport_(entry, p, 'approver') || siacGmailForReport_(entry, p, 'coordination');
      else if (tr === 'return' || tr === 'approve' || tr === 'consolidate') {
        relevant = siacGmailForReport_(entry, p, 'coordination') || siacGmailForReport_(entry, p, 'approver');
      }
      if (relevant) {
        addForPrincipal(p, `rep-tr:${entry.report.id}:${receipt.editionId}:${receipt.revision}:${tr}:${p.id}`, 'report_transition', null);
      }
    }
  }
  return notices;
}

function siac43PostCommitMail42_(runtime, action, payload, receipt) {
  if (!runtime?.mail?.enabled?.() || !['siac42DeadlineRequest', 'siac42DeadlineDecide'].includes(action)) return;
  const notices = runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const state = siacReplay_(events);
    const entry = state.reports.get(payload?.reportId);
    if (!entry) return [];
    const redact = siacGmailText_(runtime.config);
    const progName = redact(typeof state.programs.get(entry.report.programId)?.name === 'string' ? state.programs.get(entry.report.programId).name : '');
    const repTitle = redact(typeof entry.report.title === 'string' ? entry.report.title : '');
    const out = [];
    if (action === 'siac42DeadlineRequest') {
      for (const p of registry.principals.values()) {
        if (p.active === true && p.email && siacGmailGrant_(p, 'admin')) {
          out.push({
            dedupeKey: `dl-req:${entry.report.id}:${payload.sectionId}:${receipt.requestId}:${p.id}`,
            toEmail: p.email,
            type: 'deadline_request',
            programName: progName,
            reportTitle: repTitle,
            dueDate: payload.newDueDate ?? null,
          });
        }
      }
    } else if (action === 'siac42DeadlineDecide') {
      const projected = siac42DeadlinesProject_(siac42DeadlineSnapshot_(entry, payload.sectionId));
      const req = projected.requests.find(r => r.requestId === payload.requestId);
      if (req) {
        for (const p of registry.principals.values()) {
          if (p.active === true && p.email && p.journalActorKey === req.requestedBy &&
              (siac42HierarchyAuthorGrant_(entry, p, payload.sectionId) || siacGmailForReport_(entry, p, 'coordination'))) {
            out.push({
              dedupeKey: `dl-dec:${entry.report.id}:${payload.sectionId}:${req.requestId}:${req.status}`,
              toEmail: p.email,
              type: 'deadline_decision',
              programName: progName,
              reportTitle: repTitle,
              dueDate: req.newDueDate ?? null,
            });
          }
        }
      }
    }
    return out;
  });
  if (notices.length) siac43DispatchMailNotices_(runtime, notices);
}

function siac43ProjectNotifications_({ state, registry, principal: rawPrincipal, notifyState, nowMs, text }) {
  const principal = siac43PrincipalWithAliases_(state, rawPrincipal);
  const safeText = typeof text === 'function' ? text : value => value;
  const atMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const todayBogota = siac43BogotaDate_(atMs);
  const deadlineCreatedIso = new Date(Math.min(Date.parse(`${todayBogota}T05:00:00.000Z`), atMs)).toISOString();
  const isAdmin = siacGmailGrant_(principal, 'admin');
  const readSet = new Set(notifyState?.readKeys ?? []);
  const watermarkMs = notifyState?.watermarkAt ? Date.parse(notifyState.watermarkAt) : null;
  const byKey = new Map();

  const pushNotice = (item, legacyReadKey = null) => {
    if (!item || typeof item.dedupeKey !== 'string' || !item.dedupeKey) return;
    if (byKey.has(item.dedupeKey)) return;
    const createdMs = Date.parse(item.createdAt);
    const read = readSet.has(item.dedupeKey) || (legacyReadKey !== null && readSet.has(legacyReadKey)) ||
      (Number.isFinite(watermarkMs) && Number.isFinite(createdMs) && createdMs <= watermarkMs);
    byKey.set(item.dedupeKey, { ...item, read });
  };

  for (const entry of state.reports.values()) {
    if (entry.report.archived === true) continue;
    const wf = entry.workflow;
    if (!wf) continue;
    const edition = siacWorkflowCurrent_(wf);
    const editable = Boolean(edition && siacWorkflowEditable_(edition));
    const progId = entry.report.programId;
    const repId = entry.report.id;
    const progName = safeText(state.programs.get(progId)?.name ?? '');
    const repTitle = safeText(entry.report.title);
    const isCoord = siacGmailForReport_(entry, principal, 'coordination');
    const isReviewer = siacGmailReviewer_(entry, principal);
    const isApprover = siacGmailForReport_(entry, principal, 'approver');
    const hasAuthorRole = (principal.grants ?? []).some(g => g?.role === 'author' &&
      g.programId === progId && (g.reportId === undefined || g.reportId === repId));

    for (const section of entry.sections.values()) {
      const effStatus = siac43EffectiveStatus_(entry, section);
      const statusRec = wf.sectionStatuses?.get(section.id);
      const matrixMeta = wf.matrixAssignments?.get(section.id);
      const secTitle = safeText(section.title);
      const assignees = siacWorkflowAssignees_(section);
      const isDirectResponsible = (matrixMeta?.leaderId && matrixMeta.leaderId === principal.journalActorKey) ||
        (Array.isArray(matrixMeta?.supportIds) && matrixMeta.supportIds.includes(principal.journalActorKey)) ||
        assignees.includes(principal.journalActorKey);
      const isAuthorScope = siac42HierarchyAuthor_(entry, principal, section.id);
      const isRecipientForSection = isDirectResponsible || isAuthorScope;

      // 1) Asignación vigente dirigida a leaderId / supportIds / assignees
      if (isRecipientForSection && (isAuthorScope || siac42HierarchyAuthorGrant_(entry, principal, section.id) || isCoord)) {
        const assignEventId = wf.assignmentEvents?.get(section.id) ?? wf.activationEventId;
        const assignAt = matrixMeta?.at ?? edition?.submittedAt ?? wf.history?.[0]?.at ?? entry.report.createdAt ?? deadlineCreatedIso;
        pushNotice({
          dedupeKey: `assign:${repId}:${section.id}:${assignEventId}`,
          type: 'assignment',
          severity: (matrixMeta?.priority ?? section.priority) === 'alta' ? 'warning' : 'info',
          title: `Asignación: ${secTitle}`,
          summary: `${progName ? progName + ' · ' : ''}${repTitle}${section.dueDate ? ' (vence ' + section.dueDate + ')' : ''}`,
          createdAt: assignAt,
          target: { tab: 'tasks', programId: progId, reportId: repId, sectionId: section.id },
        });
      }

      // 2) Sección en revisión -> reviewer designado y coordinación (excluyendo autores)
      if (editable && effStatus === 'en_revision' && (isReviewer || isCoord)) {
        const authors = siac43SectionAuthors_(entry, section.id);
        const isOwn = authors.has(principal.journalActorKey) ||
          siac42HierarchyAssigned_(entry, principal.journalActorKey, section.id);
        if (!isOwn) {
          const submittedAt = statusRec?.submittedAt ?? statusRec?.at ?? wf.history?.[0]?.at ?? entry.report.createdAt ?? deadlineCreatedIso;
          pushNotice({
            dedupeKey: `sec-sub:${repId}:${section.id}:${submittedAt}`,
            type: 'section_submitted',
            severity: 'info',
            title: `En revisión: ${secTitle}`,
            summary: `${progName ? progName + ' · ' : ''}${repTitle}`,
            createdAt: submittedAt,
            target: { tab: 'review', programId: progId, reportId: repId, sectionId: section.id },
          });
        }
      }

      // 3) Vencimientos próximos / vencidos (America/Bogota) para leaderId, supportIds y coordination
      if (editable && effStatus !== 'aprobado' && section.dueDate && (isCoord || isAuthorScope)) {
        const daysRemaining = siac43DiffCalendarDays_(todayBogota, section.dueDate);
        if (daysRemaining !== null && daysRemaining < 0) {
          pushNotice({
            dedupeKey: `dl-over:${repId}:${section.id}:${section.dueDate}`,
            type: 'deadline_overdue',
            severity: 'danger',
            title: `Plazo vencido: ${secTitle}`,
            summary: `${progName ? progName + ' · ' : ''}Venció el ${section.dueDate}`,
            createdAt: deadlineCreatedIso,
            target: { tab: 'deadlines', programId: progId, reportId: repId, sectionId: section.id },
          });
        } else if (daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= 7) {
          pushNotice({
            dedupeKey: `dl-soon:${repId}:${section.id}:${section.dueDate}`,
            type: 'deadline_due_soon',
            severity: 'warning',
            title: `Plazo próximo: ${secTitle}`,
            summary: `${progName ? progName + ' · ' : ''}Vence el ${section.dueDate}`,
            createdAt: deadlineCreatedIso,
            target: { tab: 'deadlines', programId: progId, reportId: repId, sectionId: section.id },
          });
        }
      }
    }

    // 4) Decisiones de sección (section_returned / section_approved) y transiciones de informe (report_transition)
    for (const item of wf.history ?? []) {
      if (item.action === 'siac43SectionDecision' &&
          (item.status === 'requiere_ajustes' || item.status === 'aprobado') && item.sectionId) {
        const sec = entry.sections.get(item.sectionId);
        if (!sec) continue;
        const secTitle = safeText(sec.title);
        const mMeta = wf.matrixAssignments?.get(item.sectionId);
        const hasAuthorGrant = siac42HierarchyAuthorGrant_(entry, principal, item.sectionId);
        const isDirectResp = (mMeta?.leaderId && mMeta.leaderId === principal.journalActorKey) ||
          (Array.isArray(mMeta?.supportIds) && mMeta.supportIds.includes(principal.journalActorKey)) ||
          siacWorkflowAssignees_(sec).includes(principal.journalActorKey);
        const isSecResp = (isDirectResp && hasAuthorGrant) ||
          siac42HierarchyAuthor_(entry, principal, item.sectionId);
        if ((isSecResp || isCoord) && item.actor !== principal.journalActorKey) {
          const isReturn = item.status === 'requiere_ajustes';
          pushNotice({
            dedupeKey: `sec-dec:${repId}:${item.sectionId}:${item.revision}:${item.status}`,
            type: isReturn ? 'section_returned' : 'section_approved',
            severity: isReturn ? 'warning' : 'success',
            title: isReturn ? `Ajustes requeridos: ${secTitle}` : `Sección aprobada: ${secTitle}`,
            summary: `${progName ? progName + ' · ' : ''}${repTitle}`,
            createdAt: item.at || new Date(atMs).toISOString(),
            target: { tab: 'section', programId: progId, reportId: repId, sectionId: item.sectionId },
          });
        }
      } else if (item.action === 'workflowTransition' &&
          ['submit', 'return', 'validate', 'approve', 'consolidate'].includes(item.transition) &&
          item.actor !== principal.journalActorKey) {
        const tr = item.transition;
        const transitionLabels = {
          submit: 'enviado a revisión',
          validate: 'validado',
          return: 'devuelto',
          approve: 'aprobado',
          consolidate: 'consolidado',
        };
        let visibleToRole = false;
        if (tr === 'submit') visibleToRole = isReviewer || isApprover;
        else if (tr === 'validate') visibleToRole = isApprover || isCoord;
        else if (tr === 'return') visibleToRole = isCoord || hasAuthorRole;
        else if (tr === 'approve' || tr === 'consolidate') visibleToRole = isCoord || isReviewer || hasAuthorRole;
        if (visibleToRole) {
          pushNotice({
            dedupeKey: `rep-tr:${repId}:${item.editionId}:${item.revision}:${tr}`,
            type: 'report_transition',
            severity: tr === 'return' ? 'warning' : (tr === 'approve' || tr === 'consolidate') ? 'success' : 'info',
            title: `Informe ${transitionLabels[tr] || 'actualizado'}: ${repTitle}`,
            summary: `${progName ? progName + ' · ' : ''}Estado actualizado`,
            createdAt: item.at || new Date(atMs).toISOString(),
            target: { tab: 'report', programId: progId, reportId: repId, sectionId: null },
          });
        }
      } else if ((item.action === 'workflowAssign' || item.action === 'assignSection') && item.sectionId) {
        const sec = entry.sections.get(item.sectionId);
        if (sec && Array.isArray(item.assignees) && item.assignees.includes(principal.journalActorKey) &&
            siac42HierarchyAuthor_(entry, principal, item.sectionId)) {
          const assignEventId = wf.assignmentEvents?.get(item.sectionId) ?? String(item.revision);
          pushNotice({
            dedupeKey: `assign:${repId}:${item.sectionId}:${assignEventId}`,
            type: 'assignment',
            severity: 'info',
            title: `Asignación: ${safeText(sec.title)}`,
            summary: `${progName ? progName + ' · ' : ''}${repTitle}`,
            createdAt: item.at || new Date(atMs).toISOString(),
            target: { tab: 'tasks', programId: progId, reportId: repId, sectionId: item.sectionId },
          });
        }
      }
    }

    // 5) Solicitudes y decisiones de prórroga
    if (wf.deadlineEvents) {
      for (const sectionId of wf.deadlineEvents.keys()) {
        const sec = entry.sections.get(sectionId);
        const secTitle = sec ? safeText(sec.title) : '';
        const projected = siac42DeadlinesProject_(siac42DeadlineSnapshot_(entry, sectionId));
        for (const req of projected.requests) {
          if (req.status === 'pending' && req.actionable && isAdmin) {
            pushNotice({
              dedupeKey: `dl-req:${repId}:${sectionId}:${req.requestId}`,
              type: 'deadline_request',
              severity: 'warning',
              title: `Solicitud de prórroga: ${secTitle}`,
              summary: `${progName ? progName + ' · ' : ''}Nueva fecha solicitada: ${req.newDueDate}`,
              createdAt: req.requestedAt || new Date(atMs).toISOString(),
              target: { tab: 'deadlines', programId: progId, reportId: repId, sectionId },
            });
          } else if ((req.status === 'approved' || req.status === 'rejected') &&
              req.requestedBy === principal.journalActorKey &&
              (siac42HierarchyAuthorGrant_(entry, principal, sectionId) || isCoord)) {
            pushNotice({
              dedupeKey: `dl-dec:${repId}:${sectionId}:${req.requestId}:${req.status}`,
              type: 'deadline_decision',
              severity: req.status === 'approved' ? 'success' : 'warning',
              title: req.status === 'approved' ? `Prórroga aprobada: ${secTitle}` : `Prórroga rechazada: ${secTitle}`,
              summary: `${progName ? progName + ' · ' : ''}${repTitle}`,
              createdAt: req.decidedAt || req.requestedAt || new Date(atMs).toISOString(),
              target: { tab: 'tasks', programId: progId, reportId: repId, sectionId },
            });
          }
        }
      }
    }
  }

  // 6) Transferencias de propiedad principal
  if (registry.ownershipTransfer && principal.id === registry.ownershipTransfer.toPrincipalId) {
    const tr = registry.ownershipTransfer;
    pushNotice({
      dedupeKey: `own-prop:${tr.requestId}`,
      type: 'owner_transfer_proposed',
      severity: 'warning',
      title: 'Propuesta de transferencia de administración principal',
      summary: 'Requiere su confirmación explícita para asumir la administración principal de SIAC.',
      createdAt: new Date(tr.proposedAt).toISOString(),
      target: { tab: 'admin', programId: null, reportId: null, sectionId: null },
    });
  }
  for (const tr of registry.transferHistory ?? []) {
    if (principal.id === tr.fromPrincipalId || principal.id === tr.toPrincipalId) {
      pushNotice({
        dedupeKey: `own-res:${tr.requestId}:${tr.decision}`,
        type: 'owner_transfer_resolved',
        severity: tr.decision === 'accepted' ? 'success' : 'info',
        title: tr.decision === 'accepted'
          ? 'Transferencia de administración principal aceptada'
          : 'Transferencia de administración principal cancelada',
        summary: 'El estado de la transferencia de administración fue actualizado.',
        createdAt: new Date(tr.at).toISOString(),
        target: { tab: 'admin', programId: null, reportId: null, sectionId: null },
      });
    }
  }

  // 7) Actualizaciones propagadas del modelo de evaluación a borradores activos
  for (const prop of state.model43?.draftPropagations ?? []) {
    for (const repRec of prop.affectedReports ?? []) {
      const entry = state.reports.get(repRec.reportId);
      if (!entry || entry.report.archived === true || !entry.workflow) continue;
      const edition = siacWorkflowCurrent_(entry.workflow);
      if (!edition || !siacWorkflowEditable_(edition)) continue;
      const isCoord = siacGmailForReport_(entry, principal, 'coordination');
      const touchedIds = [
        ...(repRec.updatedSectionIds ?? []),
        ...(repRec.addedSectionIds ?? []),
        ...(repRec.addedParentIds ?? []),
      ];
      const isAffectedAuthor = touchedIds.some(sid =>
        siac42HierarchyAuthor_(entry, principal, sid) ||
        siac42HierarchyAuthorGrant_(entry, principal, sid) ||
        siacWorkflowAssignees_(entry.sections.get(sid) ?? {}).includes(principal.journalActorKey));
      if (!isCoord && !isAffectedAuthor) continue;
      const progName = safeText(state.programs.get(entry.report.programId)?.name ?? '');
      const repTitle = safeText(entry.report.title);
      pushNotice({
        dedupeKey: `model-upd:${prop.operationId}:${repRec.reportId}`,
        type: 'model_updated',
        severity: 'info',
        title: `Modelo de evaluación actualizado: ${repTitle}`,
        summary: `${progName ? progName + ' · ' : ''}${repRec.updatedCount ?? 0} actualizadas, ${repRec.addedCount ?? 0} nuevas`,
        createdAt: prop.at || new Date(atMs).toISOString(),
        target: { tab: 'report', programId: entry.report.programId, reportId: entry.report.id, sectionId: repRec.focusSectionId ?? null },
      });
    }
  }

  // 8) Solicitudes de autorización de programas académicos (doble autorización de Planeación)
  const gov = state.programGov43;
  if (gov && gov.requests instanceof Map) {
    const isEligibleApprover = siac43EligibleProgramApprovers_(state, registry).some(p => p.id === principal.id);
    const designation = gov.approverDesignations.get(principal.id);
    const lastRemovalOrder = gov.approverRemovalOrders.get(principal.id) ?? -1;
    const kindLabels = {
      create: 'Creación',
      update: 'Actualización',
      archive: 'Archivado',
      restore: 'Restauración',
    };
    for (const req of gov.requests.values()) {
      const isRequester = siac43IsProgramRequester_(req, principal);
      const progLabel = safeText(
        req.payload?.name ||
        (req.programId ? (state.programs.get(req.programId)?.name || '') : '') ||
        req.programId ||
        'Programa académico'
      );
      if (req.status === 'pendiente_autorizacion' && isEligibleApprover && !isRequester) {
        // Una designación continua conserva el aviso previo; una incorporación posterior
        // expone esta revisión por primera vez en el tramo actual de designación.
        const lateDesignation = designation && designation.order > req.pendingOrder;
        const revisionKey = `prog-req-pend:${req.requestId}:rev:${req.revision || 1}`;
        // El acuse v1 no tiene fecha: solo es atribuible si esta revisión no tuvo un tramo previo.
        const legacyReadKey = lateDesignation && lastRemovalOrder < req.pendingOrder ? revisionKey : null;
        pushNotice({
          dedupeKey: lateDesignation ? `${revisionKey}:designation:${designation.id}` : revisionKey,
          type: 'program_request_pending',
          severity: 'warning',
          title: `Autorización pendiente: ${progLabel}`,
          summary: `${kindLabels[req.kind] || 'Solicitud'} de programa requiere segunda aprobación de Planeación`,
          createdAt: lateDesignation ? designation.at : req.updatedAt || req.createdAt || new Date(atMs).toISOString(),
          target: {
            tab: 'admin',
            subTab: 'program-requests',
            programId: req.programId || null,
            reportId: null,
            sectionId: null,
            requestId: req.requestId,
          },
        }, legacyReadKey);
      } else if (['aprobada', 'rechazada', 'requiere_ajustes'].includes(req.status) && isRequester) {
        const resLabel = req.status === 'aprobada'
          ? 'aprobada'
          : req.status === 'rechazada'
            ? 'rechazada'
            : 'devuelta para ajustes';
        pushNotice({
          dedupeKey: `prog-req-dec:${req.requestId}:${req.status}:rev:${req.revision || 1}`,
          type: 'program_request_decided',
          severity: req.status === 'aprobada' ? 'success' : 'warning',
          title: `Solicitud de programa ${resLabel}: ${progLabel}`,
          summary: req.observation ? safeText(req.observation) : 'Resuelta por el segundo aprobador de Planeación.',
          createdAt: req.decidedAt || req.updatedAt || new Date(atMs).toISOString(),
          target: {
            tab: 'admin',
            subTab: 'program-requests',
            programId: req.resultingProgramId || req.programId || null,
            reportId: null,
            sectionId: null,
            requestId: req.requestId,
          },
        });
      }
    }
  }

  const notifications = [...byKey.values()].sort((a, b) => {
    if (a.read !== b.read) return a.read ? 1 : -1;
    const aOver = a.type === 'deadline_overdue' ? 0 : 1;
    const bOver = b.type === 'deadline_overdue' ? 0 : 1;
    if (aOver !== bOver) return aOver - bOver;
    const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0;
  });

  return {
    unreadCount: notifications.filter(n => !n.read).length,
    notifications,
  };
}

function siac43NotificationsListRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, [])) siacInput_('la solicitud');
  const result = runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const state = siacReplay_(events);
    const text = siacGmailText_(runtime.config);
    const notifyState = runtime.notifyState.readFor(principal.id);
    const projected = siac43ProjectNotifications_({
      state, registry, principal, notifyState, nowMs: Date.now(), text,
    });
    checkSession();
    return projected;
  });
  try {
    if (runtime.mailQueue && runtime.mail?.enabled?.()) {
      const cache = CacheService.getScriptCache();
      const key = 'siac43:mail:retry-check';
      if (!cache.get(key)) {
        cache.put(key, '1', 120);
        siac43DispatchMailNotices_(runtime, []);
      }
    }
  } catch (_) {
    // The durable queue retains pending notices for the next attempt.
  }
  return result;
}

function siac43NotifyAckRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, ['dedupeKey']) ||
      typeof payload.dedupeKey !== 'string' || !payload.dedupeKey.trim() || payload.dedupeKey.length > 256) {
    siacInput_('la clave de notificación');
  }
  const dedupeKey = payload.dedupeKey.trim();
  return runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const state = siacReplay_(events);
    const text = siacGmailText_(runtime.config);
    const current = runtime.notifyState.readFor(principal.id);
    const prevKeys = Array.isArray(current.readKeys) ? current.readKeys : [];
    const nextKeys = prevKeys.includes(dedupeKey) ? prevKeys : [...prevKeys, dedupeKey].slice(-48);
    const saved = prevKeys.includes(dedupeKey)
      ? current
      : runtime.notifyState.writeFor(principal.id, {
        v: 1,
        principalId: principal.id,
        watermarkAt: current.watermarkAt ?? null,
        readKeys: nextKeys,
      });
    const projected = siac43ProjectNotifications_({
      state, registry, principal, notifyState: saved, nowMs: Date.now(), text,
    });
    checkSession();
    return {
      dedupeKey,
      unreadCount: projected.unreadCount,
      notifications: projected.notifications,
    };
  });
}

function siac43NotifyMarkAllRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, ['watermarkAt'])) {
    siacInput_('la marca de lectura');
  }
  const nowMs = Date.now();
  let watermarkAt;
  if (payload.watermarkAt === undefined || payload.watermarkAt === null || payload.watermarkAt === '') {
    watermarkAt = new Date(nowMs).toISOString();
  } else if (typeof payload.watermarkAt === 'string' && Number.isFinite(Date.parse(payload.watermarkAt))) {
    watermarkAt = new Date(Date.parse(payload.watermarkAt)).toISOString();
  } else {
    siacInput_('la fecha de marca de lectura');
  }
  return runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const state = siacReplay_(events);
    const text = siacGmailText_(runtime.config);
    runtime.notifyState.readFor(principal.id);
    const saved = runtime.notifyState.writeFor(principal.id, {
      v: 1,
      principalId: principal.id,
      watermarkAt,
      readKeys: [],
    });
    const projected = siac43ProjectNotifications_({
      state, registry, principal, notifyState: saved, nowMs, text,
    });
    checkSession();
    return {
      watermarkAt: saved.watermarkAt,
      unreadCount: projected.unreadCount,
      notifications: projected.notifications,
    };
  });
}

function siac43MyWorkspaceRpc_(runtime, payload, token) {
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, ['includeBundle', 'includeModel', 'includeAdministration', 'reportId', 'scope'])) siacInput_('la solicitud');
  if (siacOwn_(payload, 'includeBundle') && payload.includeBundle !== undefined && typeof payload.includeBundle !== 'boolean') {
    siacInput_('la solicitud');
  }
  const includeBundle = payload.includeBundle === true;
  if (payload.includeModel !== undefined && typeof payload.includeModel !== 'boolean') siacInput_('la solicitud');
  if (payload.includeAdministration !== undefined && typeof payload.includeAdministration !== 'boolean') siacInput_('la solicitud');
  const includeAdministration = payload.includeAdministration !== false;
  const includeModel = includeAdministration && payload.includeModel !== false;
  const reportId = payload.reportId === undefined ? null : siacLabel_(payload.reportId, 'el informe');
  const scope = payload.scope;
  if (scope === 'revision' ? !reportId : scope !== undefined &&
      (reportId || !['reports', 'programs', 'review', 'administration'].includes(scope))) siacInput_('la vista solicitada');
  const workspaceResult = runtime.journalTransaction((events, _append, store) => {
    const rawRegistry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, rawRegistry);
    const rawPrincipal = checkSession();
    const state = siacReplay_(events);
    if (scope === 'revision') {
      const access = siacGmailAuthorize_(state, rawRegistry, rawPrincipal, 'workflowGet', { reportId });
      checkSession();
      return {
        source: access.frozen ? 'frozen' : 'live',
        editionId: access.edition?.editionId ?? null,
        revision: access.entry.workflow?.revision ?? null,
      };
    }
    const principal = siac43PrincipalWithAliases_(state, rawPrincipal);
    const registry = siac43RegistryWithAliases_(state, rawRegistry);
    const text = siacGmailText_(runtime.config);
    const isAdmin = siacGmailGrant_(principal, 'admin');
    const canAssignGlobal = siac44HasCap_(principal, 'assign');
    const canReviewGlobal = siac44HasCap_(principal, 'review');
    const canReportsGlobal = siac44HasCap_(principal, 'reports');
    const canModelGlobal = siac44HasCap_(principal, 'model');
    const canUsersGlobal = siac44HasCap_(principal, 'users');
    const canProgramsGlobal = siac44HasCap_(principal, 'programs');
    if (scope === 'programs' && (!isAdmin || (!canProgramsGlobal && !canUsersGlobal))) siacNotFound_();
    if (scope === 'administration' && !isAdmin) siacNotFound_();
    const administration = programGovernance => ({
      ...(canUsersGlobal ? { users: siac43UsersListDto_(rawRegistry, rawPrincipal, text, '') } : {}),
      ...(canReportsGlobal || canAssignGlobal || canUsersGlobal
        ? { planningReports: siac42PlanningReports_(state, text, siac43ReportOrigins_(events)) } : {}),
      ...(canModelGlobal && includeModel ? { model: siac43ModelGetDto_(state, rawRegistry, text) } : {}),
      ...(programGovernance ? { programGovernance } : {}),
    });
    if (scope === 'administration') {
      const governance = canProgramsGlobal || canUsersGlobal
        ? siac43ProgramGovernanceDto_(state, rawRegistry, rawPrincipal, text) : null;
      const result = administration(governance);
      checkSession();
      return result;
    }
    const canCreateAnyReport = canReportsGlobal ||
      [...state.programs.values()].some(prog => prog.archived !== true && siacGmailGrant_(principal, 'coordination', prog.id)) ||
      (principal.grants ?? []).some(g => g?.role === 'coordination');
    const coordinationProgramIds = new Set();
    const allowedProgramIds = isAdmin ? null : new Set();
    if (allowedProgramIds) {
      if (principal.active === true) {
        for (const grant of (principal.grants ?? [])) {
          if (!grant || !grant.programId) continue;
          const canonicalPid = state.programAliases?.get(grant.programId) || grant.programId;
          if (state.programs.get(canonicalPid)?.archived === true) continue;
          if (['coordination', 'reviewer', 'approver', 'author', 'reader', 'consultor', 'autor'].includes(grant.role)) {
            allowedProgramIds.add(canonicalPid);
          }
          if (grant.role === 'coordination' && grant.sectionId === undefined) {
            coordinationProgramIds.add(canonicalPid);
          }
        }
      }
      for (const entry of state.reports.values()) {
        if (entry.report.archived === true) continue;
        const wf = entry.workflow;
        const edition = wf && siacWorkflowCurrent_(wf);
        const hasAccessCandidate =
          siacGmailForReport_(entry, principal, 'coordination') ||
          Boolean(wf && siacGmailReviewer_(entry, principal)) ||
          siacGmailForReport_(entry, principal, 'approver') ||
          siacGmailForReport_(entry, principal, 'consultor') ||
          (siacGmailForReport_(entry, principal, 'reader') && siacGmailApproved_(edition)) ||
          [...entry.sections.values()].some(sec =>
            Boolean(wf && siac42HierarchyAuthor_(entry, principal, sec.id)) ||
            Boolean(siacGmailGrant_(principal, 'consultor', entry.report.programId, entry.report.id, sec.id)) ||
            Boolean(siacGmailApproved_(edition) && siacGmailGrant_(principal, 'reader', entry.report.programId, entry.report.id, sec.id))
          );
        if (hasAccessCandidate) allowedProgramIds.add(entry.report.programId);
      }
    }
    const catalog = siac43CatalogPayload_(text, state, isAdmin, {
      allowedProgramIds,
      canCreateAnyReport,
      coordinationProgramIds,
      registry: rawRegistry,
    });
    const nowMs = Date.now();
    const todayBogota = siac43BogotaDate_(nowMs);
    const actorDirectory = new Map();
    for (const person of registry.principals.values()) {
      actorDirectory.set(person.journalActorKey, {
        fullName: text(person.fullName || person.name || person.email),
        email: person.email,
        areaId: person.areaId || '',
      });
    }

    const roleSet = new Set((principal.grants ?? []).map(g => g.role));
    const profiles = siac44CumulativeProfiles_(principal.grants);
    const isOwnerAdmin = siac43IsOwnerAdmin_(principal, registry);
    const profile = {
      principalId: principal.id,
      email: principal.email,
      fullName: text(principal.fullName || principal.name || ''),
      areaId: principal.areaId || '',
      roles: profiles,
      cumulativeProfiles: profiles,
      scopeCapabilities: {
        coordinate: roleSet.has('coordination'),
        review: roleSet.has('coordination') || roleSet.has('reviewer') || roleSet.has('approver'),
      },
      capabilities: {
        reports: canReportsGlobal,
        model: canModelGlobal,
        users: canUsersGlobal,
        assign: canAssignGlobal,
        review: canReviewGlobal,
        programs: canProgramsGlobal,
      },
      isAdmin,
      canAccessAdministration: isAdmin || profiles.includes('gestor_planeacion'),
      isOwnerAdmin,
    };

    const myTasks = [];
    const reviewQueue = [];
    const summaryPrograms = [];
    const overdueItems = [];
    const upcomingItems = [];
    const archivedReports = [];

    for (const entry of state.reports.values()) {
      if (reportId && entry.report.id !== reportId) continue;
      if (entry.report.archived === true) {
        if (isAdmin) {
          const archActor = siac43ResolveActor_(entry.report.archivedBy || '', rawRegistry, text);
          archivedReports.push({
            id: entry.report.id,
            programId: entry.report.programId,
            programName: text(state.programs.get(entry.report.programId)?.name ?? ''),
            title: text(entry.report.title),
            period: text(entry.report.period || ''),
            reportYear: entry.report.reportYear ?? null,
            macrostructureId: entry.report.macrostructureId,
            archivedAt: entry.report.archivedAt || null,
            archivedByName: archActor.actorName,
            archivedByEmail: archActor.actorEmail,
            archiveReason: entry.report.archiveReason ? text(entry.report.archiveReason) : '',
          });
        }
        continue;
      }
      if (scope === 'reports' || scope === 'programs') continue;
      const wf = entry.workflow;
      const edition = wf && siacWorkflowCurrent_(wf);
      const editableReport = Boolean(wf && siacWorkflowEditable_(edition));
      const progId = entry.report.programId;
      const repId = entry.report.id;
      const progMeta = catalog.programs.find(p => p.id === progId);
      const progName = text(progMeta?.name ?? state.programs.get(progId)?.name ?? '');
      const repTitle = text(entry.report.title);
      const isCoord = siacGmailForReport_(entry, principal, 'coordination');
      const isReviewer = Boolean(wf && siacGmailReviewer_(entry, principal));
      const isApprover = siacGmailForReport_(entry, principal, 'approver');
      const canReviewReport = canReviewGlobal || isCoord || isReviewer || isApprover;
      // The workspace walks the current sections below. A grant to a previous
      // frozen edition must never open the current correction draft.
      const frozenEd = edition?.snapshot && !editableReport ? edition : null;
      const fullReportAccess = canAssignGlobal || canReportsGlobal || canReviewGlobal ||
        siacGmailGrant_(principal, 'coordination', progId, repId) ||
        siacGmailGrant_(principal, 'consultor', progId, repId) ||
        Boolean(isReviewer && frozenEd && siacGmailMayDecide_(entry, frozenEd, principal)) ||
        Boolean(isApprover && frozenEd && ['Validado', 'Aprobado', 'Consolidado'].includes(frozenEd.state) &&
          siacGmailMayApprove_(entry, frozenEd, principal)) ||
        (siacGmailGrant_(principal, 'reader', progId, repId) && siacGmailApproved_(edition));
      const evidenceCounts = siac43EvidenceCounts_(entry);

      const statusCounts = {
        pendiente: 0,
        en_elaboracion: 0,
        en_revision: 0,
        aprobado: 0,
        requiere_ajustes: 0,
      };
      const factorBreakdown = [];
      const sectionDetails = [];
      const readerSectionDetails = [];
      const assignedSectionIds = new Set();
      const accessibleSectionIds = new Set();
      let reportOverdueCount = 0;
      let reportUpcomingCount = 0;

      const hasExplicitFactors = [...entry.sections.values()].some(sec => sec.kind === 'factor');
      const breakdownKind = hasExplicitFactors ? 'factor' : 'chapter';
      const childrenByParent = fullReportAccess ? siac43SectionChildren_(entry.sections) : null;
      const commentsBySection = siac43IndexSectionComments_(wf, actorDirectory, text, rawRegistry);

      for (const section of entry.sections.values()) {
        const effStatus = siac43EffectiveStatus_(entry, section);
        const isAssignedAuthor = Boolean(wf && siac42HierarchyAuthor_(entry, principal, section.id));
        const isSectionReader = Boolean(!fullReportAccess && (
          siacGmailGrant_(principal, 'consultor', progId, repId, section.id) ||
          (siacGmailApproved_(edition) && siacGmailGrant_(principal, 'reader', progId, repId, section.id))
        ));
        const mayReviewSection = editableReport && canReviewReport && effStatus === 'en_revision';
        if (!fullReportAccess && !isAssignedAuthor && !isSectionReader && !mayReviewSection) continue;
        const statusRec = wf?.sectionStatuses?.get(section.id);
        const evidenceCount = evidenceCounts.get(section.id) ?? 0;
        const matrixMeta = wf?.matrixAssignments?.get(section.id);
        const daysRemaining = section.dueDate ? siac43DiffCalendarDays_(todayBogota, section.dueDate) : null;
        const dueState = siac43DueState_(daysRemaining, effStatus);
        const priority = matrixMeta?.priority ?? section.priority ?? 'media';
        const createdAt = matrixMeta?.createdAt ?? matrixMeta?.at ?? null;
        const leaderKey = matrixMeta?.leaderId ?? section.leaderId ?? siacWorkflowAssignees_(section)[0] ?? null;
        const supportKeys = matrixMeta?.supportIds ?? section.supportIds ?? siacWorkflowAssignees_(section).slice(1);
        const leaderName = leaderKey ? (actorDirectory.get(leaderKey)?.fullName ?? '') : '';
        const supportNames = supportKeys.map(k => actorDirectory.get(k)?.fullName ?? '').filter(Boolean);
        const assignmentHistory = (matrixMeta?.history ?? []).map(h => {
          const hLeaderName = h.leaderId ? (actorDirectory.get(h.leaderId)?.fullName ?? '') : '';
          const hSupportNames = (h.supportIds ?? []).map(k => actorDirectory.get(k)?.fullName ?? '').filter(Boolean);
          const hActorResolved = siac43ResolveActor_(h.actor || '', rawRegistry, text);
          return {
            at: h.at,
            actorName: hActorResolved.actorName,
            actorEmail: hActorResolved.actorEmail,
            summary: hLeaderName
              ? `Líder: ${hLeaderName}${hSupportNames.length ? ' · Apoyo: ' + hSupportNames.join(', ') : ''}`
              : 'Asignación actualizada',
            dueDate: h.dueDate ?? null,
            priority: h.priority ?? 'media',
            leaderName: hLeaderName,
            supportNames: hSupportNames,
          };
        });
        const comments = commentsBySection.get(section.id) ?? [];

        if (isAssignedAuthor) assignedSectionIds.add(section.id);
        if (fullReportAccess || isAssignedAuthor || isSectionReader) {
          accessibleSectionIds.add(section.id);
          if (siacOwn_(statusCounts, effStatus)) statusCounts[effStatus]++;
          if (editableReport) {
            if (dueState === 'overdue') reportOverdueCount++;
            else if (dueState === 'upcoming') reportUpcomingCount++;
          }
        }

        const inDeadlineScope = editableReport && ((fullReportAccess && (isAdmin || isCoord)) || isAssignedAuthor);
        if (inDeadlineScope && (dueState === 'overdue' || dueState === 'upcoming')) {
          const dlItem = {
            programId: progId,
            programName: progName,
            reportId: repId,
            reportTitle: repTitle,
            sectionId: section.id,
            sectionTitle: text(section.title),
            dueDate: section.dueDate,
            daysRemaining,
            status: effStatus,
            priority,
            pathLabel: siac43BuildPathLabel_(catalog, entry, section.id, text),
          };
          if (dueState === 'overdue') overdueItems.push(dlItem);
          else upcomingItems.push(dlItem);
        }

        if (fullReportAccess && canReviewReport) {
          sectionDetails.push({
            sectionId: section.id,
            status: effStatus,
            assignedToMe: isAssignedAuthor,
            observation: statusRec?.observation ? text(statusRec.observation) : '',
            dueDate: section.dueDate ?? null,
            daysRemaining,
            dueState,
            priority,
            createdAt,
            leaderName,
            supportNames,
            assignmentHistory,
            comments,
            matrixAreaId: matrixMeta?.areaId ?? section.matrixAreaId ?? '',
            matrixAspectIds: matrixMeta?.aspectIds ?? section.matrixAspectIds ?? [],
          });
        } else if (!fullReportAccess && isSectionReader) {
          readerSectionDetails.push({
            sectionId: section.id,
            title: text(section.title),
            status: effStatus,
            dueDate: section.dueDate ?? null,
          });
        }

        if (fullReportAccess && section.kind === breakdownKind) {
          const subtreeIds = siac43FactorSubtreeIds_(entry, section.id, childrenByParent);
          const fCounts = {
            pendiente: 0,
            en_elaboracion: 0,
            en_revision: 0,
            aprobado: 0,
            requiere_ajustes: 0,
          };
          let fOverdue = 0;
          let fUpcoming = 0;
          let fEvidence = 0;
          for (const nodeId of subtreeIds) {
            const nodeSec = entry.sections.get(nodeId);
            if (!nodeSec) continue;
            const nodeStatus = siac43EffectiveStatus_(entry, nodeSec);
            if (siacOwn_(fCounts, nodeStatus)) fCounts[nodeStatus]++;
            fEvidence += evidenceCounts.get(nodeId) ?? 0;
            if (editableReport && nodeSec.dueDate) {
              const nodeDays = siac43DiffCalendarDays_(todayBogota, nodeSec.dueDate);
              const nodeDueState = siac43DueState_(nodeDays, nodeStatus);
              if (nodeDueState === 'overdue') fOverdue++;
              else if (nodeDueState === 'upcoming') fUpcoming++;
            }
          }
          const fPct = siac43ComputeProgressPct_(fCounts, subtreeIds.length);
          factorBreakdown.push({
            sectionId: section.id,
            title: text(section.title),
            status: effStatus,
            dueDate: section.dueDate ?? null,
            evidenceCount: fEvidence,
            totalSections: subtreeIds.length,
            counts: fCounts,
            approvedPct: fPct.approvedPct,
            progressPct: fPct.progressPct,
            overdueCount: fOverdue,
            upcomingCount: fUpcoming,
          });
        }

        const isMyTask = editableReport && isAssignedAuthor;
        if (isMyTask) {
          myTasks.push({
            programId: progId,
            programName: progName,
            facultyId: progMeta?.facultyId ?? '',
            facultyName: text(progMeta?.facultyName ?? ''),
            levelId: progMeta?.levelId ?? '',
            levelName: text(progMeta?.levelName ?? ''),
            reportId: repId,
            reportTitle: repTitle,
            editionId: edition.editionId,
            workflowRevision: wf.revision,
            sectionId: section.id,
            sectionTitle: text(section.title),
            kind: section.kind,
            sectionRevision: section.revision,
            dueDate: section.dueDate ?? null,
            daysRemaining,
            dueState,
            priority,
            createdAt,
            leaderName,
            supportNames,
            assignmentHistory,
            comments,
            status: effStatus,
            observation: statusRec?.observation ? text(statusRec.observation) : null,
            evidenceCount,
            pendingExtension: siac43PendingExtension_(entry, section.id),
            matrixAreaId: matrixMeta?.areaId ?? section.matrixAreaId ?? '',
            matrixAspectIds: matrixMeta?.aspectIds ?? section.matrixAspectIds ?? [],
            pathLabel: siac43BuildPathLabel_(catalog, entry, section.id, text),
          });
        }

        if (mayReviewSection) {
          const authors = siac43SectionAuthors_(entry, section.id);
          const isOwn = authors.has(principal.journalActorKey) ||
            siac42HierarchyAssigned_(entry, principal.journalActorKey, section.id);
          if (!isOwn) {
            const submitterResolved = siac43ResolveActor_(statusRec?.submittedBy || statusRec?.author || '', rawRegistry, text);
            reviewQueue.push({
              programId: progId,
              programName: progName,
              facultyId: progMeta?.facultyId ?? '',
              facultyName: text(progMeta?.facultyName ?? ''),
              reportId: repId,
              reportTitle: repTitle,
              editionId: edition.editionId,
              workflowRevision: wf.revision,
              sectionId: section.id,
              sectionTitle: text(section.title),
              sectionRevision: section.revision,
              content: text(section.content || ''),
              guidance: section.guidance ? text(section.guidance) : '',
              submittedByName: submitterResolved.actorName,
              submittedByEmail: submitterResolved.actorEmail,
              actorName: submitterResolved.actorName,
              actorEmail: submitterResolved.actorEmail,
              status: 'en_revision',
              submittedAt: statusRec?.submittedAt ?? statusRec?.at ?? null,
              evidenceCount,
              comments,
              pathLabel: siac43BuildPathLabel_(catalog, entry, section.id, text),
            });
          }
        }
      }

      const hasAccessToReport = fullReportAccess || accessibleSectionIds.size > 0;
      if (hasAccessToReport) {
        const rawHistory = wf?.history ?? [];
        const filteredHistory = fullReportAccess ? rawHistory : rawHistory.filter(item => {
          if (!assignedSectionIds.size) return false;
          if (item.sectionId) return assignedSectionIds.has(item.sectionId);
          if (Array.isArray(item.sectionIds)) return item.sectionIds.some(id => assignedSectionIds.has(id));
          return false;
        });
        const recentHistory = filteredHistory.slice(-30).map(item => {
          const resolvedActor = siac43ResolveActor_(item.actor || '', rawRegistry, text);
          const sec = item.sectionId ? entry.sections.get(item.sectionId) : null;
          return {
            action: item.action || item.transition || '',
            transition: item.transition || '',
            status: item.status || '',
            sectionTitle: sec ? text(sec.title) : '',
            actorName: resolvedActor.actorName,
            actorEmail: resolvedActor.actorEmail,
            at: item.at || null,
            observation: item.observation ? text(item.observation) : '',
          };
        });
        const totalProgramSections = fullReportAccess ? entry.sections.size : accessibleSectionIds.size;
        const progPct = siac43ComputeProgressPct_(statusCounts, totalProgramSections);
        summaryPrograms.push({
          programId: progId,
          programName: progName,
          facultyId: progMeta?.facultyId ?? '',
          facultyName: text(progMeta?.facultyName ?? ''),
          levelId: progMeta?.levelId ?? '',
          reportId: repId,
          reportTitle: repTitle,
          macrostructureId: entry.report.macrostructureId,
          editionId: edition?.editionId ?? null,
          workflowRevision: wf?.revision ?? 0,
          canManageAssignments: canAssignGlobal || isCoord,
          canAssign: (canAssignGlobal || isCoord) && editableReport,
          totalSections: totalProgramSections,
          counts: statusCounts,
          approvedPct: progPct.approvedPct,
          progressPct: progPct.progressPct,
          overdueCount: reportOverdueCount,
          upcomingCount: reportUpcomingCount,
          factors: fullReportAccess ? factorBreakdown : [],
          factorBreakdown: fullReportAccess ? factorBreakdown : [],
          sectionDetails: fullReportAccess ? sectionDetails : readerSectionDetails,
          history: recentHistory,
        });
      }
    }

    const facultyMap = new Map();
    for (const item of summaryPrograms) {
      const fKey = item.facultyId || 'sin-facultad';
      if (!facultyMap.has(fKey)) {
        facultyMap.set(fKey, {
          facultyId: item.facultyId,
          facultyName: item.facultyName,
          reportCount: 0,
          counts: { pendiente: 0, en_elaboracion: 0, en_revision: 0, aprobado: 0, requiere_ajustes: 0 },
        });
      }
      const agg = facultyMap.get(fKey);
      agg.reportCount++;
      for (const k of SIAC43_SECTION_STATUSES_) {
        agg.counts[k] += item.counts[k];
      }
    }

    if (reportId) {
      checkSession();
      return {
        reportId, myTasks, reviewQueue, summary: { programs: summaryPrograms },
        deadlinesSummary: { today: todayBogota, overdueItems, upcomingItems },
      };
    }
    if (scope === 'review') {
      checkSession();
      return { reviewQueue };
    }
    if (scope) {
      const list = siacGmailList_(state, principal, runtime.config);
      const reports = {
        list,
        archivedReports: isAdmin && canReportsGlobal ? archivedReports : [],
        ...(isAdmin && (canReportsGlobal || canAssignGlobal || canUsersGlobal)
          ? { planningReports: siac42PlanningReports_(state, text, siac43ReportOrigins_(events)) } : {}),
      };
      checkSession();
      if (scope === 'reports') return reports;
      const reportCounts = new Map();
      for (const report of list.reports) {
        reportCounts.set(report.programId, (reportCounts.get(report.programId) || 0) + 1);
      }
      return {
        ...reports,
        catalog,
        archivedPrograms: catalog.archivedPrograms || [],
        institutionalPrograms: catalog.programs.map(program => ({
          ...program,
          reportCount: reportCounts.get(program.id) || 0,
          canCreateReport: canReportsGlobal || siacGmailGrant_(principal, 'coordination', program.id),
          inJournal: state.programs.has(program.id),
        })),
        programGovernance: siac43ProgramGovernanceDto_(state, rawRegistry, rawPrincipal, text),
      };
    }

    const canAssignMatrix = canAssignGlobal || (principal.grants ?? []).some(g => g?.role === 'coordination');
    const assignableUsers = canAssignMatrix
      ? [...registry.principals.values()]
        .filter(person => person.status !== 'revoked')
        .map(person => ({
          id: person.id,
          fullName: text(person.fullName || person.name || 'Usuario'),
          areaId: person.areaId || '',
          status: person.status,
        }))
      : null;

    const visibleTransfer = registry.ownershipTransfer &&
      (registry.ownershipTransfer.fromPrincipalId === principal.id ||
       registry.ownershipTransfer.toPrincipalId === principal.id)
      ? siac43OwnershipTransferDto_(registry, text)
      : null;

    const notifyState = runtime.notifyState.readFor(principal.id);
    const notifyView = siac43ProjectNotifications_({
      state, registry, principal, notifyState, nowMs, text,
    });

    overdueItems.sort((a, b) => (a.daysRemaining ?? 0) - (b.daysRemaining ?? 0));
    upcomingItems.sort((a, b) => (a.daysRemaining ?? 0) - (b.daysRemaining ?? 0));

    const reportCountByProgram = new Map();
    for (const item of summaryPrograms) {
      reportCountByProgram.set(item.programId, (reportCountByProgram.get(item.programId) ?? 0) + 1);
    }
    const accessibleProgramIds = new Set([
      ...summaryPrograms.map(item => item.programId),
      ...reviewQueue.map(item => item.programId),
    ]);
    for (const entry of state.reports.values()) {
      if (entry.report.archived === true) continue;
      if (siacGmailForReport_(entry, principal, 'reviewer') || siacGmailForReport_(entry, principal, 'approver')) {
        accessibleProgramIds.add(entry.report.programId);
      }
    }
    const seenInstProgramIds = new Set();
    const institutionalPrograms = [];
    for (const prog of catalog.programs) {
      if (seenInstProgramIds.has(prog.id)) continue;
      seenInstProgramIds.add(prog.id);
      const isProgCoord = siacGmailGrant_(principal, 'coordination', prog.id);
      const canCreateReport = canReportsGlobal || isProgCoord;
      const hasAccessibleReport = accessibleProgramIds.has(prog.id);
      if (!isAdmin && !isProgCoord && !hasAccessibleReport) continue;
      institutionalPrograms.push({
        id: prog.id,
        name: prog.name,
        levelId: prog.levelId || '',
        levelName: prog.levelName || '',
        facultyId: prog.facultyId || '',
        facultyName: prog.facultyName || '',
        code: prog.code || '',
        campus: prog.campus || '',
        snies: prog.snies || '',
        origin: prog.origin || (state.programs.has(prog.id) ? 'custom' : 'official'),
        reportCount: reportCountByProgram.get(prog.id) ?? 0,
        canCreateReport,
        inJournal: state.programs.has(prog.id),
      });
    }
    institutionalPrograms.sort((a, b) => a.name.localeCompare(b.name, 'es'));

    const programGovernance = (isAdmin && includeAdministration && (canProgramsGlobal || canUsersGlobal))
      ? siac43ProgramGovernanceDto_(state, rawRegistry, rawPrincipal, text)
      : null;

    let bundle;
    if (includeBundle) {
      bundle = {
        reportBundle: true,
        list: siacGmailList_(state, principal, runtime.config),
        ...(isAdmin && includeAdministration ? administration(programGovernance) : {}),
      };
    }

    checkSession();
    return {
      profile,
      catalog,
      institutionalPrograms,
      statusCatalog: siac43StatusCatalog_(),
      myTasks,
      reviewQueue,
      summary: {
        faculties: [...facultyMap.values()],
        programs: summaryPrograms,
      },
      deadlinesSummary: {
        today: todayBogota,
        overdueCount: overdueItems.length,
        upcomingCount: upcomingItems.length,
        overdueItems,
        upcomingItems,
      },
      notifications: notifyView.notifications,
      unreadCount: notifyView.unreadCount,
      ...(isAdmin ? {
        ...(programGovernance ? { programGovernance } : {}),
        ...(canReportsGlobal ? { archivedReports } : {}),
        archivedPrograms: catalog.archivedPrograms || [],
      } : {}),
      ...(isAdmin && canModelGlobal && includeModel && typeof siac43ComputeModelReconciliation_ === 'function'
        ? { pendingReconciliationCount: bundle?.model?.pendingReconciliation.count ?? siac43ComputeModelReconciliation_(state).count }
        : {}),
      ...(visibleTransfer ? { ownershipTransfer: visibleTransfer } : {}),
      ...(assignableUsers ? { assignableUsers } : {}),
      ...(includeBundle ? { bundle } : {}),
    };
  });
  return workspaceResult;
}

function siac43StatusCatalog_() {
  return {
    sectionStatuses: [
      { id: 'pendiente', label: 'Pendiente', weight: SIAC43_SECTION_WEIGHTS_.pendiente, next: ['en_elaboracion', 'en_revision'], roles: ['author'] },
      { id: 'en_elaboracion', label: 'En elaboración', weight: SIAC43_SECTION_WEIGHTS_.en_elaboracion, next: ['en_revision'], roles: ['author'] },
      { id: 'en_revision', label: 'En revisión', weight: SIAC43_SECTION_WEIGHTS_.en_revision, next: ['requiere_ajustes', 'aprobado'], roles: ['coordination', 'reviewer', 'approver', 'admin'] },
      { id: 'requiere_ajustes', label: 'Requiere ajustes', weight: SIAC43_SECTION_WEIGHTS_.requiere_ajustes, next: ['en_elaboracion', 'en_revision'], roles: ['author'] },
      { id: 'aprobado', label: 'Aprobado', weight: SIAC43_SECTION_WEIGHTS_.aprobado, next: [], roles: ['coordination', 'reviewer', 'approver', 'admin'] },
    ],
    reportStates: [
      { id: 'Borrador', editable: true, transitions: [{ action: 'submit', to: 'Enviado', roles: ['coordination'] }] },
      { id: 'Devuelto', editable: true, transitions: [{ action: 'submit', to: 'Enviado', roles: ['coordination'] }] },
      {
        id: 'Enviado',
        editable: false,
        transitions: [
          { action: 'return', to: 'Devuelto', roles: ['reviewer'] },
          { action: 'validate', to: 'Validado', roles: ['reviewer'] },
        ],
      },
      { id: 'Validado', editable: false, transitions: [{ action: 'approve', to: 'Aprobado', roles: ['approver'] }] },
      {
        id: 'Aprobado',
        editable: false,
        transitions: [
          { action: 'consolidate', to: 'Consolidado', roles: ['coordination'] },
          { action: 'correct', to: 'Borrador', roles: ['coordination'] },
        ],
      },
      { id: 'Consolidado', editable: false, transitions: [{ action: 'correct', to: 'Borrador', roles: ['coordination'] }] },
    ],
  };
}

function siac43ValidateMatrixAssignmentInput_(entry, rawInput, registry, actorEmail, isGateway, state) {
  if (!siacObject_(rawInput) || !siacHasOnlyFields_(rawInput, ['assignments']) ||
      !Array.isArray(rawInput.assignments) || !rawInput.assignments.length || rawInput.assignments.length > 50) {
    siacInput_('las asignaciones de matriz');
  }
  const aspectCatalog = siac43AspectCatalog_(state);
  const effMatrix = typeof siac43EffectiveMatrix_ === 'function' ? siac43EffectiveMatrix_(state) : siac43MatrixData_();
  const factorCodes = new Set(effMatrix.factors.map(f => f.code));
  const maxAspects = typeof SIAC43_MAX_MATRIX_ASPECTS_ === 'number' ? SIAC43_MAX_MATRIX_ASPECTS_ : 250;
  const allowedItemKeys = [
    'sectionId', 'assignees', 'leaderId', 'supportIds', 'matrixFactorId',
    'characteristicId', 'dueDate', 'areaId', 'aspectIds', 'priority',
  ];
  const seenSections = new Set();
  const normalized = [];

  for (const item of rawInput.assignments) {
    if (!siacObject_(item) || Object.keys(item).some(k => !allowedItemKeys.includes(k))) {
      siacInput_('el elemento de asignación');
    }
    const sectionId = siacLabel_(item.sectionId, 'la sección');
    if (seenSections.has(sectionId) || !siac42HierarchyPath_(entry.report, entry.sections, sectionId)) {
      siacNotFound_();
    }
    seenSections.add(sectionId);

    const hasLeaderField = siacOwn_(item, 'leaderId');
    let assignees;
    let leaderKey = null;
    let supportKeys = null;
    let priorityValue = null;

    if (hasLeaderField) {
      if (isGateway && siacOwn_(item, 'assignees') && item.assignees !== undefined) {
        siacInput_('los responsables');
      }
      const rawSupports = item.supportIds === undefined ? [] : item.supportIds;
      if (!Array.isArray(rawSupports) || rawSupports.length > 31) siacInput_('los apoyos');
      if (isGateway) {
        if (!siacGmailValue32_(item.leaderId)) siacInput_('el identificador del líder');
        const leaderTarget = registry.principals.get(item.leaderId);
        if (!leaderTarget || leaderTarget.status === 'revoked' || leaderTarget.status === 'suspended') {
          siacFail_('FORBIDDEN', 'La persona líder seleccionada no está habilitada.');
        }
        if (leaderTarget.journalActorKey === entry.workflow.reviewerEmail) {
          siacFail_('CONFLICT', 'La persona revisora designada no puede ser asignada como líder.');
        }
        if (!siac43IsUserEligibleForSection_(entry, leaderTarget, sectionId)) {
          siacFail_('FORBIDDEN', 'La persona líder no tiene un ámbito compatible para esta sección.');
        }
        const resolvedSupports = [];
        const seenSupportIds = new Set();
        for (const spId of rawSupports) {
          if (!siacGmailValue32_(spId)) siacInput_('el identificador de apoyo');
          if (spId === item.leaderId) {
            siacFail_('CONFLICT', 'La persona líder no puede incluirse simultáneamente como apoyo.');
          }
          if (seenSupportIds.has(spId)) siacInput_('los apoyos duplicados');
          seenSupportIds.add(spId);
          const spTarget = registry.principals.get(spId);
          if (!spTarget || spTarget.status === 'revoked' || spTarget.status === 'suspended') {
            siacFail_('FORBIDDEN', 'La persona de apoyo seleccionada no está habilitada.');
          }
          if (spTarget.journalActorKey === entry.workflow.reviewerEmail) {
            siacFail_('CONFLICT', 'La persona revisora designada no puede ser asignada como apoyo.');
          }
          if (!siac43IsUserEligibleForSection_(entry, spTarget, sectionId)) {
            siacFail_('FORBIDDEN', 'La persona de apoyo no tiene un ámbito compatible para esta sección.');
          }
          resolvedSupports.push(spTarget.journalActorKey);
        }
        leaderKey = leaderTarget.journalActorKey;
        supportKeys = resolvedSupports;
        assignees = [leaderKey, ...supportKeys];
      } else {
        leaderKey = siacEmail_(item.leaderId);
        if (!leaderKey || leaderKey !== item.leaderId) siacInput_('el líder');
        supportKeys = rawSupports.map(siacEmail_);
        if (supportKeys.some((e, i) => !e || e !== rawSupports[i]) ||
            supportKeys.includes(leaderKey) ||
            new Set(supportKeys).size !== supportKeys.length) {
          siacInput_('los apoyos');
        }
        assignees = [leaderKey, ...supportKeys];
        if (!siacWorkflowEqual_(item.assignees, assignees)) siacInput_('los responsables');
      }
      priorityValue = item.priority === undefined || item.priority === null ? 'media' : item.priority;
      if (!['alta', 'media', 'baja'].includes(priorityValue)) siacInput_('la prioridad');
    } else {
      if (!Array.isArray(item.assignees) || item.assignees.length > 32) siacInput_('los responsables');
      if (isGateway) {
        const resolved = [];
        for (const pid of item.assignees) {
          if (!siacGmailValue32_(pid)) siacInput_('el identificador del responsable');
          const target = registry.principals.get(pid);
          const eligibleBound = target && target.active === true && siac42HierarchyAuthorGrant_(entry, target, sectionId);
          const eligiblePending = target && target.status === 'pending' && target.invitedByAdmin === true &&
            siac42HierarchyGrantedPath_(
              entry.report,
              (target.intendedGrants ?? []).filter(g => g?.role === 'author' && g.programId === entry.report.programId &&
                (g.reportId === undefined || g.reportId === entry.report.id)),
              siac42HierarchyPath_(entry.report, entry.sections, sectionId)
            );
          if (!target || (!eligibleBound && !eligiblePending) || target.journalActorKey === entry.workflow.reviewerEmail) {
            siacNotFound_();
          }
          resolved.push(target.journalActorKey);
        }
        assignees = [...new Set(resolved)].sort();
        if (assignees.length !== item.assignees.length) siacInput_('los responsables duplicados');
      } else {
        assignees = item.assignees.map(siacEmail_);
        if (assignees.some((e, i) => !e || e !== item.assignees[i]) || new Set(assignees).size !== assignees.length) {
          siacInput_('los responsables');
        }
        assignees.sort();
      }
      if (siacOwn_(item, 'priority') && item.priority !== undefined && item.priority !== null) {
        if (!['alta', 'media', 'baja'].includes(item.priority)) siacInput_('la prioridad');
        priorityValue = item.priority;
      }
    }

    const dueDate = siacDate_(item.dueDate);
    if (assignees.length) siac42AssignmentDate_({ assignees, dueDate });
    else if (dueDate !== null) siacInput_('el vencimiento sin responsables');

    const areaId = siac43ValidAreaId_(item.areaId ?? '');
    const rawAspects = item.aspectIds === undefined ? [] : item.aspectIds;
    if (!Array.isArray(rawAspects) || rawAspects.length > maxAspects) siacInput_('los aspectos');
    const aspectCodes = [];
    const seenAspects = new Set();
    for (const asp of rawAspects) {
      const code = siac43ResolveAspectCode_(asp, aspectCatalog, !isGateway);
      const aspDef = aspectCatalog.byCode.get(code);
      if (isGateway && aspDef && aspDef.active === false) {
        siacFail_('CONFLICT', 'Uno de los aspectos seleccionados está desactivado y no puede asignarse.');
      }
      if (seenAspects.has(code)) siacInput_('los aspectos duplicados');
      seenAspects.add(code);
      aspectCodes.push(code);
    }

    let matrixFactorId;
    if (siacOwn_(item, 'matrixFactorId') && item.matrixFactorId !== undefined && item.matrixFactorId !== null && item.matrixFactorId !== '') {
      matrixFactorId = String(item.matrixFactorId).trim().toUpperCase();
      if (isGateway ? !factorCodes.has(matrixFactorId) : !/^F\d{1,2}$/.test(matrixFactorId)) {
        siacInput_('el factor de matriz');
      }
    }
    let characteristicId;
    if (siacOwn_(item, 'characteristicId') && item.characteristicId !== undefined && item.characteristicId !== null && item.characteristicId !== '') {
      characteristicId = siacLabel_(item.characteristicId, 'la característica', 40);
    }

    const outItem = { sectionId, assignees, dueDate, areaId, aspectIds: aspectCodes };
    if (hasLeaderField) {
      outItem.leaderId = leaderKey;
      outItem.supportIds = supportKeys;
      outItem.priority = priorityValue;
    } else if (priorityValue !== null) {
      outItem.priority = priorityValue;
    }
    if (matrixFactorId !== undefined) outItem.matrixFactorId = matrixFactorId;
    if (characteristicId !== undefined) outItem.characteristicId = characteristicId;
    normalized.push(outItem);
  }
  return { assignments: normalized };
}

function siac43ValidateDecisionInput_(entry, rawInput) {
  if (!siacObject_(rawInput) || !siacHasOnlyFields_(rawInput, ['sectionId', 'status', 'observation', 'content', 'contentRevision'])) {
    siacInput_('la decisión de sección');
  }
  const sectionId = siacLabel_(rawInput.sectionId, 'la sección');
  if (!siac42HierarchyPath_(entry.report, entry.sections, sectionId)) siacNotFound_();
  const status = rawInput.status;
  if (typeof status !== 'string' || !['en_elaboracion', 'en_revision', 'aprobado', 'requiere_ajustes'].includes(status)) {
    siacInput_('el estado de sección');
  }
  const rawObs = rawInput.observation === undefined || rawInput.observation === null ? '' : rawInput.observation;
  if (!siacPlainText_(rawObs, 2000)) siacInput_('la observación');
  const observation = rawObs.trim();
  if (status === 'requiere_ajustes' && !observation) siacInput_('la observación obligatoria');
  const hasContent = siacOwn_(rawInput, 'content');
  if (hasContent !== siacOwn_(rawInput, 'contentRevision') || (hasContent && status !== 'en_revision')) {
    siacInput_('el contenido que se envía a revisión');
  }
  return { sectionId, status, observation, ...(hasContent ? {
    content: siacContent_(rawInput.content),
    contentRevision: siacWorkflowRevision_(rawInput.contentRevision),
  } : {}) };
}

function siac43ValidateSyncInput_(entry, rawInput, state, isGateway = true) {
  if (entry.report.macrostructureId !== 'alta-2025') {
    siacFail_('INVALID_STATE', 'La sincronización desde matriz aplica a informes alta-2025.');
  }
  if (!siacObject_(rawInput) ||
      !siacHasOnlyFields_(rawInput, ['matrixFactorId', 'targetSectionId', 'aspectEntries', 'mode'])) {
    siacInput_('la sincronización de matriz');
  }
  const altaMap = siac43Alta2025Map_();
  const factorStr = typeof rawInput.matrixFactorId === 'number'
    ? `F${rawInput.matrixFactorId}`
    : String(rawInput.matrixFactorId ?? '').trim().toUpperCase();
  const mapping = altaMap.mappings.find(m => m.factorCode === factorStr);
  if (!mapping) siacNotFound_();

  const targetSectionId = siacLabel_(rawInput.targetSectionId, 'la sección destino');
  const path = siac42HierarchyPath_(entry.report, entry.sections, targetSectionId);
  if (!path || !mapping.nodeIds.some(nodeId => path.has(nodeId))) siacNotFound_();

  const mode = rawInput.mode ?? 'append';
  if (!['append', 'replace'].includes(mode)) siacInput_('el modo de incorporación');

  const maxAspects = typeof SIAC43_MAX_MATRIX_ASPECTS_ === 'number' ? SIAC43_MAX_MATRIX_ASPECTS_ : 250;
  if (!Array.isArray(rawInput.aspectEntries) || !rawInput.aspectEntries.length || rawInput.aspectEntries.length > maxAspects) {
    siacInput_('los aspectos a incorporar');
  }
  const aspectCatalog = siac43AspectCatalog_(state);
  const seenAspects = new Set();
  const normalizedEntries = [];

  for (const item of rawInput.aspectEntries) {
    if (!siacObject_(item) || !siacHasOnlyFields_(item, ['aspectId', 'content', 'references'])) {
      siacInput_('el aspecto de matriz');
    }
    const aspectCode = siac43ResolveAspectCode_(item.aspectId, aspectCatalog, !isGateway);
    const aspectDef = aspectCatalog.byCode.get(aspectCode);
    if (seenAspects.has(aspectCode) || (isGateway && (!aspectDef || aspectDef.factorNumber !== mapping.factorNumber)) ||
        (!isGateway && aspectDef && aspectDef.factorNumber !== mapping.factorNumber)) {
      siacInput_('el aspecto de matriz');
    }
    if (isGateway && aspectDef.active === false) {
      siacFail_('CONFLICT', 'El aspecto seleccionado está desactivado y no puede sincronizarse.');
    }
    seenAspects.add(aspectCode);
    if (!siacPlainText_(item.content, 20000) || !item.content.trim()) {
      siacInput_('el contenido del aspecto');
    }
    const refs = item.references === undefined ? [] : item.references;
    if (!Array.isArray(refs) || refs.length > 20 || refs.some(r => !siacPlainText_(r, 300) || !r.trim())) {
      siacInput_('las referencias');
    }
    normalizedEntries.push({
      aspectId: aspectCode,
      content: item.content.trim(),
      references: refs.map(r => r.trim()),
    });
  }

  return {
    matrixFactorId: mapping.factorCode,
    targetSectionId,
    aspectEntries: normalizedEntries,
    mode,
  };
}

function siac43FormatSyncedContent_(existingContent, input, state) {
  const aspectCatalog = siac43AspectCatalog_(state);
  const blocks = input.aspectEntries.map(item => {
    const asp = aspectCatalog.byCode.get(item.aspectId);
    const header = `[${item.aspectId} — ${asp ? asp.characteristicName : 'Aspecto del modelo'}]`;
    const refLine = item.references.length ? `\nReferencias: ${item.references.join('; ')}` : '';
    return `${header}\n${item.content}${refLine}`;
  });
  const combined = blocks.join('\n\n');
  const next = input.mode === 'append' && existingContent && existingContent.trim()
    ? `${existingContent.trimEnd()}\n\n${combined}`
    : combined;
  return siac42Content_(next);
}

function siac43ValidateCreateProgramCommand_(rawPayload, skipTaxonomy = false) {
  const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43CreateProgram');
  if (!siacObject_(rawPayload) || !siacHasOnlyFields_(rawPayload, allowed)) {
    siacInput_('la solicitud');
  }
  const operationId = siacWorkflowUuid_(rawPayload.operationId, 'la operación');
  const name = siacLabel_(rawPayload.name, 'el nombre', 180);
  const normalizedKey = siac43NormalizeProgramKey_(name);
  if (!normalizedKey) siacInput_('el nombre');

  let levelId;
  let facultyId;
  if (skipTaxonomy) {
    if (typeof rawPayload.levelId !== 'string' || !rawPayload.levelId || rawPayload.levelId.length > 64 ||
        rawPayload.levelId.trim() !== rawPayload.levelId) {
      siacInput_('el nivel');
    }
    levelId = rawPayload.levelId;
    if (typeof rawPayload.facultyId !== 'string' || !rawPayload.facultyId || rawPayload.facultyId.length > 64 ||
        rawPayload.facultyId.trim() !== rawPayload.facultyId) {
      siacInput_('la facultad');
    }
    facultyId = rawPayload.facultyId;
  } else {
    const taxonomy = siac43Taxonomy_();
    if (typeof rawPayload.levelId !== 'string' || !taxonomy.levels.some(l => l.id === rawPayload.levelId)) {
      siacInput_('el nivel');
    }
    levelId = rawPayload.levelId;
    if (typeof rawPayload.facultyId !== 'string' || !taxonomy.faculties.some(f => f.id === rawPayload.facultyId)) {
      siacInput_('la facultad');
    }
    facultyId = rawPayload.facultyId;
  }

  const rawCode = siacLabel_(rawPayload.code, 'el código', 64, true);
  const code = rawCode ? rawCode : undefined;
  const rawCampus = siacLabel_(rawPayload.campus, 'el campus', 120, true);
  const campus = rawCampus ? rawCampus : undefined;
  const snies = siac43SniesValue_(rawPayload.snies, true);

  if (rawPayload.confirmSimilar !== undefined && typeof rawPayload.confirmSimilar !== 'boolean') {
    siacInput_('la confirmación de similitud');
  }
  const confirmSimilar = rawPayload.confirmSimilar === true;

  let justification;
  if (rawPayload.justification !== undefined) {
    const rawJust = siacLabel_(rawPayload.justification, 'la justificación', 500, !confirmSimilar);
    if (rawJust) justification = rawJust;
  }
  if (confirmSimilar && (!justification || justification.length < 10)) {
    siacInput_('la justificación (mínimo 10 caracteres)');
  }

  return {
    operationId,
    name,
    levelId,
    facultyId,
    ...(code !== undefined ? { code } : {}),
    ...(campus !== undefined ? { campus } : {}),
    ...(snies !== undefined ? { snies } : {}),
    ...(confirmSimilar ? { confirmSimilar: true } : {}),
    ...(justification !== undefined ? { justification } : {}),
  };
}

function siac43FormatProgramReceipt_(receipt, text, replayed) {
  const sanitize = typeof text === 'function' ? text : value => value;
  const safeName = sanitize(receipt.name);
  return {
    id: receipt.id,
    name: safeName,
    normalizedKey: siac43NormalizeProgramKey_(safeName),
    levelId: receipt.levelId,
    levelName: sanitize(receipt.levelName),
    facultyId: receipt.facultyId,
    facultyName: sanitize(receipt.facultyName),
    ...(receipt.code !== undefined ? { code: sanitize(receipt.code) } : {}),
    ...(receipt.campus !== undefined ? { campus: sanitize(receipt.campus) } : {}),
    ...(receipt.snies !== undefined ? { snies: sanitize(receipt.snies) } : {}),
    origin: receipt.origin,
    ...(receipt.confirmSimilar ? { confirmSimilar: true } : {}),
    ...(receipt.justification !== undefined ? { justification: sanitize(receipt.justification) } : {}),
    operationId: receipt.operationId,
    replayed: Boolean(replayed),
  };
}

function siac43ProjectCreateProgramEvent_(state, event, isGateway = false) {
  const { v, id, at, actor, action, data } = event;
  if (v !== 3 || action !== 'siac43CreateProgram' ||
      !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacObject_(actor) || !siacHasOnlyFields_(actor, ['email', 'role']) ||
      siacEmail_(actor.email) !== actor.email || actor.role !== 'coordinator' ||
      siacUuid_(id) !== id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at || !siacObject_(data) || !siacHasOnlyFields_(data, ['command'])) {
    throw new Error('Formato de evento v3 de programa inválido.');
  }
  const command = siac43ValidateCreateProgramCommand_(data.command, !isGateway);
  if (!siacWorkflowEqual_(data.command, command)) {
    throw new Error('Creación de programa v3 no normalizada.');
  }
  if (!state.programRequests43) state.programRequests43 = new Map();
  const opKey = `${actor.email}:${command.operationId}`;
  if (state.programRequests43.has(opKey)) {
    throw new Error('Operación de creación de programa v3 duplicada.');
  }

  const normalizedKey = siac43NormalizeProgramKey_(command.name);
  if (!normalizedKey) siacInput_('el nombre');
  if (isGateway) {
    siac43ValidateNewProgram_(state, command.name, {
      snies: command.snies,
      code: command.code,
      campus: command.campus,
      confirmSimilar: command.confirmSimilar,
      justification: command.justification,
    });
  }

  const programId = `prog-${siac43Sha256Hex_(normalizedKey).slice(0, 24)}`;
  if (isGateway && state.programs.has(programId)) {
    siacFail_('CONFLICT', 'El identificador ya corresponde a otro programa.');
  }

  const taxonomy = siac43Taxonomy_();
  const levelObj = taxonomy.levels.find(l => l.id === command.levelId);
  const facultyObj = taxonomy.faculties.find(f => f.id === command.facultyId);
  const program = {
    id: programId,
    name: command.name,
    normalizedKey,
    levelId: levelObj ? levelObj.id : command.levelId,
    levelName: levelObj ? levelObj.name : command.levelId,
    facultyId: facultyObj ? facultyObj.id : command.facultyId,
    facultyName: facultyObj ? facultyObj.name : command.facultyId,
    origin: 'custom',
    createdAt: at,
    createdBy: actor.email,
    ...(command.code !== undefined ? { code: command.code } : {}),
    ...(command.campus !== undefined ? { campus: command.campus } : {}),
    ...(command.snies !== undefined ? { snies: command.snies } : {}),
    ...(command.confirmSimilar ? { confirmSimilar: true, justification: command.justification } : {}),
  };
  state.programs.set(programId, program);

  const receipt = {
    id: program.id,
    name: program.name,
    normalizedKey: program.normalizedKey,
    levelId: program.levelId,
    levelName: program.levelName,
    facultyId: program.facultyId,
    facultyName: program.facultyName,
    ...(program.code !== undefined ? { code: program.code } : {}),
    ...(program.campus !== undefined ? { campus: program.campus } : {}),
    ...(program.snies !== undefined ? { snies: program.snies } : {}),
    origin: program.origin,
    ...(program.confirmSimilar ? { confirmSimilar: true, justification: program.justification } : {}),
    operationId: command.operationId,
    replayed: false,
  };
  state.programRequests43.set(opKey, { action, command, receipt });
  return receipt;
}

function siac43CreateProgramRpc_(runtime, _payload, token) {
  return runtime.journalTransaction((_events, _append, store) => {
    const registry = runtime.registry.state(store);
    const principal = siacGmailSession_(runtime, token, store, registry);
    if (!siac44HasCap_(principal, 'programs')) siacNotFound_();
    siacFail_('FORBIDDEN', 'La creación de programas requiere doble autorización en Administración → Programas académicos.');
  });
}

function siac43CheckProgramNameRpc_(runtime, payload, token) {
  return runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    if (!siac44HasCap_(principal, 'programs')) siacNotFound_();
    const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43CheckProgramName');
    if (!siacObject_(payload) || !siacHasOnlyFields_(payload, allowed)) {
      siacInput_('la solicitud');
    }
    const name = payload.name === undefined ? '' : siacLabel_(payload.name, 'el nombre', 180, true);
    const snies = siac43SniesValue_(payload.snies, true);
    if (!name && !snies) siacInput_('el nombre');
    const state = siacReplay_(events);
    const text = siacGmailText_(runtime.config);
    const found = siac43FindSimilarPrograms_(state, name, snies);
    const sanitizeMatch = item => ({
      id: item.id,
      name: text(item.name),
      levelId: item.levelId,
      levelName: text(item.levelName),
      facultyId: item.facultyId,
      facultyName: text(item.facultyName),
    });
    const status = found.exactMatch
      ? 'exact_duplicate'
      : found.sniesMatch
        ? 'snies_duplicate'
        : found.similarMatches.length
          ? 'similar_found'
          : 'available';
    checkSession();
    return {
      normalizedKey: siac43NormalizeProgramKey_(text(name)),
      exactMatch: found.exactMatch ? sanitizeMatch(found.exactMatch) : null,
      sniesMatch: found.sniesMatch ? sanitizeMatch(found.sniesMatch) : null,
      similarMatches: found.similarMatches.map(sanitizeMatch),
      status,
      canCreate: !found.exactMatch && !found.sniesMatch,
      requiresConfirmation: !found.exactMatch && !found.sniesMatch && found.similarMatches.length > 0,
    };
  });
}

const SIAC43_PROGRAM_GOV_ACTIONS_ = new Set([
  'siac43ProgramApproversSet',
  'siac43ProgramRequestCreate',
  'siac43ProgramRequestDecide',
  'siac43ProgramRequestResubmit',
]);

function siac43EnsureProgramGovState_(state) {
  if (!state.programGov43) {
    state.programGov43 = {
      approvers: new Set(),
      approverDesignations: new Map(),
      approverRemovalOrders: new Map(),
      approversUpdatedAt: null,
      approversUpdatedBy: null,
      requests: new Map(),
      requestOrder: [],
      operations: new Map(),
      history: [],
    };
  }
  return state.programGov43;
}

function siac43EligibleProgramApprovers_(state, registry) {
  const gov = siac43EnsureProgramGovState_(state);
  const out = [];
  if (!registry || !(registry.principals instanceof Map)) return out;
  for (const pid of gov.approvers) {
    const p = registry.principals.get(pid);
    if (!p || p.active !== true || p.status !== 'bound') continue;
    if (!siacGmailGrant_(p, 'admin')) continue;
    out.push(p);
  }
  return out;
}

function siac43IsProgramRequester_(req, principal) {
  return principal.id === req.requestedByPrincipalId || principal.journalActorKey === req.requestedBy;
}

function siac43ProgramApprovalWarning_(hasOtherApprover) {
  return hasOtherApprover ? null : {
    code: 'NO_ELIGIBLE_SECOND_APPROVER',
    message: 'No hay otro aprobador de Planeación activo, verificado y designado. La autorización queda pendiente hasta que el administrador principal designe a otro aprobador elegible.',
  };
}

function siac43ProgramRequestApprovalWarning_(req, eligibleApprovers) {
  // Calculado sobre el padrón y la cola actuales; no forma parte del evento v3 ni del acuse histórico.
  return req?.status === 'pendiente_autorizacion'
    ? siac43ProgramApprovalWarning_(eligibleApprovers.some(p => !siac43IsProgramRequester_(req, p)))
    : null;
}

function siac43ProgramRequestKindLabel_(kind) {
  if (kind === 'create') return 'Creación';
  if (kind === 'update') return 'Actualización';
  if (kind === 'archive') return 'Archivado';
  if (kind === 'restore') return 'Restauración';
  return 'Solicitud';
}

function siac43ProgramGovernanceDto_(state, registry, principal, text) {
  const sanitize = typeof text === 'function' ? text : value => value;
  const gov = siac43EnsureProgramGovState_(state);
  const taxonomy = siac43Taxonomy_();
  const levelMap = new Map(taxonomy.levels.map(l => [l.id, l.name]));
  const facultyMap = new Map(taxonomy.faculties.map(f => [f.id, f.name]));

  const eligibleApprovers = siac43EligibleProgramApprovers_(state, registry);
  const activeApprovers = eligibleApprovers.map(p => ({
    principalId: p.id,
    fullName: sanitize(p.fullName || p.name || p.email || ''),
    email: sanitize(p.email || ''),
    areaId: p.areaId || '',
    isOwnerAdmin: siac43IsOwnerAdmin_(p, registry),
  }));
  const activeApproverIds = new Set(activeApprovers.map(a => a.principalId));

  const eligibleCandidates = [];
  if (registry && registry.principals instanceof Map) {
    for (const p of registry.principals.values()) {
      if (p.active !== true || p.status !== 'bound' || !siacGmailGrant_(p, 'admin')) continue;
      eligibleCandidates.push({
        principalId: p.id,
        fullName: sanitize(p.fullName || p.name || p.email || ''),
        email: sanitize(p.email || ''),
        areaId: p.areaId || '',
        isOwnerAdmin: siac43IsOwnerAdmin_(p, registry),
        isApprover: activeApproverIds.has(p.id),
      });
    }
    eligibleCandidates.sort((a, b) => a.fullName.localeCompare(b.fullName, 'es'));
  }

  const canSetApprovers = siac44HasCap_(principal, 'programs');
  const isActorApprover = activeApproverIds.has(principal.id);
  const hasOtherApprover = activeApprovers.some(a => a.principalId !== principal.id);
  const canRequestProgram = Boolean(siacGmailGrant_(principal, 'admin'));

  const requests = [];
  for (let i = gov.requestOrder.length - 1; i >= 0; i--) {
    const reqId = gov.requestOrder[i];
    const req = gov.requests.get(reqId);
    if (!req) continue;
    const reqActor = siac43ResolveActor_(req.requestedByPrincipalId || req.requestedBy || '', registry, sanitize);
    const decActor = req.decidedBy
      ? siac43ResolveActor_(req.decidedByPrincipalId || req.decidedBy || '', registry, sanitize)
      : null;
    const isRequester = siac43IsProgramRequester_(req, principal);
    const payloadDto = {
      ...(req.payload.name !== undefined ? { name: sanitize(req.payload.name) } : {}),
      ...(req.payload.levelId !== undefined ? {
        levelId: req.payload.levelId,
        levelName: sanitize(levelMap.get(req.payload.levelId) || req.payload.levelId),
      } : {}),
      ...(req.payload.facultyId !== undefined ? {
        facultyId: req.payload.facultyId,
        facultyName: sanitize(facultyMap.get(req.payload.facultyId) || req.payload.facultyId),
      } : {}),
      ...(req.payload.code !== undefined ? { code: sanitize(req.payload.code) } : {}),
      ...(req.payload.campus !== undefined ? { campus: sanitize(req.payload.campus) } : {}),
      ...(req.payload.snies !== undefined ? { snies: sanitize(req.payload.snies) } : {}),
      ...(req.payload.confirmSimilar ? { confirmSimilar: true } : {}),
      ...(req.payload.justification !== undefined ? { justification: sanitize(req.payload.justification) } : {}),
      ...(req.payload.reason !== undefined ? { reason: sanitize(req.payload.reason) } : {}),
    };
    const storedProg = req.programId ? state.programs.get(req.programId) : null;
    const programName = sanitize(payloadDto.name || storedProg?.name || '');
    const decisionHistory = (req.decisionHistory || []).map(item => {
      const dActor = siac43ResolveActor_(item.actorPrincipalId || item.actor || '', registry, sanitize);
      return {
        at: item.at || null,
        action: item.action || '',
        status: item.status || '',
        actorName: dActor.actorName,
        actorEmail: dActor.actorEmail,
        ...(item.observation ? { observation: sanitize(item.observation) } : {}),
      };
    });
    requests.push({
      requestId: req.requestId,
      kind: req.kind,
      status: req.status,
      revision: req.revision || 1,
      programId: req.programId ?? null,
      resultingProgramId: req.resultingProgramId ?? null,
      programName,
      payload: payloadDto,
      requestedByPrincipalId: req.requestedByPrincipalId || reqActor.principalId || null,
      requestedByName: reqActor.actorName,
      requestedByEmail: reqActor.actorEmail,
      decidedByPrincipalId: req.decidedByPrincipalId || (decActor ? decActor.principalId : null),
      decidedByName: decActor ? decActor.actorName : '',
      decidedByEmail: decActor ? decActor.actorEmail : '',
      observation: req.observation ? sanitize(req.observation) : '',
      createdAt: req.createdAt || null,
      updatedAt: req.updatedAt || null,
      decidedAt: req.decidedAt || null,
      approvalWarning: siac43ProgramRequestApprovalWarning_(req, eligibleApprovers),
      canDecide: Boolean(isActorApprover && !isRequester && req.status === 'pendiente_autorizacion'),
      canResubmit: Boolean(isRequester && req.status === 'requiere_ajustes'),
      canCancel: Boolean((isRequester || canSetApprovers) &&
        (req.status === 'pendiente_autorizacion' || req.status === 'requiere_ajustes')),
      decisionHistory,
    });
  }

  const history = gov.history.map(item => {
    const hActor = siac43ResolveActor_(item.actorPrincipalId || item.actor || '', registry, sanitize);
    return {
      at: item.at || null,
      action: item.action || '',
      requestId: item.requestId || null,
      actorName: hActor.actorName,
      actorEmail: hActor.actorEmail,
      summary: sanitize(item.summary || ''),
    };
  });

  return {
    approvers: activeApprovers,
    eligibleCandidates,
    approverCount: activeApprovers.length,
    canSetApprovers,
    canRequestProgram,
    approvalWarning: canRequestProgram ? siac43ProgramApprovalWarning_(hasOtherApprover) : null,
    approversUpdatedAt: gov.approversUpdatedAt,
    requests,
    history,
  };
}

function siac43NormalizeModelItemRef_(raw, isGateway, kind) {
  if (!siacObject_(raw)) siacInput_('el elemento del modelo');
  const allowed = ['targetLayer', 'targetId', 'macrostructureId', 'nodeId', 'aspectCode'];
  if (!siacHasOnlyFields_(raw, allowed)) siacInput_('el elemento del modelo');
  const targetLayer = raw.targetLayer;
  if (targetLayer !== 'macro' && targetLayer !== 'matrix') siacInput_('la capa del modelo');
  const rawId = raw.targetId !== undefined ? raw.targetId :
    (targetLayer === 'macro' ? raw.nodeId : raw.aspectCode);
  const targetId = siacLabel_(rawId, 'el identificador del elemento', 120);
  if (targetLayer === 'macro') {
    const macrostructureId = siacLabel_(raw.macrostructureId, 'la macroestructura', 80);
    if (isGateway && kind === 'restore') {
      const baseMacro = siacCatalog_().find(t => t.id === macrostructureId);
      if (!baseMacro || !baseMacro.nodes.some(n => n.id === targetId)) siacNotFound_();
    }
    return { targetLayer, macrostructureId, targetId };
  }
  if (raw.macrostructureId !== undefined) siacInput_('la macroestructura');
  if (isGateway && kind === 'restore') {
    const baseMatrix = siac43MatrixData_();
    if (!baseMatrix.aspects.some(a => a.code === targetId)) siacNotFound_();
  }
  return { targetLayer, targetId };
}

function siac43ValidateReconcileCatalogCommand_(state, rawPayload, isGateway = false) {
  const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43ReconcileCatalog');
  if (!siacObject_(rawPayload) || !siacHasOnlyFields_(rawPayload, allowed) || !siacOwn_(rawPayload, 'operationId')) {
    siacInput_('la solicitud de conciliación');
  }
  const operationId = siacWorkflowUuid_(rawPayload.operationId, 'la operación');

  const rawAliases = rawPayload.programAliases === undefined ? [] : rawPayload.programAliases;
  if (!Array.isArray(rawAliases) || rawAliases.length > 200) siacInput_('los alias de programas');
  const programAliases = [];
  const seenLegacyIds = new Set();
  for (const item of rawAliases) {
    if (!siacObject_(item) || !siacHasOnlyFields_(item, ['legacyId', 'canonicalId'])) {
      siacInput_('el alias de programa');
    }
    const legacyId = siacLabel_(item.legacyId, 'el identificador legado', 120);
    const canonicalId = siacLabel_(item.canonicalId, 'el identificador canónico', 120);
    if (legacyId === canonicalId || seenLegacyIds.has(legacyId)) siacInput_('el alias de programa');
    seenLegacyIds.add(legacyId);
    programAliases.push({ legacyId, canonicalId });
  }

  const taxonomy = siac43Taxonomy_();
  const rawOfficial = rawPayload.officialPrograms === undefined ? [] : rawPayload.officialPrograms;
  if (!Array.isArray(rawOfficial) || rawOfficial.length > 200) siacInput_('los programas oficiales');
  const officialPrograms = [];
  const seenOfficialIds = new Set();
  const seenOfficialKeys = new Set();
  for (const item of rawOfficial) {
    if (!siacObject_(item)) siacInput_('el programa oficial');
    const id = siacLabel_(item.id, 'el identificador del programa', 120);
    const name = siacLabel_(item.name, 'el nombre del programa', 180);
    const normalizedKey = siac43NormalizeProgramKey_(name);
    if (!normalizedKey || seenOfficialIds.has(id) || seenOfficialKeys.has(normalizedKey)) {
      siacInput_('el programa oficial');
    }
    seenOfficialIds.add(id);
    seenOfficialKeys.add(normalizedKey);
    const levelId = siacLabel_(item.levelId, 'el nivel', 64);
    const facultyId = siacLabel_(item.facultyId, 'la facultad', 64);
    if (isGateway) {
      if (!taxonomy.levels.some(l => l.id === levelId)) siacInput_('el nivel');
      if (!taxonomy.faculties.some(f => f.id === facultyId)) siacInput_('la facultad');
    }
    const levelObj = taxonomy.levels.find(l => l.id === levelId);
    const facultyObj = taxonomy.faculties.find(f => f.id === facultyId);
    const snies = siac43SniesValue_(item.snies, true);
    const rawCode = siacLabel_(item.code, 'el código', 64, true);
    const rawCampus = siacLabel_(item.campus, 'el campus', 120, true);
    officialPrograms.push({
      id,
      name,
      normalizedKey,
      levelId,
      levelName: item.levelName ? siacLabel_(item.levelName, 'el nombre del nivel', 80) : (levelObj ? levelObj.name : levelId),
      facultyId,
      facultyName: item.facultyName ? siacLabel_(item.facultyName, 'el nombre de la facultad', 160) : (facultyObj ? facultyObj.name : facultyId),
      origin: 'official',
      ...(snies !== undefined ? { snies } : {}),
      ...(rawCode ? { code: rawCode } : {}),
      ...(rawCampus ? { campus: rawCampus } : {}),
    });
  }

  const rawArchProgs = rawPayload.archiveProgramIds === undefined ? [] : rawPayload.archiveProgramIds;
  if (!Array.isArray(rawArchProgs) || rawArchProgs.length > 200) siacInput_('los programas a archivar');
  const archiveProgramIds = [];
  const seenArchProgs = new Set();
  for (const pid of rawArchProgs) {
    const clean = siacLabel_(pid, 'el identificador del programa', 120);
    if (!seenArchProgs.has(clean)) {
      seenArchProgs.add(clean);
      archiveProgramIds.push(clean);
    }
  }

  const rawArchReps = rawPayload.archiveReportIds === undefined ? [] : rawPayload.archiveReportIds;
  if (!Array.isArray(rawArchReps) || rawArchReps.length > 500) siacInput_('los informes a archivar');
  const archiveReportIds = [];
  const seenArchReps = new Set();
  for (const rid of rawArchReps) {
    const clean = siacLabel_(rid, 'el identificador del informe', 120);
    if (!seenArchReps.has(clean)) {
      seenArchReps.add(clean);
      archiveReportIds.push(clean);
    }
  }

  const rawArchModel = rawPayload.archiveModelItems === undefined ? [] : rawPayload.archiveModelItems;
  if (!Array.isArray(rawArchModel) || rawArchModel.length > 200) siacInput_('los elementos del modelo a archivar');
  const archiveModelItems = rawArchModel.map(item => siac43NormalizeModelItemRef_(item, isGateway, 'archive'));

  const rawRestModel = rawPayload.restoreOfficialModelItems === undefined ? [] : rawPayload.restoreOfficialModelItems;
  if (!Array.isArray(rawRestModel) || rawRestModel.length > 200) siacInput_('los elementos oficiales a restaurar');
  const restoreOfficialModelItems = rawRestModel.map(item => siac43NormalizeModelItemRef_(item, isGateway, 'restore'));

  if (isGateway) {
    for (const alias of programAliases) {
      if (!seenOfficialIds.has(alias.canonicalId) && !state.programs.has(alias.canonicalId)) {
        siacNotFound_();
      }
      if (seenArchProgs.has(alias.canonicalId)) {
        siacFail_('CONFLICT', 'No se puede archivar un programa canónico destino de conciliación.');
      }
    }
    for (const rid of archiveReportIds) {
      if (!state.reports.has(rid)) siacNotFound_();
    }
    for (const pid of archiveProgramIds) {
      if (seenOfficialIds.has(pid)) {
        siacFail_('CONFLICT', 'No se puede archivar un programa incluido en officialPrograms.');
      }
      if (!state.programs.has(pid)) siacNotFound_();
      for (const entry of state.reports.values()) {
        if (entry.report.programId === pid && entry.report.archived !== true && !seenArchReps.has(entry.report.id)) {
          siacFail_('CONFLICT', 'Un programa a archivar conserva informes sin archivar.');
        }
      }
    }
    const model = siac43EnsureModelState_(state);
    for (const ref of archiveModelItems) {
      if (ref.targetLayer === 'macro') {
        const key = siac43MacroKey_(ref.macrostructureId, ref.targetId);
        if (!model.macro.customNodes.has(key)) siacNotFound_();
      } else if (!model.matrix.customAspects.has(ref.targetId)) {
        siacNotFound_();
      }
    }
  }

  return {
    operationId,
    programAliases,
    officialPrograms,
    archiveProgramIds,
    archiveReportIds,
    archiveModelItems,
    restoreOfficialModelItems,
  };
}

function siac43ProjectReconcileCatalogEvent_(state, event, isGateway = false) {
  const { v, id, at, actor, action, data } = event;
  if (v !== 3 || action !== 'siac43ReconcileCatalog' ||
      !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacObject_(actor) || !siacHasOnlyFields_(actor, ['email', 'role']) ||
      siacEmail_(actor.email) !== actor.email || actor.role !== 'coordinator' ||
      siacUuid_(id) !== id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at || !siacObject_(data) || !siacHasOnlyFields_(data, ['command'])) {
    throw new Error('Formato de evento v3 de conciliación inválido.');
  }
  const command = siac43ValidateReconcileCatalogCommand_(state, data.command, isGateway);
  if (!siacWorkflowEqual_(data.command, command)) {
    throw new Error('Conciliación de catálogo v3 no normalizada.');
  }
  if (!state.reconcileOps43) state.reconcileOps43 = new Map();
  const opKey = `${actor.email}:${command.operationId}`;
  if (state.reconcileOps43.has(opKey)) {
    throw new Error('Operación de conciliación v3 duplicada.');
  }
  if (!state.programAliases) state.programAliases = new Map();

  // 1) Upsert official programs
  let reconciledPrograms = 0;
  for (const prog of command.officialPrograms) {
    const existing = state.programs.get(prog.id) || {};
    state.programs.set(prog.id, {
      ...existing,
      id: prog.id,
      name: prog.name,
      normalizedKey: prog.normalizedKey,
      levelId: prog.levelId,
      levelName: prog.levelName,
      facultyId: prog.facultyId,
      facultyName: prog.facultyName,
      origin: 'official',
      archived: false,
      ...(prog.snies !== undefined ? { snies: prog.snies } : {}),
      ...(prog.code !== undefined ? { code: prog.code } : {}),
      ...(prog.campus !== undefined ? { campus: prog.campus } : {}),
      reconciledAt: at,
      reconciledBy: actor.email,
    });
    reconciledPrograms++;
  }

  // 2) Record legacy -> canonical aliases and migrate reports + archive legacy record
  for (const alias of command.programAliases) {
    state.programAliases.set(alias.legacyId, alias.canonicalId);
    if (state.programs.has(alias.legacyId)) {
      const leg = state.programs.get(alias.legacyId);
      state.programs.set(alias.legacyId, {
        ...leg,
        archived: true,
        mergedInto: alias.canonicalId,
        archivedAt: at,
        archivedBy: actor.email,
        archiveReason: 'Conciliado hacia programa oficial canónico',
      });
    }
    for (const entry of state.reports.values()) {
      if (entry.report.programId === alias.legacyId) {
        entry.report = {
          ...entry.report,
          programId: alias.canonicalId,
          legacyProgramId: entry.report.legacyProgramId || alias.legacyId,
        };
      }
    }
  }

  // 3) Archive synthetic reports
  let archivedReports = 0;
  for (const rid of command.archiveReportIds) {
    const entry = state.reports.get(rid);
    if (entry && entry.report.archived !== true) {
      entry.report = {
        ...entry.report,
        archived: true,
        archivedAt: at,
        archivedBy: actor.email,
        archiveReason: 'Limpieza por conciliación institucional',
      };
      archivedReports++;
    }
  }

  // 4) Archive synthetic programs
  let archivedPrograms = 0;
  for (const pid of command.archiveProgramIds) {
    const p = state.programs.get(pid);
    if (p && p.archived !== true) {
      state.programs.set(pid, {
        ...p,
        archived: true,
        archivedAt: at,
        archivedBy: actor.email,
        archiveReason: 'Limpieza por conciliación institucional',
      });
      archivedPrograms++;
    }
  }

  // 5) Archive synthetic model items & restore official model items
  let archivedModelItems = 0;
  let restoredOfficialModelItems = 0;
  const model = (command.archiveModelItems.length || command.restoreOfficialModelItems.length)
    ? siac43EnsureModelState_(state)
    : null;
  if (model) {
    for (const ref of command.archiveModelItems) {
      if (ref.targetLayer === 'macro') {
        const key = siac43MacroKey_(ref.macrostructureId, ref.targetId);
        const node = model.macro.customNodes.get(key);
        if (node && node.archived !== true) {
          model.macro.customNodes.set(key, {
            ...node,
            active: false,
            archived: true,
            archivedAt: at,
            archivedBy: actor.email,
          });
          archivedModelItems++;
        }
      } else {
        const asp = model.matrix.customAspects.get(ref.targetId);
        if (asp && asp.archived !== true) {
          model.matrix.customAspects.set(ref.targetId, {
            ...asp,
            active: false,
            archived: true,
            archivedAt: at,
            archivedBy: actor.email,
          });
          archivedModelItems++;
        }
      }
    }
    for (const ref of command.restoreOfficialModelItems) {
      if (ref.targetLayer === 'macro') {
        const key = siac43MacroKey_(ref.macrostructureId, ref.targetId);
        if (model.macro.overrides.delete(key)) restoredOfficialModelItems++;
      } else {
        if (model.matrix.overrides.delete(ref.targetId)) restoredOfficialModelItems++;
      }
    }
    if (archivedModelItems > 0 || restoredOfficialModelItems > 0) {
      model.revision++;
      model.history.push({
        id,
        revision: model.revision,
        at,
        actor: actor.email,
        targetLayer: 'macro',
        action: 'reconcileCatalog',
        targetId: 'catalog',
        summary: `Conciliación del modelo (${archivedModelItems} archivado(s), ${restoredOfficialModelItems} oficial(es) restaurado(s))`,
      });
    }
  }

  let activeProgramCount = 0;
  for (const p of state.programs.values()) {
    if (p.archived !== true) activeProgramCount++;
  }

  const receipt = {
    operationId: command.operationId,
    reconciledPrograms,
    aliasedCount: command.programAliases.length,
    archivedPrograms,
    archivedReports,
    archivedModelItems,
    restoredOfficialModelItems,
    activeProgramCount,
    replayed: false,
  };
  state.reconcileOps43.set(opKey, { action, command, receipt });
  return receipt;
}

function siac43ReconcileCatalogRpc_(runtime, token) {
  return runtime.transaction(store => {
    const registry = runtime.registry.state(store);
    const principal = siac43RequireAdmin_(runtime, token, store, registry);
    if (!siac43IsOwnerAdmin_(principal, registry) || principal.status !== 'bound' || !principal.identity?.sub) {
      siacFail_('FORBIDDEN', 'Solo el administrador principal puede conciliar el catálogo institucional.');
    }
    // El formato v3 se conserva solo para leer eventos ya sellados.
    siacFail_('INVALID_STATE', 'La conciliación del catálogo institucional está suspendida y no admite nuevas operaciones.');
  });
}

function siac43ValidateProgramApproversCommand_(rawPayload, registry, isGateway = false) {
  const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43ProgramApproversSet');
  if (!siacObject_(rawPayload) || !siacHasOnlyFields_(rawPayload, allowed) ||
      !siacOwn_(rawPayload, 'operationId') || !siacOwn_(rawPayload, 'principalIds')) {
    siacInput_('la configuración de aprobadores');
  }
  const operationId = siacWorkflowUuid_(rawPayload.operationId, 'la operación');
  if (!Array.isArray(rawPayload.principalIds) || rawPayload.principalIds.length > 50) {
    siacInput_('la lista de aprobadores');
  }
  const principalIds = [];
  const seen = new Set();
  for (const pid of rawPayload.principalIds) {
    if (!siacGmailValue32_(pid) || seen.has(pid)) siacInput_('el identificador del aprobador');
    seen.add(pid);
    if (isGateway) {
      const target = registry.principals.get(pid);
      if (!target) siacNotFound_();
      if (target.active !== true || target.status !== 'bound') {
        siacFail_('INVALID_STATE', 'Solo usuarios activos y verificados pueden ser aprobadores de programas.');
      }
      if (!siacGmailGrant_(target, 'admin')) {
        siacFail_('FORBIDDEN', 'Solo usuarios con rol de administrador pueden ser designados como aprobadores de programas.');
      }
    }
    principalIds.push(pid);
  }
  return { operationId, principalIds };
}

function siac43ValidateProgramRequestFields_(state, rawPayload, kind, options = {}) {
  const { excludeProgramId = null, excludeRequestId = null, skipTaxonomy = false, isGateway = false, existingProgram = null } = options;
  const reason = siacLabel_(rawPayload.reason, 'la justificación o motivo', 500, true);

  if (kind === 'archive' || kind === 'restore') {
    const programId = siacLabel_(rawPayload.programId, 'el identificador del programa', 120);
    if (rawPayload.name !== undefined || rawPayload.levelId !== undefined || rawPayload.facultyId !== undefined ||
        rawPayload.code !== undefined || rawPayload.campus !== undefined || rawPayload.snies !== undefined ||
        rawPayload.confirmSimilar !== undefined || rawPayload.justification !== undefined) {
      siacInput_('los campos de la solicitud');
    }
    if (isGateway) {
      const prog = state.programs.get(programId);
      if (!prog) siacNotFound_();
      if (kind === 'archive') {
        if (prog.archived === true) siacFail_('INVALID_STATE', 'El programa ya se encuentra archivado.');
        for (const entry of state.reports.values()) {
          if (entry.report.programId === programId && entry.report.archived !== true) {
            siacFail_('CONFLICT', 'No se puede archivar un programa que tiene informes activos o sin archivar.');
          }
        }
      } else {
        if (prog.archived !== true) siacFail_('INVALID_STATE', 'El programa no se encuentra archivado.');
        siac43ValidateNewProgram_(state, prog.name, {
          snies: prog.snies,
          code: prog.code,
          campus: prog.campus,
          confirmSimilar: true,
          justification: 'Restauración de programa existente en catálogo',
          excludeProgramId: programId,
        });
      }
    }
    return {
      programId,
      payload: { ...(reason ? { reason } : {}) },
    };
  }

  let programId = null;
  let targetProg = existingProgram;
  if (kind === 'update') {
    programId = siacLabel_(rawPayload.programId, 'el identificador del programa', 120);
    if (isGateway) {
      targetProg = state.programs.get(programId);
      if (!targetProg) siacNotFound_();
      if (targetProg.archived === true) siacFail_('INVALID_STATE', 'No se puede editar un programa archivado.');
    }
  } else if (rawPayload.programId !== undefined) {
    siacInput_('el identificador del programa');
  }

  const nameSource = rawPayload.name !== undefined ? rawPayload.name : targetProg?.name;
  const name = siacLabel_(nameSource, 'el nombre', 180);
  const normalizedKey = siac43NormalizeProgramKey_(name);
  if (!normalizedKey) siacInput_('el nombre');

  const levelSource = rawPayload.levelId !== undefined ? rawPayload.levelId : targetProg?.levelId;
  const facultySource = rawPayload.facultyId !== undefined ? rawPayload.facultyId : targetProg?.facultyId;
  let levelId;
  let facultyId;
  if (skipTaxonomy) {
    if (typeof levelSource !== 'string' || !levelSource || levelSource.length > 64 || levelSource.trim() !== levelSource) {
      siacInput_('el nivel');
    }
    if (typeof facultySource !== 'string' || !facultySource || facultySource.length > 64 || facultySource.trim() !== facultySource) {
      siacInput_('la facultad');
    }
    levelId = levelSource;
    facultyId = facultySource;
  } else {
    const taxonomy = siac43Taxonomy_();
    if (typeof levelSource !== 'string' || !taxonomy.levels.some(l => l.id === levelSource)) {
      siacInput_('el nivel');
    }
    if (typeof facultySource !== 'string' || !taxonomy.faculties.some(f => f.id === facultySource)) {
      siacInput_('la facultad');
    }
    levelId = levelSource;
    facultyId = facultySource;
  }

  const rawCode = rawPayload.code !== undefined ? siacLabel_(rawPayload.code, 'el código', 64, true) : targetProg?.code;
  const code = rawCode ? rawCode : undefined;
  const rawCampus = rawPayload.campus !== undefined ? siacLabel_(rawPayload.campus, 'el campus', 120, true) : targetProg?.campus;
  const campus = rawCampus ? rawCampus : undefined;
  const rawSniesInput = rawPayload.snies !== undefined ? rawPayload.snies : targetProg?.snies;
  const snies = siac43SniesValue_(rawSniesInput, true);

  if (rawPayload.confirmSimilar !== undefined && typeof rawPayload.confirmSimilar !== 'boolean') {
    siacInput_('la confirmación de similitud');
  }
  const confirmSimilar = rawPayload.confirmSimilar === true;
  let justification;
  if (rawPayload.justification !== undefined) {
    const rawJust = siacLabel_(rawPayload.justification, 'la justificación', 500, !confirmSimilar);
    if (rawJust) justification = rawJust;
  }
  if (confirmSimilar && (!justification || justification.length < 10)) {
    siacInput_('la justificación (mínimo 10 caracteres)');
  }

  if (isGateway) {
    siac43ValidateNewProgram_(state, name, {
      snies,
      code,
      campus,
      confirmSimilar,
      justification,
      excludeProgramId: kind === 'update' ? programId : excludeProgramId,
    });
    const gov = siac43EnsureProgramGovState_(state);
    for (const pending of gov.requests.values()) {
      if (excludeRequestId && pending.requestId === excludeRequestId) continue;
      if (pending.status !== 'pendiente_autorizacion' && pending.status !== 'requiere_ajustes') continue;
      if (pending.kind === 'create') {
        const pKey = siac43NormalizeProgramKey_(pending.payload?.name || '');
        if (pKey && pKey === normalizedKey) {
          siacFail_('CONFLICT', 'Ya existe una solicitud pendiente para un programa equivalente.');
        }
        if (snies && pending.payload?.snies === snies) {
          siacFail_('CONFLICT', 'Ya existe una solicitud pendiente con ese código SNIES.');
        }
      }
    }
  }

  return {
    programId,
    payload: {
      name,
      levelId,
      facultyId,
      ...(code !== undefined ? { code } : {}),
      ...(campus !== undefined ? { campus } : {}),
      ...(snies !== undefined ? { snies } : {}),
      ...(confirmSimilar ? { confirmSimilar: true } : {}),
      ...(justification !== undefined ? { justification } : {}),
      ...(reason ? { reason } : {}),
    },
  };
}

function siac43ProjectProgramGovEvent_(state, event, isGateway = false) {
  const { v, id, at, actor, action, data } = event;
  if (v !== 3 || !SIAC43_PROGRAM_GOV_ACTIONS_.has(action) ||
      !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacObject_(actor) || !siacHasOnlyFields_(actor, ['email', 'role']) ||
      siacEmail_(actor.email) !== actor.email || actor.role !== 'coordinator' ||
      siacUuid_(id) !== id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at || !siacObject_(data) || !siacHasOnlyFields_(data, ['command'])) {
    throw new Error('Formato de evento v3 de gobernanza de programas inválido.');
  }
  const gov = siac43EnsureProgramGovState_(state);
  const rawCmd = data.command;
  if (!siacObject_(rawCmd) || siacUuid_(rawCmd.operationId) !== rawCmd.operationId) {
    throw new Error('Comando de gobernanza de programas inválido.');
  }
  const opKey = `${actor.email}:${rawCmd.operationId}`;
  if (gov.operations.has(opKey)) {
    throw new Error('Operación de gobernanza de programas duplicada.');
  }

  if (action === 'siac43ProgramApproversSet') {
    const command = siac43ValidateProgramApproversCommand_(rawCmd, null, false);
    if (!siacWorkflowEqual_(rawCmd, command)) throw new Error('Aprobadores no normalizados.');
    // La posición en el diario desambigua eventos con la misma fecha.
    const order = gov.history.length;
    const nextApprovers = new Set(command.principalIds);
    for (const pid of gov.approvers) {
      if (!nextApprovers.has(pid)) gov.approverRemovalOrders.set(pid, order);
    }
    gov.approvers = nextApprovers;
    gov.approverDesignations = new Map(command.principalIds.map(pid => [
      pid, gov.approverDesignations.get(pid) ?? { id, at, order },
    ]));
    gov.approversUpdatedAt = at;
    gov.approversUpdatedBy = actor.email;
    gov.history.push({
      at,
      action,
      requestId: null,
      actor: actor.email,
      summary: `Aprobadores de Planeación actualizados (${command.principalIds.length})`,
    });
    const receipt = {
      operationId: command.operationId,
      approverIds: [...command.principalIds],
      approverCount: command.principalIds.length,
      replayed: false,
    };
    gov.operations.set(opKey, { action, command, receipt });
    return receipt;
  }

  if (action === 'siac43ProgramRequestCreate') {
    const requestId = siacWorkflowUuid_(rawCmd.requestId, 'la solicitud');
    if (gov.requests.has(requestId)) throw new Error('Identificador de solicitud duplicado.');
    const kind = rawCmd.kind;
    if (!['create', 'update', 'archive', 'restore'].includes(kind)) {
      throw new Error('Tipo de solicitud inválido.');
    }
    const requestedByPrincipalId = rawCmd.requestedByPrincipalId !== undefined
      ? (siacGmailValue32_(rawCmd.requestedByPrincipalId) ? rawCmd.requestedByPrincipalId : null)
      : null;
    const existingProgram = rawCmd.programId ? state.programs.get(rawCmd.programId) : null;
    const validated = siac43ValidateProgramRequestFields_(state, {
      ...(rawCmd.programId ? { programId: rawCmd.programId } : {}),
      ...(rawCmd.payload || {}),
    }, kind, {
      skipTaxonomy: !isGateway,
      isGateway,
      excludeRequestId: requestId,
      existingProgram,
    });
    const reqRecord = {
      requestId,
      kind,
      status: 'pendiente_autorizacion',
      revision: 1,
      pendingOrder: gov.history.length,
      programId: validated.programId,
      resultingProgramId: null,
      payload: validated.payload,
      requestedBy: actor.email,
      requestedByPrincipalId,
      decidedBy: null,
      decidedByPrincipalId: null,
      observation: '',
      createdAt: at,
      updatedAt: at,
      decidedAt: null,
      decisionHistory: [{
        at,
        action: 'create',
        status: 'pendiente_autorizacion',
        actor: actor.email,
        actorPrincipalId: requestedByPrincipalId,
        ...(validated.payload.reason ? { observation: validated.payload.reason } : {}),
      }],
    };
    gov.requests.set(requestId, reqRecord);
    gov.requestOrder.push(requestId);
    gov.history.push({
      at,
      action,
      requestId,
      actor: actor.email,
      actorPrincipalId: requestedByPrincipalId,
      summary: `Solicitud ${siac43ProgramRequestKindLabel_(kind)}: ${validated.payload.name || validated.programId || ''}`,
    });
    const receipt = {
      requestId,
      kind,
      status: reqRecord.status,
      revision: reqRecord.revision,
      programId: reqRecord.programId,
      operationId: rawCmd.operationId,
      replayed: false,
    };
    gov.operations.set(opKey, { action, command: rawCmd, receipt });
    return receipt;
  }

  if (action === 'siac43ProgramRequestResubmit') {
    const requestId = siacWorkflowUuid_(rawCmd.requestId, 'la solicitud');
    const req = gov.requests.get(requestId);
    if (!req) siacNotFound_();
    if (req.status !== 'requiere_ajustes') {
      siacFail_('INVALID_STATE', 'Solo se pueden reenviar solicitudes en estado requiere_ajustes.');
    }
    const actorPid = rawCmd.actorPrincipalId !== undefined && siacGmailValue32_(rawCmd.actorPrincipalId)
      ? rawCmd.actorPrincipalId
      : null;
    const existingProgram = req.programId ? state.programs.get(req.programId) : null;
    const validated = siac43ValidateProgramRequestFields_(state, {
      ...(req.programId ? { programId: req.programId } : {}),
      ...(rawCmd.payload || {}),
    }, req.kind, {
      skipTaxonomy: !isGateway,
      isGateway,
      excludeRequestId: requestId,
      existingProgram,
    });
    req.payload = validated.payload;
    req.status = 'pendiente_autorizacion';
    req.revision = (req.revision || 1) + 1;
    req.pendingOrder = gov.history.length;
    req.updatedAt = at;
    req.decisionHistory.push({
      at,
      action: 'resubmit',
      status: 'pendiente_autorizacion',
      actor: actor.email,
      actorPrincipalId: actorPid,
      ...(validated.payload.reason ? { observation: validated.payload.reason } : {}),
    });
    gov.history.push({
      at,
      action,
      requestId,
      actor: actor.email,
      actorPrincipalId: actorPid,
      summary: `Reenvío de solicitud ${siac43ProgramRequestKindLabel_(req.kind)}: ${req.payload.name || req.programId || ''}`,
    });
    const receipt = {
      requestId,
      kind: req.kind,
      status: req.status,
      revision: req.revision,
      programId: req.programId,
      operationId: rawCmd.operationId,
      replayed: false,
    };
    gov.operations.set(opKey, { action, command: rawCmd, receipt });
    return receipt;
  }

  if (action === 'siac43ProgramRequestDecide') {
    const requestId = siacWorkflowUuid_(rawCmd.requestId, 'la solicitud');
    const req = gov.requests.get(requestId);
    if (!req) siacNotFound_();
    const decision = rawCmd.decision;
    if (!['aprobada', 'requiere_ajustes', 'rechazada', 'cancelada'].includes(decision)) {
      siacInput_('la decisión');
    }
    const observation = rawCmd.observation || '';
    if (decision === 'cancelada') {
      if (req.status !== 'pendiente_autorizacion' && req.status !== 'requiere_ajustes') {
        siacFail_('INVALID_STATE', 'La solicitud ya fue resuelta y no puede cancelarse.');
      }
    } else if (req.status !== 'pendiente_autorizacion') {
      siacFail_('INVALID_STATE', 'La solicitud no está pendiente de autorización.');
    }
    if ((decision === 'requiere_ajustes' || decision === 'rechazada') && observation.length < 10) {
      siacInput_('la observación (mínimo 10 caracteres)');
    }

    const deciderPid = rawCmd.decidedByPrincipalId !== undefined && siacGmailValue32_(rawCmd.decidedByPrincipalId)
      ? rawCmd.decidedByPrincipalId
      : null;
    let resultingProgramId = req.programId || null;

    if (decision === 'aprobada') {
      const taxonomy = siac43Taxonomy_();
      if (req.kind === 'create') {
        const p = req.payload;
        if (isGateway) {
          siac43ValidateNewProgram_(state, p.name, {
            snies: p.snies,
            code: p.code,
            campus: p.campus,
            confirmSimilar: p.confirmSimilar,
            justification: p.justification,
          });
        }
        const normalizedKey = siac43NormalizeProgramKey_(p.name);
        const programId = `prog-${siac43Sha256Hex_(normalizedKey).slice(0, 24)}`;
        if (isGateway && state.programs.has(programId)) {
          siacFail_('CONFLICT', 'El identificador ya corresponde a otro programa.');
        }
        const levelObj = taxonomy.levels.find(l => l.id === p.levelId);
        const facultyObj = taxonomy.faculties.find(f => f.id === p.facultyId);
        state.programs.set(programId, {
          id: programId,
          name: p.name,
          normalizedKey,
          levelId: levelObj ? levelObj.id : p.levelId,
          levelName: levelObj ? levelObj.name : p.levelId,
          facultyId: facultyObj ? facultyObj.id : p.facultyId,
          facultyName: facultyObj ? facultyObj.name : p.facultyId,
          origin: 'custom',
          archived: false,
          createdAt: at,
          createdBy: req.requestedBy,
          approvedBy: actor.email,
          approvedRequestId: req.requestId,
          ...(p.code !== undefined ? { code: p.code } : {}),
          ...(p.campus !== undefined ? { campus: p.campus } : {}),
          ...(p.snies !== undefined ? { snies: p.snies } : {}),
          ...(p.confirmSimilar ? { confirmSimilar: true, justification: p.justification } : {}),
        });
        resultingProgramId = programId;
      } else if (req.kind === 'update') {
        const existing = state.programs.get(req.programId);
        if (isGateway && (!existing || existing.archived === true)) {
          siacFail_('INVALID_STATE', 'El programa objetivo ya no está activo.');
        }
        const p = req.payload;
        if (isGateway) {
          siac43ValidateNewProgram_(state, p.name, {
            snies: p.snies,
            code: p.code,
            campus: p.campus,
            confirmSimilar: p.confirmSimilar,
            justification: p.justification,
            excludeProgramId: req.programId,
          });
        }
        const normalizedKey = siac43NormalizeProgramKey_(p.name);
        const levelObj = taxonomy.levels.find(l => l.id === p.levelId);
        const facultyObj = taxonomy.faculties.find(f => f.id === p.facultyId);
        const updatedProg = {
          ...(existing || { id: req.programId, origin: 'custom' }),
          id: req.programId,
          name: p.name,
          normalizedKey,
          levelId: levelObj ? levelObj.id : p.levelId,
          levelName: levelObj ? levelObj.name : p.levelId,
          facultyId: facultyObj ? facultyObj.id : p.facultyId,
          facultyName: facultyObj ? facultyObj.name : p.facultyId,
          updatedAt: at,
          updatedBy: req.requestedBy,
          approvedBy: actor.email,
          approvedRequestId: req.requestId,
        };
        if (p.code !== undefined) updatedProg.code = p.code;
        if (p.campus !== undefined) updatedProg.campus = p.campus;
        if (p.snies !== undefined) updatedProg.snies = p.snies;
        state.programs.set(req.programId, updatedProg);
        resultingProgramId = req.programId;
      } else if (req.kind === 'archive') {
        const existing = state.programs.get(req.programId);
        if (isGateway) {
          if (!existing || existing.archived === true) siacFail_('INVALID_STATE', 'El programa no está activo.');
          for (const entry of state.reports.values()) {
            if (entry.report.programId === req.programId && entry.report.archived !== true) {
              siacFail_('CONFLICT', 'No se puede archivar un programa que tiene informes activos o sin archivar.');
            }
          }
        }
        if (existing) {
          state.programs.set(req.programId, {
            ...existing,
            archived: true,
            archivedAt: at,
            archivedBy: actor.email,
            archiveReason: req.payload.reason || observation || '',
          });
        }
        resultingProgramId = req.programId;
      } else if (req.kind === 'restore') {
        const existing = state.programs.get(req.programId);
        if (isGateway) {
          if (!existing || existing.archived !== true) siacFail_('INVALID_STATE', 'El programa no está archivado.');
          siac43ValidateNewProgram_(state, existing.name, {
            snies: existing.snies,
            code: existing.code,
            campus: existing.campus,
            confirmSimilar: true,
            justification: 'Restauración autorizada de programa archivado',
            excludeProgramId: req.programId,
          });
        }
        if (existing) {
          state.programs.set(req.programId, {
            ...existing,
            archived: false,
            restoredAt: at,
            restoredBy: actor.email,
          });
        }
        resultingProgramId = req.programId;
      }
    }

    req.status = decision;
    req.revision = (req.revision || 1) + 1;
    req.decidedBy = actor.email;
    req.decidedByPrincipalId = deciderPid;
    req.decidedAt = at;
    req.updatedAt = at;
    req.observation = observation;
    req.resultingProgramId = resultingProgramId;
    req.decisionHistory.push({
      at,
      action: 'decide',
      status: decision,
      actor: actor.email,
      actorPrincipalId: deciderPid,
      ...(observation ? { observation } : {}),
    });
    gov.history.push({
      at,
      action,
      requestId,
      actor: actor.email,
      actorPrincipalId: deciderPid,
      summary: `Solicitud ${siac43ProgramRequestKindLabel_(req.kind)} ${decision}: ${req.payload.name || req.programId || ''}`,
    });

    const receipt = {
      requestId,
      kind: req.kind,
      status: decision,
      revision: req.revision,
      resultingProgramId,
      operationId: rawCmd.operationId,
      replayed: false,
    };
    gov.operations.set(opKey, { action, command: rawCmd, receipt });
    return receipt;
  }

  throw new Error('Acción de gobernanza de programas desconocida.');
}

function siac43ProgramApproversSetRpc_(runtime, payload, token) {
  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    if (!siac44HasCap_(principal, 'programs')) siacNotFound_();
    if (!siac44HasCap_(principal, 'programs')) {
      siacFail_('FORBIDDEN', 'Se requiere permiso de administración de programas.');
    }
    const command = siac43ValidateProgramApproversCommand_(payload, registry, true);
    const state = siacReplay_(events);
    const gov = siac43EnsureProgramGovState_(state);
    const actor = { email: principal.journalActorKey, role: 'coordinator' };
    const opKey = `${actor.email}:${command.operationId}`;
    const prior = gov.operations.get(opKey);
    if (prior) {
      if (prior.action !== 'siac43ProgramApproversSet' || !siacWorkflowEqual_(prior.command, command)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return { ...prior.receipt, replayed: true };
    }
    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = {
      v: 3,
      id: eventId,
      at: new Date().toISOString(),
      actor,
      action: 'siac43ProgramApproversSet',
      data: { command },
    };
    const receipt = siac43ProjectProgramGovEvent_(state, event, true);
    checkSession();
    append(event);
    checkSession();
    return receipt;
  });
}

function siac43ProgramRequestCreateRpc_(runtime, payload, token) {
  let mailNotices = [];
  const committed = runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    if (!siac44HasCap_(principal, 'programs')) siacNotFound_();
    const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43ProgramRequestCreate');
    if (!siacObject_(payload) || !siacHasOnlyFields_(payload, allowed)) {
      siacInput_('la solicitud');
    }
    const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
    const kind = payload.kind;
    if (!['create', 'update', 'archive', 'restore'].includes(kind)) siacInput_('el tipo de solicitud');

    const state = siacReplay_(events);
    const gov = siac43EnsureProgramGovState_(state);
    const actor = { email: principal.journalActorKey, role: 'coordinator' };
    const opKey = `${actor.email}:${operationId}`;

    const eligibleApprovers = siac43EligibleProgramApprovers_(state, registry);
    const prior = gov.operations.get(opKey);
    if (prior) {
      if (prior.action !== 'siac43ProgramRequestCreate' || prior.command.kind !== kind ||
          prior.command.requestedByPrincipalId !== principal.id) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      // En un update, solo los campos omitidos heredan el valor normalizado que quedó sellado.
      const compared = siac43ValidateProgramRequestFields_(state, payload, kind, {
        skipTaxonomy: true,
        existingProgram: kind === 'update' ? prior.command.payload : null,
      });
      if (compared.programId !== (prior.command.programId ?? null) ||
          !siacWorkflowEqual_(prior.command.payload, compared.payload)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return {
        ...prior.receipt,
        replayed: true,
        approvalWarning: siac43ProgramRequestApprovalWarning_(gov.requests.get(prior.receipt.requestId), eligibleApprovers),
      };
    }

    const checked = siac43ValidateProgramRequestFields_(state, payload, kind, { isGateway: true });

    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const requestId = Utilities.getUuid();
    const command = {
      operationId,
      requestId,
      kind,
      programId: checked.programId,
      payload: checked.payload,
      requestedByPrincipalId: principal.id,
    };
    const event = {
      v: 3,
      id: eventId,
      at: new Date().toISOString(),
      actor,
      action: 'siac43ProgramRequestCreate',
      data: { command },
    };
    const receipt = siac43ProjectProgramGovEvent_(state, event, true);
    checkSession();
    append(event);
    checkSession();
    const req = gov.requests.get(requestId);
    if (runtime.mail?.enabled?.()) {
      const redact = siacGmailText_(runtime.config);
      const progName = redact(checked.payload.name || state.programs.get(checked.programId || '')?.name || '');
      mailNotices = eligibleApprovers.filter(p => p.email && !siac43IsProgramRequester_(req, p)).map(p => ({
        dedupeKey: `prog-req-pend:${requestId}:rev:1:${p.id}`,
        toEmail: p.email,
        type: 'program_request_pending',
        programName: progName,
        reportTitle: '',
        dueDate: null,
      }));
    }
    return { ...receipt, approvalWarning: siac43ProgramRequestApprovalWarning_(req, eligibleApprovers) };
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return committed;
}

function siac43ProgramRequestDecideRpc_(runtime, payload, token) {
  let mailNotices = [];
  const committed = runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    if (!siac44HasCap_(principal, 'programs')) siacNotFound_();
    const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43ProgramRequestDecide');
    if (!siacObject_(payload) || !siacHasOnlyFields_(payload, allowed) ||
        !siacOwn_(payload, 'operationId') || !siacOwn_(payload, 'requestId') || !siacOwn_(payload, 'decision')) {
      siacInput_('la decisión de solicitud');
    }
    const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
    const requestId = siacWorkflowUuid_(payload.requestId, 'la solicitud');
    const decision = payload.decision;
    if (!['aprobada', 'requiere_ajustes', 'rechazada', 'cancelada'].includes(decision)) {
      siacInput_('la decisión');
    }
    let observation = '';
    if (payload.observation !== undefined && payload.observation !== null) {
      observation = siacLabel_(payload.observation, 'la observación', 500, true) || '';
    }
    if ((decision === 'requiere_ajustes' || decision === 'rechazada') && observation.length < 10) {
      siacInput_('la observación (mínimo 10 caracteres)');
    }
    const state = siacReplay_(events);
    const gov = siac43EnsureProgramGovState_(state);
    const actor = { email: principal.journalActorKey, role: 'coordinator' };
    const opKey = `${actor.email}:${operationId}`;
    const command = {
      operationId,
      requestId,
      decision,
      observation,
      decidedByPrincipalId: principal.id,
    };
    const prior = gov.operations.get(opKey);
    if (prior) {
      if (prior.action !== 'siac43ProgramRequestDecide' || !siacWorkflowEqual_(prior.command, command)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return { ...prior.receipt, replayed: true };
    }

    const req = gov.requests.get(requestId);
    if (!req) siacNotFound_();
    const isRequester = siac43IsProgramRequester_(req, principal);
    if (decision === 'cancelada') {
      if (!isRequester && !siac44HasCap_(principal, 'programs')) {
        siacFail_('FORBIDDEN', 'Solo el solicitante o un administrador de programas puede cancelar esta solicitud.');
      }
    } else {
      const eligibleIds = new Set(siac43EligibleProgramApprovers_(state, registry).map(p => p.id));
      if (!eligibleIds.has(principal.id)) {
        siacFail_('FORBIDDEN', 'Solo un aprobador habilitado de Planeación puede decidir esta solicitud.');
      }
      if (isRequester) {
        siacFail_('FORBIDDEN', 'No puede aprobar ni decidir su propia solicitud (doble autorización).');
      }
    }

    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = {
      v: 3,
      id: eventId,
      at: new Date().toISOString(),
      actor,
      action: 'siac43ProgramRequestDecide',
      data: { command },
    };
    const receipt = siac43ProjectProgramGovEvent_(state, event, true);
    checkSession();
    append(event);
    checkSession();
    if (runtime.mail?.enabled?.() && ['aprobada', 'requiere_ajustes', 'rechazada'].includes(decision)) {
      const requesterP = req.requestedByPrincipalId
        ? registry.principals.get(req.requestedByPrincipalId)
        : [...registry.principals.values()].find(p => p.journalActorKey === req.requestedBy);
      if (requesterP && requesterP.active === true && requesterP.email) {
        const redact = siacGmailText_(runtime.config);
        mailNotices = [{
          dedupeKey: `prog-req-dec:${requestId}:${decision}:rev:${receipt.revision}:${requesterP.id}`,
          toEmail: requesterP.email,
          type: 'program_request_decided',
          programName: redact(req.payload?.name || state.programs.get(receipt.resultingProgramId || req.programId || '')?.name || ''),
          reportTitle: '',
          dueDate: null,
        }];
      }
    }
    return receipt;
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return committed;
}

function siac43ProgramRequestResubmitRpc_(runtime, payload, token) {
  let mailNotices = [];
  const committed = runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    if (!siac44HasCap_(principal, 'programs')) siacNotFound_();
    const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43ProgramRequestResubmit');
    if (!siacObject_(payload) || !siacHasOnlyFields_(payload, allowed) ||
        !siacOwn_(payload, 'operationId') || !siacOwn_(payload, 'requestId')) {
      siacInput_('el reenvío de solicitud');
    }
    const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
    const requestId = siacWorkflowUuid_(payload.requestId, 'la solicitud');
    const state = siacReplay_(events);
    const gov = siac43EnsureProgramGovState_(state);
    const actor = { email: principal.journalActorKey, role: 'coordinator' };
    const opKey = `${actor.email}:${operationId}`;

    const eligibleApprovers = siac43EligibleProgramApprovers_(state, registry);
    const prior = gov.operations.get(opKey);
    if (prior) {
      if (prior.action !== 'siac43ProgramRequestResubmit' || prior.command.requestId !== requestId ||
          prior.command.actorPrincipalId !== principal.id) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      const { kind, programId } = prior.receipt;
      const compared = siac43ValidateProgramRequestFields_(state, {
        ...payload,
        ...(programId ? { programId } : {}),
      }, kind, {
        skipTaxonomy: true,
        existingProgram: kind === 'update' ? prior.command.payload : null,
      });
      if (!siacWorkflowEqual_(prior.command.payload, compared.payload)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return {
        ...prior.receipt,
        replayed: true,
        approvalWarning: siac43ProgramRequestApprovalWarning_(gov.requests.get(requestId), eligibleApprovers),
      };
    }

    const req = gov.requests.get(requestId);
    if (!req) siacNotFound_();
    const isRequester = siac43IsProgramRequester_(req, principal);
    if (!isRequester) {
      siacFail_('FORBIDDEN', 'Solo quien creó la solicitud puede reenviarla.');
    }
    if (req.status !== 'requiere_ajustes') {
      siacFail_('INVALID_STATE', 'Solo se pueden reenviar solicitudes en estado requiere_ajustes.');
    }
    const checked = siac43ValidateProgramRequestFields_(state, {
      ...payload,
      ...(req.programId ? { programId: req.programId } : {}),
    }, req.kind, {
      isGateway: true,
      excludeRequestId: requestId,
    });
    const command = { operationId, requestId, payload: checked.payload, actorPrincipalId: principal.id };

    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = {
      v: 3,
      id: eventId,
      at: new Date().toISOString(),
      actor,
      action: 'siac43ProgramRequestResubmit',
      data: { command },
    };
    const receipt = siac43ProjectProgramGovEvent_(state, event, true);
    checkSession();
    append(event);
    checkSession();
    if (runtime.mail?.enabled?.()) {
      const redact = siacGmailText_(runtime.config);
      mailNotices = eligibleApprovers.filter(p => p.email && !siac43IsProgramRequester_(req, p)).map(p => ({
        dedupeKey: `prog-req-pend:${requestId}:rev:${receipt.revision}:${p.id}`,
        toEmail: p.email,
        type: 'program_request_pending',
        programName: redact(checked.payload.name || state.programs.get(req.programId || '')?.name || ''),
        reportTitle: '',
        dueDate: null,
      }));
    }
    return { ...receipt, approvalWarning: siac43ProgramRequestApprovalWarning_(req, eligibleApprovers) };
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return committed;
}

function siac43ValidateReportArchiveCommand_(rawPayload) {
  const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get('siac43ReportArchive');
  if (!siacObject_(rawPayload) || !siacHasOnlyFields_(rawPayload, allowed) ||
      !siacOwn_(rawPayload, 'operationId') || !siacOwn_(rawPayload, 'reportId') || !siacOwn_(rawPayload, 'action')) {
    siacInput_('la solicitud de archivo de informe');
  }
  const operationId = siacWorkflowUuid_(rawPayload.operationId, 'la operación');
  const reportId = siacLabel_(rawPayload.reportId, 'el identificador del informe', 120);
  const action = rawPayload.action;
  if (action !== 'archive' && action !== 'restore') siacInput_('la acción de archivo');
  const reason = siacLabel_(rawPayload.reason, 'el motivo', 500, true);
  return {
    operationId,
    reportId,
    action,
    ...(reason ? { reason } : {}),
  };
}

function siac43ProjectReportArchiveEvent_(state, event, isGateway = false) {
  const { v, id, at, actor, action: evAction, data } = event;
  if (v !== 3 || evAction !== 'siac43ReportArchive' ||
      !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacObject_(actor) || !siacHasOnlyFields_(actor, ['email', 'role']) ||
      siacEmail_(actor.email) !== actor.email || actor.role !== 'coordinator' ||
      siacUuid_(id) !== id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at || !siacObject_(data) || !siacHasOnlyFields_(data, ['command'])) {
    throw new Error('Formato de evento v3 de archivo de informe inválido.');
  }
  const command = siac43ValidateReportArchiveCommand_(data.command);
  if (!siacWorkflowEqual_(data.command, command)) {
    throw new Error('Comando de archivo de informe v3 no normalizado.');
  }
  if (!state.reportArchiveOps43) state.reportArchiveOps43 = new Map();
  const opKey = `${actor.email}:${command.operationId}`;
  if (state.reportArchiveOps43.has(opKey)) {
    throw new Error('Operación de archivo de informe duplicada.');
  }
  const entry = state.reports.get(command.reportId);
  if (!entry) siacNotFound_();

  if (command.action === 'archive') {
    if (isGateway) {
      if (entry.report.archived === true) siacFail_('INVALID_STATE', 'El informe ya se encuentra archivado.');
      if (entry.workflow?.editions instanceof Map) {
        for (const ed of entry.workflow.editions.values()) {
          if (['Enviado', 'Validado', 'Aprobado', 'Consolidado'].includes(ed.state) || ed.snapshot) {
            siacFail_('INVALID_STATE', 'No se puede archivar un informe que ya tuvo envíos formales o ediciones consolidadas.');
          }
        }
      }
      if (entry.workflow?.sectionStatuses instanceof Map) {
        for (const rec of entry.workflow.sectionStatuses.values()) {
          if (rec && (rec.status === 'en_revision' || rec.status === 'aprobado')) {
            siacFail_('INVALID_STATE', 'No se puede archivar un informe con secciones en revisión o aprobadas.');
          }
        }
      }
    }
    entry.report = {
      ...entry.report,
      archived: true,
      archivedAt: at,
      archivedBy: actor.email,
      ...(command.reason ? { archiveReason: command.reason } : {}),
    };
  } else {
    if (isGateway) {
      if (entry.report.archived !== true) siacFail_('INVALID_STATE', 'El informe no se encuentra archivado.');
      const prog = state.programs.get(entry.report.programId);
      if (!prog || prog.archived === true) {
        siacFail_('CONFLICT', 'No se puede restaurar un informe cuyo programa está archivado.');
      }
    }
    entry.report = {
      ...entry.report,
      archived: false,
      restoredAt: at,
      restoredBy: actor.email,
    };
  }

  const receipt = {
    operationId: command.operationId,
    reportId: entry.report.id,
    action: command.action,
    archived: entry.report.archived === true,
    replayed: false,
  };
  state.reportArchiveOps43.set(opKey, { action: evAction, command, receipt });
  return receipt;
}

function siac43ReportArchiveRpc_(runtime, payload, token) {
  return runtime.journalTransaction((events, append, store) => {
    const rawRegistry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, rawRegistry);
    const rawPrincipal = checkSession();
    const state = siacReplay_(events);
    const principal = siac43PrincipalWithAliases_(state, rawPrincipal);
    const command = siac43ValidateReportArchiveCommand_(payload);
    const entry = state.reports.get(command.reportId);
    if (!entry) siacNotFound_();
    if (!siac44HasCap_(principal, 'reports') && !siacGmailForReport_(entry, principal, 'coordination')) {
      siacNotFound_();
    }
    const actor = { email: principal.journalActorKey, role: 'coordinator' };
    const opKey = `${actor.email}:${command.operationId}`;
    const prior = state.reportArchiveOps43?.get(opKey);
    if (prior) {
      if (!siacWorkflowEqual_(prior.command, command)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return { ...prior.receipt, replayed: true };
    }

    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = {
      v: 3,
      id: eventId,
      at: new Date().toISOString(),
      actor,
      action: 'siac43ReportArchive',
      data: { command },
    };
    const receipt = siac43ProjectReportArchiveEvent_(state, event, true);
    checkSession();
    append(event);
    checkSession();
    return receipt;
  });
}

function siac43ProjectEvent_(state, event) {
  if (typeof SIAC43_MODEL_ACTIONS_ !== 'undefined' && SIAC43_MODEL_ACTIONS_.has(event.action) &&
      typeof siac43ProjectModelEvent_ === 'function') {
    return siac43ProjectModelEvent_(state, event);
  }
  if (event.action === 'siac43CreateProgram') {
    return siac43ProjectCreateProgramEvent_(state, event);
  }
  if (event.action === 'siac43ReconcileCatalog') {
    return siac43ProjectReconcileCatalogEvent_(state, event, false);
  }
  if (SIAC43_PROGRAM_GOV_ACTIONS_.has(event.action)) {
    return siac43ProjectProgramGovEvent_(state, event, false);
  }
  if (event.action === 'siac43ReportArchive') {
    return siac43ProjectReportArchiveEvent_(state, event, false);
  }
  const { v, id, at, actor, action, data } = event;
  if (v !== 3 || !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siacObject_(actor) || !siacHasOnlyFields_(actor, ['email', 'role']) ||
      siacEmail_(actor.email) !== actor.email || !SIAC_ROLES_.includes(actor.role) ||
      siacUuid_(id) !== id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at || !siacObject_(data) || !siacHasOnlyFields_(data, ['command']) ||
      !siacObject_(data.command) || !siacHasOnlyFields_(data.command, [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'input'])) {
    throw new Error('Formato de evento v3 SIAC 4.3 inválido.');
  }
  const { command } = data;
  if (siacUuid_(command.operationId) !== command.operationId) throw new Error('Operación v3 inválida.');
  const entry = siacReport_(state, command);
  if (entry.report.archived === true) siacNotFound_();
  const wf = entry.workflow;
  if (!wf) siacNotFound_();
  const edition = siacWorkflowCheckCurrent_(wf, command);
  siacWorkflowRequireEditable_(edition);
  const opKey = siacWorkflowOperationKey_(actor, command);
  if (wf.operations.has(opKey)) throw new Error('Operación v3 duplicada.');

  if (action === 'siac43AssignMatrix') {
    if (actor.role !== 'coordinator') throw new Error('Autoridad insuficiente para asignar matriz.');
    const input = siac43ValidateMatrixAssignmentInput_(entry, command.input, null, actor.email, false, state);
    if (!siacWorkflowEqual_(command.input, input)) throw new Error('Asignación de matriz no normalizada.');
    if (wf.matrixAssignments == null) wf.matrixAssignments = new Map();
    const assignmentIds = {};
    for (const item of input.assignments) {
      const section = entry.sections.get(item.sectionId);
      const leaderId = item.leaderId ?? item.assignees[0] ?? null;
      const supportIds = item.supportIds ?? item.assignees.slice(1);
      const priority = item.priority ?? 'media';
      entry.sections.set(item.sectionId, {
        ...section,
        assignee: item.assignees[0] ?? null,
        assignees: item.assignees,
        leaderId,
        supportIds,
        priority,
        dueDate: item.dueDate,
        matrixAreaId: item.areaId,
        matrixAspectIds: item.aspectIds,
        revision: section.revision + 1,
      });
      wf.assignmentEvents.set(item.sectionId, id);
      assignmentIds[item.sectionId] = id;
      const prevMeta = wf.matrixAssignments.get(item.sectionId);
      const createdAt = prevMeta?.createdAt ?? at;
      const prevHistory = Array.isArray(prevMeta?.history) ? prevMeta.history : [];
      wf.matrixAssignments.set(item.sectionId, {
        areaId: item.areaId,
        aspectIds: item.aspectIds,
        matrixFactorId: item.matrixFactorId ?? prevMeta?.matrixFactorId ?? null,
        characteristicId: item.characteristicId ?? prevMeta?.characteristicId ?? null,
        dueDate: item.dueDate,
        assignees: item.assignees,
        leaderId,
        supportIds,
        priority,
        assignedBy: actor.email,
        createdAt,
        at,
        history: [
          ...prevHistory,
          {
            at,
            actor: actor.email,
            leaderId,
            supportIds,
            dueDate: item.dueDate,
            priority,
            areaId: item.areaId,
            aspectIds: item.aspectIds,
          },
        ],
      });
    }
    wf.revision++;
    const receipt = {
      reportId: entry.report.id,
      operationId: command.operationId,
      editionId: edition.editionId,
      revision: wf.revision,
      state: edition.state,
      updatedCount: input.assignments.length,
      assignmentIds,
    };
    wf.operations.set(opKey, { action, command, receipt });
    wf.history.push({
      action,
      editionId: edition.editionId,
      revision: wf.revision,
      at,
      actor: actor.email,
      updatedCount: input.assignments.length,
      sectionIds: input.assignments.map(a => a.sectionId),
    });
    return receipt;
  }

  if (action === 'siac43SectionDecision') {
    const input = siac43ValidateDecisionInput_(entry, command.input);
    if (!siacWorkflowEqual_(command.input, input)) throw new Error('Decisión de sección no normalizada.');
    let section = entry.sections.get(input.sectionId);
    const currentStatus = siac43EffectiveStatus_(entry, section);
    const isAuthorStep = input.status === 'en_elaboracion' || input.status === 'en_revision';
    const isReviewStep = input.status === 'aprobado' || input.status === 'requiere_ajustes';

    if (isAuthorStep) {
      if (!siac42HierarchyAssigned_(entry, actor.email, input.sectionId)) {
        siacFail_('FORBIDDEN', 'Solo una persona asignada puede actualizar o enviar esta sección.');
      }
      if (input.status === 'en_elaboracion' && !['pendiente', 'en_elaboracion', 'requiere_ajustes'].includes(currentStatus)) {
        siacFail_('INVALID_STATE', 'La sección no puede pasar a elaboración desde su estado actual.');
      }
      if (input.status === 'en_revision') {
        if (!['pendiente', 'en_elaboracion', 'requiere_ajustes'].includes(currentStatus)) {
          siacFail_('INVALID_STATE', 'La sección no está lista para enviarse a revisión.');
        }
        const content = input.content ?? section.content;
        if (!content?.trim()) {
          siacFail_('INVALID_STATE', 'Debe diligenciar contenido antes de enviar a revisión.');
        }
        if (input.content !== undefined) {
          siacWorkflowProjectEdit_(entry, 'saveContent', {
            sectionId: input.sectionId, revision: input.contentRevision, content,
          }, actor);
          section = entry.sections.get(input.sectionId);
        }
      }
    } else if (isReviewStep) {
      if (actor.role !== 'coordinator') throw new Error('Rol insuficiente para decidir revisión.');
      if (currentStatus !== 'en_revision') {
        siacFail_('INVALID_STATE', 'Solo se pueden revisar o aprobar secciones en estado en_revision.');
      }
      const authors = siac43SectionAuthors_(entry, input.sectionId);
      if (authors.has(actor.email) || siac42HierarchyAssigned_(entry, actor.email, input.sectionId)) {
        siacFail_('FORBIDDEN', 'No puede revisar ni aprobar su propio envío (separación de funciones).');
      }
    }

    if (wf.sectionStatuses == null) wf.sectionStatuses = new Map();
    const prev = wf.sectionStatuses.get(input.sectionId);
    const nextRecord = {
      status: input.status,
      author: isAuthorStep ? actor.email : (prev?.author ?? null),
      submittedBy: input.status === 'en_revision' ? actor.email : (prev?.submittedBy ?? null),
      submittedAt: input.status === 'en_revision' ? at : (prev?.submittedAt ?? null),
      reviewer: isReviewStep ? actor.email : (prev?.reviewer ?? null),
      reviewedAt: isReviewStep ? at : (prev?.reviewedAt ?? null),
      observation: input.observation || (input.status === 'en_elaboracion' ? (prev?.observation ?? '') : ''),
      at,
      sectionRevision: section.revision,
      workflowRevision: wf.revision + 1,
    };
    wf.sectionStatuses.set(input.sectionId, nextRecord);
    wf.revision++;
    const receipt = {
      reportId: entry.report.id,
      operationId: command.operationId,
      editionId: edition.editionId,
      revision: wf.revision,
      state: edition.state,
      sectionId: input.sectionId,
      sectionRevision: section.revision,
      status: input.status,
    };
    wf.operations.set(opKey, { action, command, receipt });
    wf.history.push({
      action,
      editionId: edition.editionId,
      revision: wf.revision,
      at,
      actor: actor.email,
      sectionId: input.sectionId,
      status: input.status,
      ...(input.observation ? { observation: input.observation } : {}),
    });
    return receipt;
  }

  if (action === 'siac43SyncMatrixToReport') {
    const input = siac43ValidateSyncInput_(entry, command.input, state, false);
    if (!siacWorkflowEqual_(command.input, input)) throw new Error('Sincronización de matriz no normalizada.');
    if (actor.role !== 'coordinator' && !siac42HierarchyAssigned_(entry, actor.email, input.targetSectionId)) {
      siacFail_('FORBIDDEN', 'No tiene autorización para incorporar contenido en esta sección.');
    }
    const section = entry.sections.get(input.targetSectionId);
    siac43RequireSectionWritable_(entry, input.targetSectionId);
    const nextContent = siac43FormatSyncedContent_(section.content, input, state);
    siacTrackContent_(entry, section, nextContent, actor.email);
    const nextSectionRevision = section.revision + 1;
    entry.sections.set(section.id, {
      ...section,
      content: nextContent,
      revision: nextSectionRevision,
    });
    if (wf.matrixSyncs == null) wf.matrixSyncs = new Map();
    const prevSyncs = wf.matrixSyncs.get(section.id) ?? [];
    const aspectIds = input.aspectEntries.map(item => item.aspectId);
    wf.matrixSyncs.set(section.id, [
      ...prevSyncs,
      {
        matrixFactorId: input.matrixFactorId,
        targetSectionId: input.targetSectionId,
        aspectIds,
        mode: input.mode,
        actor: actor.email,
        at,
        operationId: command.operationId,
        sectionRevision: nextSectionRevision,
      },
    ]);
    if (wf.sectionStatuses == null) wf.sectionStatuses = new Map();
    const prevStatus = wf.sectionStatuses.get(section.id);
    wf.sectionStatuses.set(section.id, {
      ...(prevStatus ?? {}),
      status: 'en_elaboracion',
      author: actor.email,
      at,
      sectionRevision: nextSectionRevision,
      workflowRevision: wf.revision + 1,
    });
    wf.revision++;
    const receipt = {
      reportId: entry.report.id,
      operationId: command.operationId,
      editionId: edition.editionId,
      revision: wf.revision,
      state: edition.state,
      sectionId: section.id,
      sectionRevision: nextSectionRevision,
      matrixFactorId: input.matrixFactorId,
      aspectIds,
    };
    wf.operations.set(opKey, { action, command, receipt });
    wf.history.push({
      action,
      editionId: edition.editionId,
      revision: wf.revision,
      at,
      actor: actor.email,
      sectionId: section.id,
      matrixFactorId: input.matrixFactorId,
      aspectIds,
    });
    return receipt;
  }

  throw new Error('Operación v3 SIAC 4.3 desconocida.');
}

function siac43MutateReportRpc_(runtime, action, payload, token) {
  const allowed = SIAC43_MATRIX_ACTION_FIELDS_.get(action);
  if (!siacObject_(payload) || !siacHasOnlyFields_(payload, allowed)) {
    siacInput_('la solicitud');
  }
  const required = allowed.filter(field => !['programId', 'observation', 'content', 'contentRevision'].includes(field));
  if (required.some(key => !siacOwn_(payload, key) || payload[key] === undefined)) {
    siacInput_('la solicitud');
  }
  const operationId = siacWorkflowUuid_(payload.operationId, 'la operación');
  const editionId = siacWorkflowUuid_(payload.editionId, 'la edición');
  const expectedRevision = siacWorkflowRevision_(payload.expectedRevision);

  let mailNotices = [];
  const committed = runtime.journalTransaction((events, append, store) => {
    const rawRegistry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, rawRegistry);
    const rawPrincipal = checkSession();
    const state = siacReplay_(events);
    const principal = siac43PrincipalWithAliases_(state, rawPrincipal);
    const registry = siac43RegistryWithAliases_(state, rawRegistry);
    const entry = siacReport_(state, payload);
    if (entry.report.archived === true) siacNotFound_();
    if (payload.programId !== undefined && payload.programId !== entry.report.programId) siacNotFound_();
    const wf = entry.workflow;
    if (!wf) siacNotFound_();
    const edition = siacWorkflowCheckCurrent_(wf, { editionId, expectedRevision });
    siacWorkflowRequireEditable_(edition);

    const isCoord = siacGmailForReport_(entry, principal, 'coordination');
    const isReviewer = siacGmailReviewer_(entry, principal);
    const isApprover = siacGmailForReport_(entry, principal, 'approver');
    const canAssignCap = siac44HasCap_(principal, 'assign');
    const canReviewCap = siac44HasCap_(principal, 'review');
    const canReportsCap = siac44HasCap_(principal, 'reports');

    let actorRole;
    let normalizedInput;
    if (action === 'siac43AssignMatrix') {
      if (!canAssignCap && !isCoord) siacNotFound_();
      actorRole = 'coordinator';
      normalizedInput = siac43ValidateMatrixAssignmentInput_(entry, { assignments: payload.assignments }, registry, principal.journalActorKey, true, state);
    } else if (action === 'siac43SectionDecision') {
      const candidateInput = siac43ValidateDecisionInput_(entry, {
        sectionId: payload.sectionId,
        status: payload.status,
        observation: payload.observation,
        ...(siacOwn_(payload, 'content') ? { content: payload.content } : {}),
        ...(siacOwn_(payload, 'contentRevision') ? { contentRevision: payload.contentRevision } : {}),
      });
      if (candidateInput.status === 'en_elaboracion' || candidateInput.status === 'en_revision') {
        if (!siac42HierarchyAuthor_(entry, principal, candidateInput.sectionId)) siacNotFound_();
        actorRole = 'contributor';
      } else {
        if (!canReviewCap && !isCoord && !isReviewer && !isApprover) siacNotFound_();
        actorRole = 'coordinator';
      }
      normalizedInput = candidateInput;
    } else if (action === 'siac43SyncMatrixToReport') {
      const candidateInput = siac43ValidateSyncInput_(entry, {
        matrixFactorId: payload.matrixFactorId,
        targetSectionId: payload.targetSectionId,
        aspectEntries: payload.aspectEntries,
        mode: payload.mode,
      }, state);
      if (!canReportsCap && !canAssignCap && !isCoord && !siac42HierarchyAuthor_(entry, principal, candidateInput.targetSectionId)) {
        siacNotFound_();
      }
      actorRole = (canReportsCap || canAssignCap || isCoord) ? 'coordinator' : 'contributor';
      normalizedInput = candidateInput;
    }

    const actor = { email: principal.journalActorKey, role: actorRole };
    const command = {
      reportId: entry.report.id,
      editionId,
      expectedRevision,
      operationId,
      input: normalizedInput,
    };
    const prior = siacWorkflowPrevious_(entry, action, command, actor);
    if (prior) {
      checkSession();
      return prior.receipt;
    }

    if (action === 'siac43SectionDecision' && actorRole === 'contributor') {
      siac43RequireOpenDeadline_(entry, normalizedInput.sectionId);
    } else if (action === 'siac43SyncMatrixToReport') {
      siac43RequireOpenDeadline_(entry, normalizedInput.targetSectionId);
    }
    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const contextId = Utilities.getUuid();
    if (state.eventIds.has(contextId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = {
      v: 3,
      id: contextId,
      at: new Date().toISOString(),
      actor,
      action,
      data: { command },
    };
    const receipt = siac43ProjectEvent_(state, event);
    checkSession();
    append(event);
    checkSession();
    if (runtime.mail?.enabled?.()) {
      mailNotices = siac43CollectMutationMail_(state, registry, action, payload, receipt, principal, runtime.config);
    }
    return receipt;
  });
  if (mailNotices.length) siac43DispatchMailNotices_(runtime, mailNotices);
  return committed;
}

function siac43Rpc_(runtime, action, payload, token) {
  runtime.requireConfig();
  if (!siacGmailValue32_(token)) siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada.');
  if (!SIAC43_MATRIX_ACTION_FIELDS_.has(action)) siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  switch (action) {
    case 'siac43UsersList': return siac43UsersListRpc_(runtime, payload, token);
    case 'siac43UserInvite': return siac43UserInviteRpc_(runtime, payload, token);
    case 'siac43UserUpdate': return siac43UserUpdateRpc_(runtime, payload, token);
    case 'siac43UserToggle': return siac43UserToggleRpc_(runtime, payload, token);
    case 'siac43UserAudit': return siac43UserAuditRpc_(runtime, payload, token);
    case 'siac43OwnerTransferPropose': return siac43OwnerTransferProposeRpc_(runtime, payload, token);
    case 'siac43OwnerTransferCancel': return siac43OwnerTransferCancelRpc_(runtime, payload, token);
    case 'siac43OwnerTransferAccept': return siac43OwnerTransferAcceptRpc_(runtime, payload, token);
    case 'siac43NotificationsList': return siac43NotificationsListRpc_(runtime, payload, token);
    case 'siac43NotifyAck': return siac43NotifyAckRpc_(runtime, payload, token);
    case 'siac43NotifyMarkAll': return siac43NotifyMarkAllRpc_(runtime, payload, token);
    case 'siac43MyWorkspace': return siac43MyWorkspaceRpc_(runtime, payload, token);
    case 'siac43ModelGet': return siac43ModelGetRpc_(runtime, payload, token);
    case 'siac43ModelMutate': return siac43ModelMutateRpc_(runtime, payload, token);
    case 'siac43ModelReconcile': return siac43ModelReconcileRpc_(runtime, payload, token);
    case 'siac43ModelPropagateDrafts': return siac43ModelPropagateDraftsRpc_(runtime, payload, token);
    case 'siac43CreateProgram': return siac43CreateProgramRpc_(runtime, payload, token);
    case 'siac43CheckProgramName': return siac43CheckProgramNameRpc_(runtime, payload, token);
    case 'siac43ReconcileCatalog': return siac43ReconcileCatalogRpc_(runtime, token);
    case 'siac43ProgramApproversSet': return siac43ProgramApproversSetRpc_(runtime, payload, token);
    case 'siac43ProgramRequestCreate': return siac43ProgramRequestCreateRpc_(runtime, payload, token);
    case 'siac43ProgramRequestDecide': return siac43ProgramRequestDecideRpc_(runtime, payload, token);
    case 'siac43ProgramRequestResubmit': return siac43ProgramRequestResubmitRpc_(runtime, payload, token);
    case 'siac43ReportArchive': return siac43ReportArchiveRpc_(runtime, payload, token);
    case 'siac43AssignMatrix':
    case 'siac43SectionDecision':
    case 'siac43SyncMatrixToReport':
      return siac43MutateReportRpc_(runtime, action, payload, token);
    default:
      siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  }
}

function siac44Pbkdf2Hex_(password, saltHex, pepper, iterations) {
  const keyBytes = Utilities.newBlob(`${password}:${pepper}`).getBytes();
  const saltBytes = Utilities.newBlob(`${saltHex}:1`).getBytes();
  let u = Utilities.computeHmacSha256Signature(saltBytes, keyBytes);
  const acc = u.map(b => b & 255);
  for (let i = 1; i < iterations; i++) {
    u = Utilities.computeHmacSha256Signature(u, keyBytes);
    for (let j = 0; j < acc.length; j++) acc[j] ^= (u[j] & 255);
  }
  return siacGmailHex_(acc);
}

function siac44ValidPassword_(password, email) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128 ||
      password.trim() !== password || /[\x00-\x1f\x7f]/.test(password)) return false;
  const lower = password.toLowerCase();
  const em = typeof email === 'string' ? email.toLowerCase() : '';
  if (em && (lower === em || lower.includes(em))) return false;
  return true;
}

function siac44SendCodeMail_(runtime, toEmail, recipientName, purpose, code) {
  if (!runtime?.mail?.enabled?.() || runtime.mail.remainingQuota() <= 10) return false;
  const escape = v => String(v || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const title = purpose === 'recovery' ? 'Recuperación de acceso en SIAC' : 'Código temporal de ingreso a SIAC';
  const name = typeof recipientName === 'string' ? recipientName.replace(/[\r\n]+/g, ' ').trim() : '';
  const body = `${name ? `Hola, ${name}.\n` : ''}${title}.\nCódigo temporal (válido por 10 minutos, un solo uso): ${code}\nSi no solicitó este código, ignore este mensaje.`;
  const htmlBody = '<div lang="es" style="font-family:Arial,sans-serif;color:#002642">' +
    '<h1>SIAC · Universidad Cooperativa de Colombia</h1>' +
    (name ? `<p>Hola, ${escape(name)}.</p>` : '') +
    `<p>${escape(title)}.</p><p>Código temporal (válido por 10 minutos, un solo uso): <strong>${escape(code)}</strong></p>` +
    '<p>Si no solicitó este código, ignore este mensaje.</p></div>';
  return runtime.mail.send({ to: toEmail, subject: `[SIAC UCC] ${title}`, body, htmlBody });
}

function siac44LocalAuthRpc_(runtime, action, input) {
  const otpTtlMs = 10 * 60 * 1000;
  const otpCooldownMs = 60 * 1000;
  const otpHourMs = 60 * 60 * 1000;
  const lockMs = 5 * 60 * 1000;
  const kdfIterations = 5000;
  const isPrivileged = p => Boolean(p && Array.isArray(p.grants) && p.grants.some(g =>
    ['admin', 'owner_admin', 'superadministrador', 'superadmin_delegado', 'gestor_planeacion'].includes(g?.role)));
  const isPendingPrivileged = p => Boolean(p && Array.isArray(p.intendedGrants) && p.intendedGrants.some(g =>
    ['admin', 'owner_admin', 'superadministrador', 'superadmin_delegado', 'gestor_planeacion'].includes(g?.role)));

  if (!runtime?.localAuth || typeof runtime.localAuthTransaction !== 'function') siacGmailDeny_();

  if (action === 'requestCode' || action === 'recoverRequest') {
    if (!siacGmailFields_(input, ['email'])) siacGmailDeny_();
    const email = siacGmailCanonicalEmail_(typeof input.email === 'string' ? input.email.trim() : '');
    if (!email) return { accepted: true };
    let pendingMail = null;
    runtime.localAuthTransaction(store => {
      const view = runtime.registry.state(store);
      const mailbox = siacGmailMailboxKey_(email);
      const pid = view.mailboxes.get(mailbox);
      const p = pid ? view.principals.get(pid) : null;
      if (!p || p.email !== email) return;
      const isInviteFlow = action === 'requestCode';
      if (isInviteFlow) {
        const eligiblePending = p.status === 'pending' && p.invitedByAdmin === true;
        const eligibleBoundNoPass = p.status === 'bound' && p.active === true;
        if (!eligiblePending && !eligibleBoundNoPass) return;
      } else {
        if (p.status !== 'bound' || p.active !== true || isPrivileged(p) || isPendingPrivileged(p)) return;
      }
      const at = Date.now();
      const rec = runtime.localAuth.readFor(p.id);
      if (isInviteFlow && p.status === 'bound' && rec.passwordHash) return;
      if (rec.otpLastSentAt && at - rec.otpLastSentAt < otpCooldownMs) return;
      let windowStart = rec.otpWindowStart || at;
      let sentCount = rec.otpSentCount || 0;
      if (at - windowStart >= otpHourMs) {
        windowStart = at;
        sentCount = 0;
      }
      if (sentCount >= 5) return;
      if (typeof runtime.localAuth.consumeGlobalOtpBudget === 'function' &&
          !runtime.localAuth.consumeGlobalOtpBudget(at)) return;
      const code = runtime.localAuth.randomDigits6(action);
      const expiresAt = at + otpTtlMs;
      const purpose = isInviteFlow ? 'invite' : 'recovery';
      const otpHash = runtime.localAuth.macSecret('otp-v1', `${p.id}:${purpose}:${code}:${expiresAt}`);
      runtime.localAuth.writeFor(p.id, {
        ...rec,
        otpHash,
        otpPurpose: purpose,
        otpExpiresAt: expiresAt,
        otpAttempts: 0,
        otpWindowStart: windowStart,
        otpSentCount: sentCount + 1,
        otpLastSentAt: at,
      });
      pendingMail = { toEmail: p.email, name: p.fullName || p.name || '', purpose, code };
    });
    if (pendingMail) {
      siac44SendCodeMail_(runtime, pendingMail.toEmail, pendingMail.name, pendingMail.purpose, pendingMail.code);
    }
    return { accepted: true };
  }

  if (action === 'verifyCode') {
    if (!siacGmailFields_(input, ['email', 'code']) || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) {
      siacGmailDeny_();
    }
    const email = siacGmailCanonicalEmail_(typeof input.email === 'string' ? input.email.trim() : '');
    if (!email) siacGmailDeny_();
    return runtime.localAuthTransaction(store => {
      const view = runtime.registry.state(store);
      const pid = view.mailboxes.get(siacGmailMailboxKey_(email));
      const p = pid ? view.principals.get(pid) : null;
      if (!p || p.email !== email || (p.status !== 'bound' && !(p.status === 'pending' && p.invitedByAdmin === true))) {
        siacGmailDeny_();
      }
      const at = Date.now();
      const rec = runtime.localAuth.readFor(p.id);
      if (rec.otpPurpose !== 'invite' || !rec.otpHash || !rec.otpExpiresAt || at >= rec.otpExpiresAt || rec.otpAttempts >= 5) {
        siacGmailDeny_();
      }
      const expected = runtime.localAuth.macSecret('otp-v1', `${p.id}:invite:${input.code}:${rec.otpExpiresAt}`);
      if (!siacGmailEqual_(expected, rec.otpHash)) {
        const nextAttempts = rec.otpAttempts + 1;
        runtime.localAuth.writeFor(p.id, {
          ...rec,
          otpAttempts: nextAttempts,
          ...(nextAttempts >= 5 ? { otpHash: null, otpPurpose: null, otpExpiresAt: null } : {}),
        });
        siacGmailDeny_();
      }
      const nextCredVersion = rec.credVersion + 1;
      runtime.localAuth.writeFor(p.id, {
        ...rec,
        credVersion: nextCredVersion,
        mustChangePassword: true,
        otpHash: null,
        otpPurpose: null,
        otpExpiresAt: null,
        otpAttempts: 0,
      });
      if (p.status === 'pending') {
        runtime.registry.mutate(store, { localAuth: true }, {
          action: 'localBind',
          requestId: `lbind_${Utilities.getUuid()}`,
          principalId: p.id,
        });
      }
      const fresh = runtime.registry.state(store).principals.get(p.id);
      if (!fresh || fresh.active !== true || fresh.status !== 'bound') siacGmailDeny_();
      return runtime.auth.issueLocal(fresh, nextCredVersion, true, store);
    });
  }

  if (action === 'changePassword') {
    if (!siacObject_(input) || (!siacGmailFields_(input, ['token', 'newPassword']) &&
        !siacGmailFields_(input, ['token', 'currentPassword', 'newPassword'])) ||
        !siacGmailValue32_(input.token)) siacGmailDeny_();
    return runtime.localAuthTransaction(store => {
      const session = runtime.auth.session(input.token, store);
      if (!session || !session._localSession) siacGmailDeny_();
      const view = runtime.registry.state(store);
      const p = view.principals.get(session.id);
      if (!p || p.active !== true || p.status !== 'bound' || p.epoch !== session.epoch) siacGmailDeny_();
      const rec = runtime.localAuth.readFor(p.id);
      if (rec.credVersion !== session._localSession.credVersion) siacGmailDeny_();
      if (!session._localSession.mustChangePassword) {
        if (typeof input.currentPassword !== 'string' || !rec.passwordHash || !rec.passwordSalt) siacGmailDeny_();
        const pepper = runtime.localAuth.macSecret('kdf-pepper', p.id);
        const curHash = siac44Pbkdf2Hex_(input.currentPassword, rec.passwordSalt, pepper, rec.kdfIterations || kdfIterations);
        if (!siacGmailEqual_(curHash, rec.passwordHash)) siacGmailDeny_();
      }
      if (!siac44ValidPassword_(input.newPassword, p.email)) siacGmailDeny_();
      const salt = runtime.localAuth.randomHex('salt');
      const pepper = runtime.localAuth.macSecret('kdf-pepper', p.id);
      const passwordHash = siac44Pbkdf2Hex_(input.newPassword, salt, pepper, kdfIterations);
      const nextCredVersion = rec.credVersion + 1;
      runtime.localAuth.writeFor(p.id, {
        ...rec,
        credVersion: nextCredVersion,
        passwordHash,
        passwordSalt: salt,
        kdfIterations,
        mustChangePassword: false,
        failedLogins: 0,
        lockUntil: 0,
      });
      runtime.auth.logout(input.token, store);
      const issued = runtime.auth.issueLocal(p, nextCredVersion, false, store);
      return { ...issued, previousRevoked: true };
    });
  }

  if (action === 'login') {
    if (!siacGmailFields_(input, ['email', 'password']) || typeof input.password !== 'string' ||
        !input.password.length || input.password.length > 128) siacGmailDeny_();
    const email = siacGmailCanonicalEmail_(typeof input.email === 'string' ? input.email.trim() : '');
    if (!email) siacGmailDeny_();
    return runtime.localAuthTransaction(store => {
      const view = runtime.registry.state(store);
      const pid = view.mailboxes.get(siacGmailMailboxKey_(email));
      const p = pid ? view.principals.get(pid) : null;
      if (!p || p.email !== email || p.status !== 'bound' || p.active !== true) siacGmailDeny_();
      const at = Date.now();
      const rec = runtime.localAuth.readFor(p.id);
      if (rec.lockUntil && at < rec.lockUntil) siacGmailDeny_();
      if (!rec.passwordHash || !rec.passwordSalt || rec.mustChangePassword === true) siacGmailDeny_();
      const pepper = runtime.localAuth.macSecret('kdf-pepper', p.id);
      const computed = siac44Pbkdf2Hex_(input.password, rec.passwordSalt, pepper, rec.kdfIterations || kdfIterations);
      if (!siacGmailEqual_(computed, rec.passwordHash)) {
        const nextFail = rec.failedLogins + 1;
        runtime.localAuth.writeFor(p.id, {
          ...rec,
          failedLogins: nextFail >= 5 ? 0 : nextFail,
          lockUntil: nextFail >= 5 ? at + lockMs : rec.lockUntil,
        });
        siacGmailDeny_();
      }
      if (rec.failedLogins !== 0 || rec.lockUntil !== 0) {
        runtime.localAuth.writeFor(p.id, { ...rec, failedLogins: 0, lockUntil: 0 });
      }
      return runtime.auth.issueLocal(p, rec.credVersion, false, store);
    });
  }

  if (action === 'recoverConfirm') {
    if (!siacGmailFields_(input, ['email', 'code', 'newPassword']) ||
        typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) siacGmailDeny_();
    const email = siacGmailCanonicalEmail_(typeof input.email === 'string' ? input.email.trim() : '');
    if (!email) siacGmailDeny_();
    return runtime.localAuthTransaction(store => {
      const view = runtime.registry.state(store);
      const pid = view.mailboxes.get(siacGmailMailboxKey_(email));
      const p = pid ? view.principals.get(pid) : null;
      if (!p || p.email !== email || p.status !== 'bound' || p.active !== true || isPrivileged(p)) siacGmailDeny_();
      const at = Date.now();
      const rec = runtime.localAuth.readFor(p.id);
      if (rec.otpPurpose !== 'recovery' || !rec.otpHash || !rec.otpExpiresAt || at >= rec.otpExpiresAt || rec.otpAttempts >= 5) {
        siacGmailDeny_();
      }
      const expected = runtime.localAuth.macSecret('otp-v1', `${p.id}:recovery:${input.code}:${rec.otpExpiresAt}`);
      if (!siacGmailEqual_(expected, rec.otpHash)) {
        const nextAttempts = rec.otpAttempts + 1;
        runtime.localAuth.writeFor(p.id, {
          ...rec,
          otpAttempts: nextAttempts,
          ...(nextAttempts >= 5 ? { otpHash: null, otpPurpose: null, otpExpiresAt: null } : {}),
        });
        siacGmailDeny_();
      }
      if (!siac44ValidPassword_(input.newPassword, p.email)) siacGmailDeny_();
      const salt = runtime.localAuth.randomHex('salt');
      const pepper = runtime.localAuth.macSecret('kdf-pepper', p.id);
      const passwordHash = siac44Pbkdf2Hex_(input.newPassword, salt, pepper, kdfIterations);
      const nextCredVersion = rec.credVersion + 1;
      runtime.localAuth.writeFor(p.id, {
        ...rec,
        credVersion: nextCredVersion,
        passwordHash,
        passwordSalt: salt,
        kdfIterations,
        mustChangePassword: false,
        otpHash: null,
        otpPurpose: null,
        otpExpiresAt: null,
        otpAttempts: 0,
        failedLogins: 0,
        lockUntil: 0,
      });
      runtime.registry.mutate(store, { localAuth: true }, {
        action: 'recoveryRevoke',
        requestId: `rec_${Utilities.getUuid()}`,
        principalId: p.id,
      });
      return { recovered: true };
    });
  }

  siacGmailDeny_();
}
