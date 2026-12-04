const SIAC_GMAIL_WORKFLOW_MUTATIONS_ = new Set([
  'workflowActivate', 'workflowAssign', 'assignSection', 'saveContent', 'saveMaterials',
  'workflowTransition', 'evidenceLink', 'evidenceAttach',
]);
const SIAC_GMAIL_REGISTRY_MUTATIONS_ = new Set(['preregister', 'issueAdmission', 'bind', 'setGrants', 'suspend', 'restore', 'revoke']);

// Browser contract: reportId selects the canonical report; programId, when
// supplied, is a consistency assertion. workflowReadEdition is always frozen.
// getReport/workflowGet default to the newest authorized view. evidenceDownload
// requires editionId and defaults to frozen; echo source:'live' for a draft.
// IDs from reviewerCandidates / assigneeCandidates, never email addresses,
// feed workflowActivate.reviewerId and workflowAssign.assignees. Materials use
// the editable tableTemplates for the source section, not the rendered tables
// at its anchor. Writes send reportId, editionId, expectedRevision and a
// client-generated operationId, plus section revision for content/materials.
// evidenceOperationStatus accepts exactly that original command key tuple;
// NOT_FOUND is not proof that a previous write failed or never applied.
function siacGmailRequest_(action, payload) {
  const extra = ['programId'];
  let allowed, required = [];
  if (SIAC_GMAIL_WORKFLOW_MUTATIONS_.has(action)) {
    allowed = [...SIAC_ACTION_FIELDS_.get(action), ...extra];
    required = action === 'workflowActivate' ? ['reportId', 'reviewerId', 'operationId'] : SIAC_WORKFLOW_COMMAND_FIELDS_;
    if (action === 'workflowActivate') allowed = [...allowed.filter(key => key !== 'reviewerEmail'), 'reviewerId'];
    if (action === 'saveMaterials') allowed.push('origins');
  } else {
    switch (action) {
      case 'list': case 'syncPrograms': case 'registryList': allowed = []; break;
      case 'createProgram': case 'createReport': allowed = SIAC_ACTION_FIELDS_.get(action); break;
      case 'registryMutate': {
        if (!siacObject_(payload) || !SIAC_GMAIL_REGISTRY_MUTATIONS_.has(payload.action)) siacInput_('la operación del padrón');
        allowed = required = ['action', 'requestId', ...SIAC_GMAIL_REGISTRY_ACTION_FIELDS_[payload.action]];
        break;
      }
      case 'getReport': case 'workflowGet': case 'reportBundle':
        allowed = ['reportId', ...extra, 'editionId', 'sectionId', 'source'];
        required = ['reportId']; break;
      case 'workflowReadEdition':
        allowed = ['reportId', ...extra, 'editionId', 'sectionId'];
        required = ['reportId', 'editionId']; break;
      case 'evidenceList':
        allowed = [...SIAC_ACTION_FIELDS_.get(action), ...extra, 'source'];
        required = ['reportId']; break;
      case 'evidenceDownload':
        allowed = ['reportId', ...extra, 'editionId', 'sectionId', 'source', 'evidenceId', 'versionId'];
        required = ['reportId', 'editionId', 'evidenceId', 'versionId']; break;
      case 'evidenceOperationStatus':
        allowed = [...SIAC_WORKSPACE_STATUS_KEYS_, ...extra];
        required = SIAC_WORKSPACE_STATUS_KEYS_; break;
      case 'evidenceUpload':
        allowed = required = ['command', 'fileName', 'mimeType', 'base64']; break;
      case 'evidenceBlob': // Private command nested under evidenceUpload only.
        allowed = [...SIAC_EVIDENCE_FIELDS_, ...extra]; required = SIAC_WORKFLOW_COMMAND_FIELDS_; break;
      case 'exportDocument':
        allowed = ['reportId', ...extra, 'editionId', 'format']; required = ['reportId', 'editionId', 'format']; break;
      default: siacFail_('INVALID_ACTION', 'Operación no reconocida.');
    }
  }
  if (!siacHasOnlyFields_(payload, allowed) || required.some(key => !siacOwn_(payload, key) || payload[key] === undefined)) {
    siacInput_('la solicitud');
  }
  if (siacOwn_(payload, 'source') && (!['live', 'frozen'].includes(payload.source) || payload.editionId === undefined)) {
    siacInput_('el origen de la edición');
  }
  if (action === 'evidenceUpload') siacGmailRequest_('evidenceBlob', payload.command);
  if (action === 'exportDocument' && !['pdf', 'docx'].includes(payload.format)) siacInput_('el formato');
}

function siacGmailLayouts_() {
  return typeof siacDocumentLayouts_ === 'function' ? siacDocumentLayouts_() : {};
}

function siacGmailSession_(runtime, token, store, registry) {
  const session = runtime.auth.session(token, store);
  const p = registry.principals.get(session?.id);
  if (p?.active !== true || p.epoch !== session.epoch || p.journalActorKey !== session.journalActorKey ||
      siacEmail_(p.journalActorKey) !== p.journalActorKey) {
    siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');
  }
  return p;
}

function siacGmailInJournal_(runtime, token, action, payload, work) {
  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const principal = siacGmailSession_(runtime, token, store, registry);
    const state = siacReplay_(events);
    const access = siacGmailAuthorize_(state, registry, principal, action, payload);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const result = work({ access, state, principal, registry, events, checkSession,
      append(event) { checkSession(); append(event); } });
    checkSession(); // Allows expiry to win even during replay/projection.
    return result;
  });
}

// No nested adapter lock and no external I/O. The port lends only this
// authorized snapshot during a single synchronous domain call.
function siacGmailDomain_(request, config, work, { readOnly = false, eventId } = {}) {
  const { access, events, append } = request;
  let open = true, used = false;
  const context = {
    actors: access.roster ?? { [access.actor.email]: access.actor.role },
    email: access.actor.email,
    eventCapacity: config.eventCapacity,
    workflowPolicy: config.workflowPolicy,
    get catalog() { return siacCatalog_(); },
    get programSeed() { return siacProgramSeed_(); },
    get documentLayouts() { return siacGmailLayouts_(); },
    id: eventId === undefined ? () => Utilities.getUuid() : () => eventId,
    now: () => new Date().toISOString(),
    strictEvidenceStatus: true,
    deriveEvidenceStorageId: key => siacWorkspaceStorageUuid_(config.secret, key),
    transaction(callback) {
      if (!open || used) siacGmailDeny_();
      used = true;
      return callback(events, event => {
        if (!open || readOnly) siacGmailDeny_();
        if (typeof siac43RequireOpenDeadline_ === 'function') {
          const input = event.data?.command?.input;
          if (event.action === 'saveContent' || event.action === 'saveMaterials') {
            siac43RequireOpenDeadline_(access.entry, input.sectionId);
          } else if (['evidenceLink', 'evidenceBlob', 'evidenceAttach'].includes(event.action)) {
            const today = siac43BogotaDate_();
            for (const sectionId of input.sectionIds) {
              siac43RequireOpenDeadline_(access.entry, sectionId, today);
            }
          }
        }
        append(event);
      });
    },
  };
  try { return work(context, access.actor); }
  finally { open = false; }
}

// Browser indices address only the original order in the exact section cut.
// null means an explicitly new row; never auto-match projected text, which
// can be identical for distinct hidden originals.
function siacGmailMaterialOrigins_(source, materials) {
  if (!siacGmailFields_(source, ['tables', 'references']) ||
      !Array.isArray(source.tables) || source.tables.length !== materials.tables.length) siacInput_('el origen de materiales');
  const indices = (list, length) => {
    if (!Array.isArray(list) || list.length !== length) siacInput_('el origen de materiales');
    let previous = -1;
    return Array.from(list, id => {
      if (id === null) return null;
      // The editor never reorders existing rows. In particular a row cannot
      // be used twice, or implicitly donated to a row that takes its position.
      if (!Number.isSafeInteger(id) || id <= previous) siacInput_('el origen de materiales');
      previous = id;
      return id;
    });
  };
  return {
    tables: Array.from(source.tables, (table, i) => {
      const { templateId, rows } = materials.tables[i];
      if (!siacGmailFields_(table, ['templateId', 'rowIndices']) || table.templateId !== templateId) siacInput_('el origen de materiales');
      return { templateId, rowIndices: indices(table.rowIndices, rows.length) };
    }),
    references: indices(source.references, materials.references.length),
  };
}

function siacGmailPreserveMaterials_(section, materials, origins, text) {
  const tablesByTemplate = new Map((section.tables ?? []).map(table => [table.templateId, table.rows]));
  const textarea = value => value.replace(/\r\n?/g, '\n');
  const originalAt = (rows, index) => {
    if (!rows || index >= rows.length) siacInput_('el origen de materiales');
    return rows[index];
  };
  return {
    tables: materials.tables.map(({ templateId, rows }, i) => ({
      templateId,
      rows: rows.map((cells, j) => {
        const index = origins.tables[i].rowIndices[j];
        if (index === null) return cells;
        const old = originalAt(tablesByTemplate.get(templateId), index);
        return cells.map((cell, col) => textarea(cell) === textarea(text(old[col])) ? old[col] : cell);
      }),
    })),
    references: materials.references.map((reference, i) => {
      const index = origins.references[i];
      if (index === null) return reference;
      const old = originalAt(section.references ?? [], index);
      const visible = siacGmailMaterialReferenceDto_(old, text);
      const url = reference.url === visible.url ? old.url : reference.url;
      return { title: reference.title === visible.title ? old.title : reference.title, ...(url === undefined ? {} : { url }) };
    }),
  };
}

function siacGmailMaterialsCommand_(request, config) {
  const { access, principal } = request;
  const { entry, actor, domainPayload: { origins: submittedOrigins, ...payload } } = access;
  const sectionId = siacLabel_(payload.sectionId, 'la sección');
  const section = entry.sections.get(sectionId);
  const layout = entry.documentLayout ?? siacVersionLayout_(siacGmailLayouts_(), entry.report.macrostructureId);
  const templates = layout?.[section.id]?.tables ?? [];
  const editable = new Set(templates.filter(table => siacGmailAuthor_(entry, principal,
    entry.sections.get(table.anchorId ?? section.id))).map(table => table.id));
  const materials = siacMaterials_(payload.tables, payload.references, templates.filter(table => editable.has(table.id)));
  const origins = submittedOrigins === undefined ? undefined : siacGmailMaterialOrigins_(submittedOrigins, materials);
  const keys = siacWorkflowCommandKeys_(entry, payload);
  const revision = siacWorkflowRevision_(payload.revision);
  // V4 stores only the mixed command. Seal the client-owned portion in the
  // event UUID (separate purpose) so changed grants cannot turn originally
  // preserved rows into an alternative payload with the same receipt.
  const digest = siacGmailDigest_({ ...keys, input: { sectionId, revision, ...materials,
    ...(origins === undefined ? {} : { origins }) } });
  const eventId = siacWorkspaceStorageUuid_(config.secret, {
    actorEmail: JSON.stringify(['siac-gmail-materials-event-v1', actor.email, digest]),
    reportId: keys.reportId, operationId: keys.operationId,
  });
  const prior = entry.workflow.operations.get(siacWorkflowOperationKey_(actor, keys));
  if (prior) {
    const index = request.events.findIndex(event => event.v === 2 && event.id === eventId && event.action === 'saveMaterials' &&
      event.actor.email === actor.email && siacWorkflowEqual_(event.data.command, prior.command));
    if (index < 0 || prior.action !== 'saveMaterials') siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
    const before = siacReplay_(request.events.slice(0, index)).reports.get(keys.reportId);
    const origin = before?.sections.get(sectionId);
    if (!origin || before.workflow?.editionId !== keys.editionId ||
        before.workflow.revision !== keys.expectedRevision || origin.revision !== revision) siacNotFound_();
    const historical = prior.command.input.tables;
    const retained = new Set(historical.map(table => table.templateId));
    // The replacement payload need not name a deletion. Reauthorize actual
    // omissions against the original before/after pair, not today's rows.
    if ((origin.tables ?? []).some(table => !retained.has(table.templateId) && !editable.has(table.templateId))) {
      siacNotFound_();
    }
    return { eventId, domain: { ...payload, tables: historical, references: prior.command.input.references } };
  }
  // Domain saves replace the whole table array. Preserve rows whose anchors
  // the caller cannot edit without using them in the browser projection.
  let update = materials;
  if (origins !== undefined) {
    siacWorkflowCheckCurrent_(entry.workflow, keys);
    siacCheckRevision_(revision, section.revision);
    update = siacGmailPreserveMaterials_(section, materials, origins, siacGmailText_(config));
  }
  const preserved = (section.tables ?? []).filter(table => !editable.has(table.templateId));
  return { eventId, domain: { ...payload, ...update, tables: [...update.tables, ...preserved] } };
}

function siacGmailActivationPolicy_(policy, sections) {
  if (!policy) return policy;
  const scoped = { ...policy };
  for (const key of ['requiredSectionIds', 'requiredTableSectionIds', 'requiredEvidenceSectionIds']) {
    if (Array.isArray(policy[key])) scoped[key] = policy[key].filter(id => sections.has(id));
  }
  return scoped;
}

function siacGmailRunMutation_(action, payload, runtime, token) {
  const invoke = (request, options) => {
    const config = runtime.config;
    const { eventId, domain } = action === 'saveMaterials' ? siacGmailMaterialsCommand_(request, config) :
      { domain: request.access.domainPayload ?? payload };
    return siacGmailDomain_(request, config, (context, actor) => {
      if (action === 'workflowActivate') {
        context.workflowPolicy = siacGmailActivationPolicy_(context.workflowPolicy, request.access.entry.sections);
      }
      return siacRun_(action, domain, context, actor);
    }, { ...options, eventId });
  };
  const result = siacGmailInJournal_(runtime, token, action, payload, request => invoke(request));
  // A change made after the journal provider call can revoke an otherwise
  // valid acknowledgement. Read again, never append a second event.
  return siacGmailInJournal_(runtime, token, action, payload, request => {
    if (SIAC_GMAIL_WORKFLOW_MUTATIONS_.has(action)) {
      const receipt = invoke(request, { readOnly: true });
      if (!siacWorkflowEqual_(result, receipt)) siacNotFound_();
      return siacWorkspaceProjectKeys_(receipt, [...SIAC_WORKSPACE_RECEIPT_KEYS_, 'sectionId', 'sectionRevision']);
    }
    const text = siacGmailText_(runtime.config);
    if (action === 'createProgram') {
      const program = request.state.programs.get(result.id);
      if (!siacWorkflowEqual_(program, result)) siacNotFound_();
      return siacGmailProgramDto_(program, text);
    }
    if (action === 'createReport') {
      const entry = request.state.reports.get(result.id);
      if (!siacWorkflowEqual_(entry?.report, result)) siacNotFound_();
      return siacGmailReportDto_(entry, text);
    }
    return siacWorkspaceProjectKeys_(result, ['added', 'existing']);
  });
}

function siacGmailRegistryRpc_(action, payload, runtime, token) {
  return runtime.transaction(store => {
    const registry = runtime.registry.state(store);
    const principal = siacGmailSession_(runtime, token, store, registry);
    siacGmailAuthorize_(null, registry, principal, action, payload);
    if (action === 'registryList') {
      const result = siacGmailRegistryDto_(registry);
      siacGmailSession_(runtime, token, store, registry);
      return result;
    }
    const receipt = runtime.registry.mutate(store, { id: principal.id, epoch: principal.epoch }, payload);
    const fresh = runtime.registry.state(store);
    const administrator = siacGmailSession_(runtime, token, store, fresh);
    siacGmailAuthorize_(null, fresh, administrator, action, payload);
    const result = siacWorkspaceProjectKeys_(receipt, ['requestId', 'action', 'principalId', 'ordinal', 'replayed']);
    if (payload.action === 'issueAdmission' && receipt.replayed === false && siacGmailValue32_(receipt.admissionCode) &&
        siacGmailClock_(receipt.expiresAt)) {
      result.admissionCode = receipt.admissionCode;
      result.expiresAt = receipt.expiresAt;
    }
    return result;
  });
}

function siacGmailDigest_(value) {
  return siacWorkspaceHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    siacWorkspaceCanonicalJson_(value), Utilities.Charset.UTF_8));
}

function siacGmailEvidencePhase_(runtime, token, command, work, options) {
  return siacGmailInJournal_(runtime, token, 'evidenceBlob', command, request => siacGmailDomain_(request,
    runtime.config, context => siacWorkspaceEvidenceResult_(work(request.access.domainPayload, context, request)), options));
}

function siacGmailUpload_(runtime, token, payload) {
  const { command, fileName, mimeType, base64 } = payload;
  const phase = (work, options) => siacGmailEvidencePhase_(runtime, token, command, work, options);
  phase(siacEvidenceAdmit_, { readOnly: true });
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 ||
      /[/\\:\x00-\x1f\x7f\u2028\u2029]/.test(fileName) || typeof mimeType !== 'string' || mimeType.length > 120) {
    siacInput_('el nombre o tipo de evidencia');
  }
  const bytes = siacWorkspaceEvidenceDecode_(base64);
  let manifest;
  try {
    manifest = siacWorkspaceValidateEvidence_(bytes, { fileName, mimeType, maxBytes: SIAC_WORKSPACE_MAX_UPLOAD_BYTES_ });
  } catch (error) {
    if (['EVIDENCE_FORMAT', 'EVIDENCE_TYPE_MISMATCH'].includes(error?.code)) {
      siacFail_('UNSUPPORTED_MEDIA_TYPE', 'El formato no está admitido o no coincide con el tipo declarado.');
    }
    if (['EVIDENCE_SIZE', 'EVIDENCE_BYTES'].includes(error?.code)) siacInput_('los bytes de la evidencia');
    siacWorkspaceEvidenceUnavailable_();
  }
  const prepare = (handle = data => data) => phase((keys, context, request) => {
    const result = siacEvidencePrepare_(keys, manifest, context);
    return result.ok ? { ok: true, data: handle(result.data, request.checkSession) } : result;
  }, { readOnly: true });
  runtime.requirePrivateCustody();
  const prepared = prepare();
  if (!prepared.committed) {
    const { intent } = prepared;
    const withUncommittedIntent = work => prepare((latest, checkSession) => {
      if (latest.committed || !siacWorkflowEqual_(latest.intent, intent)) siacWorkspaceBusy_();
      return work(() => { checkSession(); runtime.requireConfig(); });
    });
    let stored, error;
    try {
      stored = siacGmailStageEvidence_(runtime, { storageId: intent.storageId, bytes, verifiedManifest: manifest,
        commandFingerprint: siacGmailDigest_(intent.command) }, withUncommittedIntent);
    } catch (caught) { error = caught; }
    if (error) {
      const latest = prepare(); // Do not convey a provider outcome after losing the scope.
      if (latest.committed) return siacWorkspaceProjectKeys_(latest.receipt, SIAC_WORKSPACE_RECEIPT_KEYS_);
      if (['EVIDENCE_BUSY', 'BUSY'].includes(error.code)) siacWorkspaceBusy_();
      if (['EVIDENCE_CONFLICT', 'CONFLICT'].includes(error.code)) siacFail_('CONFLICT', 'La clave de operación ya se usó.');
      siacWorkspaceEvidenceUnavailable_();
    }
    runtime.requirePrivateCustody();
    // Reauthorize against the original browser command and validate the exact
    // manifest + normalized intent using the V4 domain adapter before append.
    phase((_, context) => siacEvidenceCommit_(intent, stored, context));
  }
  // On ambiguity never append automatically; an exact, still-authorized
  // evidenceOperationStatus or retry reads the fenced journal on its own.
  const verified = prepare();
  if (!verified.committed) siacWorkspaceEvidenceUncertain_();
  return siacWorkspaceProjectKeys_(verified.receipt, SIAC_WORKSPACE_RECEIPT_KEYS_);
}

function siacGmailResolveDownload_(scope, payload) {
  const evidenceId = siacWorkflowUuid_(payload.evidenceId, 'la evidencia');
  const versionId = siacWorkflowUuid_(payload.versionId, 'la versión');
  const heads = scope.frozen ? scope.source.evidence.get(evidenceId) : scope.entry.workflow?.evidence.get(evidenceId)?.heads;
  const links = [...(heads ?? [])].filter(([id, version]) =>
    scope.binarySectionIds.has(id) && version.versionId === versionId && version.kind === 'blob');
  if (!links.length) siacNotFound_();
  const { title, storageId, mimeType, byteLength, sha256 } = links[0][1];
  return { title, storageId, mimeType, byteLength, sha256, links: links.map(([id]) => id).sort(),
    state: scope.edition.state, frozen: scope.frozen };
}

function siacGmailDownload_(runtime, token, payload) {
  const resolve = () => siacGmailInJournal_(runtime, token, 'evidenceDownload', payload,
    ({ access }) => siacGmailResolveDownload_(access, payload));
  const original = resolve();
  const reauthorize = () => {
    if (!siacWorkflowEqual_(resolve(), original)) siacNotFound_();
  };
  if (!siacWorkspaceDownloadManifest_(original)) siacWorkspaceEvidenceUnavailable_();
  let bytes;
  try {
    runtime.requirePrivateCustody();
    reauthorize();
    const manifest = siacWorkspaceProjectKeys_(original, ['storageId', 'mimeType', 'byteLength', 'sha256']);
    bytes = siacWorkspaceDriveStore_(runtime.config).read(manifest);
  } catch (_) {
    reauthorize();
    siacWorkspaceEvidenceUnavailable_();
  }
  reauthorize();
  const { mimeType, byteLength } = original;
  const copy = siacWorkspaceDriveVerifiedBytes_(bytes, original, 'EVIDENCE_UNAVAILABLE');
  const response = { filename: `evidencia.${SIAC_WORKSPACE_EVIDENCE_EXTENSIONS_.get(mimeType)}`,
    mimeType, byteLength, base64: Utilities.base64Encode(copy) };
  reauthorize(); // Immediately before delivery, after byte processing as well as Drive.
  return response;
}

function siacGmailExport_(runtime, token, payload) {
  const config = runtime.config;
  if (config.docsExport !== true) siacFail_('EXPORT_UNAVAILABLE', 'La exportación privada está deshabilitada.');
  const read = work => siacGmailInJournal_(runtime, token, 'exportDocument', payload, ({ state, access }) => {
    if (runtime.config.docsExport !== true || !access.source.documentLayout) siacNotFound_();
    const model = siacWorkflowDocumentModel_(state, access.entry, access.edition, () => ({}));
    return work(model);
  });
  const model = read(value => value), digest = siacGmailDigest_(model);
  const reauthorize = () => read(value => { if (siacGmailDigest_(value) !== digest) siacNotFound_(); });
  const renderingModel = { ...model, sections: model.sections.map(section => ({ ...section, responsible: null })) };
  const edition = siacGoogleEditionView_(renderingModel, siacGmailPrivateIdentifiers_(config));
  const { format } = payload, output = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
  // Use the private shared rendering primitives. The DOMAIN HTTP/RPC feature
  // flag is deliberately not read; the Gmail runtime owns the export flag.
  let result;
  try {
    result = siacGmailRenderPrivateEdition_(runtime, format, edition, reauthorize);
  } catch (_) {
    reauthorize(); // A changed scope wins over any provider failure.
    siacFail_('EXPORT_UNAVAILABLE', 'No se pudo exportar la edición. Si se creó, puede haber quedado un documento privado.');
  }
  reauthorize();
  const byteLength = siacWorkspaceBase64Length_(result?.base64, SIAC_WORKSPACE_MAX_EXPORT_BYTES_);
  if (result?.mimeType !== output.mimeType || byteLength < 1 || byteLength > SIAC_WORKSPACE_MAX_EXPORT_BYTES_) {
    siacFail_('EXPORT_UNAVAILABLE', 'No se pudo verificar la exportación privada.');
  }
  const response = { filename: `edicion-siac.${format}`, mimeType: output.mimeType, base64: result.base64 };
  reauthorize();
  return response;
}

function siacGmailRpc_(runtime, action, payload, token) {
  runtime.requireConfig();
  if (!siacGmailValue32_(token)) siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');
  if (action === 'evidenceBlob') siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  siacGmailRequest_(action, payload);
  const config = runtime.config;
  switch (action) {
    case 'registryList': case 'registryMutate': return siacGmailRegistryRpc_(action, payload, runtime, token);
    case 'evidenceUpload': return siacGmailUpload_(runtime, token, payload);
    case 'evidenceDownload': return siacGmailDownload_(runtime, token, payload);
    case 'exportDocument': return siacGmailExport_(runtime, token, payload);
    case 'reportBundle':
      return siacGmailInJournal_(runtime, token, 'workflowGet', payload, ({ access, principal, registry }) => {
        const capabilities = siacGmailScopes_(access, principal, registry, config);
        const flow = siacGmailWorkflowDto_(access, principal, registry, config, capabilities);
        const evidence = flow.active ? siacGmailEvidenceDtos_(access, siacGmailText_(config)) : [];
        return { flow, report: siacGmailReportViewDto_(access, principal, registry, config, { capabilities, evidence }), evidence };
      });
    case 'list': case 'workflowGet': case 'getReport': case 'workflowReadEdition': case 'evidenceList':
    case 'evidenceOperationStatus':
      return siacGmailInJournal_(runtime, token, action, payload, request => {
        const { access, state, principal, registry } = request;
        if (action === 'list') return siacGmailList_(state, principal, config);
        if (action === 'workflowGet') return siacGmailWorkflowDto_(access, principal, registry, config);
        if (action === 'evidenceList') {
          const query = siacLabel_(payload.query, 'la búsqueda', 200, true)?.toLowerCase();
          return { ...siacGmailViewRef_(access), items: siacGmailEvidenceDtos_(access, siacGmailText_(config), query) };
        }
        if (action === 'evidenceOperationStatus') {
          const keys = siacWorkspaceProjectKeys_(payload, SIAC_WORKSPACE_STATUS_KEYS_);
          return siacGmailDomain_(request, config, context => siacWorkspaceEvidenceStatus_(keys, context), { readOnly: true });
        }
        return siacGmailReportViewDto_(access, principal, registry, config);
      });
    default: return siacGmailRunMutation_(action, payload, runtime, token);
  }
}
