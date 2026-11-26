const SIAC_WORKSPACE_ACTIONS_ = new Set([
  'workflowGet', 'workflowActivate', 'workflowAssign', 'workflowTransition', 'workflowDocumentModel', 'workflowReadEdition',
  'evidenceList', 'evidenceLink', 'evidenceAttach', 'evidenceUpload', 'evidenceDownload',
  'evidenceOperationStatus', 'evidenceReconcile'
]);
const SIAC_WORKSPACE_MAX_UPLOAD_BYTES_ = 1048576;
const SIAC_WORKSPACE_MAX_DOWNLOAD_BYTES_ = 1048576;
const SIAC_WORKSPACE_MAX_EXPORT_BYTES_ = 2097152;
const SIAC_WORKSPACE_EVIDENCE_EXTENSIONS_ = new Map([
  ['application/pdf', 'pdf'],
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx']
]);

function siacWorkspaceRpc_(action, payload, email, properties) {
  const { config, actor, context } = siacWorkspaceSession_(email, properties);
  if (!SIAC_GOOGLE_LEGACY_ACTIONS_.has(action) && !SIAC_WORKSPACE_ACTIONS_.has(action)) {
    siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  }
  const renew = () => {
    // After external I/O do not deliver data or write under a revoked actor
    // or a different journal, custodian, folder or policy.
    const latest = siacWorkspaceSession_(siacEmail_(Session.getActiveUser()?.getEmail()),
      PropertiesService.getScriptProperties());
    if (latest.actor.email !== actor.email || latest.actor.role !== actor.role) {
      siacFail_('FORBIDDEN', 'La autorización de la solicitud cambió.');
    }
    const binding = ({ actors, ...rest }) => rest;
    if (siacWorkspaceCanonicalJson_(binding(config)) !== siacWorkspaceCanonicalJson_(binding(latest.config))) {
      siacFail_('BUSY', 'La configuración cambió durante la operación. Vuelva a consultar.');
    }
    return latest.context;
  };
  switch (action) {
    case 'list': return {
      ...siacRun_(action, payload, context, actor),
      capabilities: {
        version: 1, mode: 'workspace', workflow: true, evidenceMetadata: true, evidenceBinary: true,
        docsExport: config.docsExport,
        maxUploadBytes: SIAC_WORKSPACE_MAX_UPLOAD_BYTES_, maxDownloadBytes: SIAC_WORKSPACE_MAX_DOWNLOAD_BYTES_,
        maxExportBytes: SIAC_WORKSPACE_MAX_EXPORT_BYTES_, uploadMimeTypes: [...SIAC_WORKSPACE_EVIDENCE_EXTENSIONS_.keys()]
      }
    };
    case 'getReport': {
      const data = siacRun_(action, payload, context, actor);
      if (actor.role !== 'coordinator') {
        data.sections = data.sections.filter(section => section.assignees
          ? section.assignees.includes(actor.email) : section.assignee === actor.email);
      }
      return data;
    }
    case 'evidenceList': return siacRun_(action, payload, siacWorkspaceEvidenceReadContext_(context, payload, actor), actor);
    case 'evidenceUpload': return siacWorkspaceEvidenceUpload_(payload, config, context, renew);
    case 'evidenceDownload': return siacWorkspaceEvidenceDownload_(payload, config, actor, context, renew);
    case 'evidenceOperationStatus': {
      const result = siacWorkspaceEvidenceStatus_(payload, context);
      renew();
      return result;
    }
    case 'evidenceReconcile': return siacWorkspaceEvidenceReconcile_(payload, config, actor, context, renew);
    case 'exportDocument': return siacWorkspaceExport_(payload, config, actor, context, renew);
    default: return siacRun_(action, payload, context, actor);
  }
}

function siacWorkspaceSession_(email, properties) {
  if (properties.getProperty('SIAC_WORKSPACE_V4_ENABLED') !== 'true') {
    siacFail_('SIAC_WORKSPACE_PAUSED', 'El piloto Workspace está pausado.');
  }
  const config = siacWorkspaceConfig_(properties);
  const actor = siacActor_(config.actors, email);
  const effectiveEmail = typeof Session.getEffectiveUser === 'function'
    ? siacEmail_(Session.getEffectiveUser()?.getEmail()) : null;
  if (effectiveEmail !== config.ownerEmail) siacBadConfig_();
  return { config, actor, context: siacWorkspaceContext_(config, actor) };
}

// The editor-only setup can validate the same binding before enabling V4.
// It must separately verify the editor's identity and that of the execution owner.
function siacWorkspaceConfig_(properties = PropertiesService.getScriptProperties()) {
  const domain = properties.getProperty('SIAC_WORKSPACE_DOMAIN');
  if (typeof domain !== 'string' || domain.length > 253 || /(?:^|\.)test$/.test(domain) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) {
    siacBadConfig_();
  }
  const inDomain = address => typeof address === 'string' && address.split('@')[1] === domain;
  const legacy = siacConfig_(properties);
  if (!Object.keys(legacy.actors).every(inDomain)) siacBadConfig_();

  const ownerEmail = siacEmail_(properties.getProperty('SIAC_WORKSPACE_OWNER_EMAIL'));
  if (!inDomain(ownerEmail) || siacOwn_(legacy.actors, ownerEmail)) siacBadConfig_();

  const getId = key => {
    const id = properties.getProperty(key);
    if (typeof id !== 'string' || id.length < 1 || id.length > 128 || /[^A-Za-z0-9_-]/.test(id)) siacBadConfig_();
    return id;
  };
  const journalId = getId('SIAC_WORKSPACE_JOURNAL_ID');
  const evidenceFolderId = getId('SIAC_WORKSPACE_EVIDENCE_FOLDER_ID');
  const docsFolderId = getId('SIAC_WORKSPACE_DOCS_FOLDER_ID');
  const secretValue = properties.getProperty('SIAC_WORKSPACE_SECRET');
  if (typeof secretValue !== 'string' || secretValue.length !== 64 || /[^A-Fa-f0-9]/.test(secretValue) ||
      evidenceFolderId === docsFolderId) siacBadConfig_();
  const secret = secretValue.toLowerCase();
  const workflowPolicy = siacWorkspacePolicyConfig_(properties.getProperty('SIAC_WORKSPACE_POLICY_JSON'));
  return {
    ...legacy, domain, ownerEmail, journalId, secret, evidenceFolderId, docsFolderId, workflowPolicy, eventCapacity: 3000,
    docsExport: properties.getProperty('SIAC_GOOGLE_EXPORT_ENABLED') === 'true'
  };
}

function siacWorkspacePolicyConfig_(raw) {
  if (typeof raw !== 'string' || raw.length > 9000) siacBadConfig_();
  let policy;
  try { policy = JSON.parse(raw); } catch (_) { siacBadConfig_(); }
  const sectionKeys = ['requiredSectionIds', 'requiredTableSectionIds', 'requiredEvidenceSectionIds'];
  if (!siacHasOnlyFields_(policy, ['separateDuties', 'allowCoassignment', ...sectionKeys]) ||
      typeof policy.separateDuties !== 'boolean' || typeof policy.allowCoassignment !== 'boolean' ||
      !siacOwn_(policy, 'requiredSectionIds')) siacBadConfig_();
  for (const key of sectionKeys) {
    if (!siacOwn_(policy, key)) continue;
    const values = policy[key];
    if (!Array.isArray(values) || new Set(values).size !== values.length || values.some(id =>
      typeof id !== 'string' || !id.length || id.length > 160 || id !== id.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(id))) {
      siacBadConfig_();
    }
  }
  return policy;
}

function siacWorkspaceContext_(config, actor) {
  return {
    actors: config.actors,
    email: actor.email,
    workflowPolicy: config.workflowPolicy,
    get catalog() { return siacCatalog_(); },
    get programSeed() { return siacProgramSeed_(); },
    get documentLayouts() { return typeof siacDocumentLayouts_ === 'function' ? siacDocumentLayouts_() : {}; },
    id: () => Utilities.getUuid(),
    now: () => new Date().toISOString(),
    eventCapacity: config.eventCapacity,
    strictEvidenceStatus: true,
    strictReviewerHistory: true,
    deriveEvidenceStorageId: keys => siacWorkspaceStorageUuid_(config.secret, keys),
    transaction(work) {
      siacWorkspaceRequirePrivateSpreadsheet_(config);
      return siacWorkspaceSheetsTransaction_(config, work);
    }
  };
}

function siacWorkspaceRequirePrivateSpreadsheet_({ spreadsheetId, ownerEmail }) {
  // Sheets OAuth alone also opens shared and published sheets. Use the same
  // private Drive verification as the custody that shares this workbook.
  try {
    siacWorkspaceDrivePrivateClaimsWorkbook_({ spreadsheetId, ownerEmail });
  } catch (_) { siacBadConfig_(); }
}

function siacWorkspaceCanonicalJson_(value) {
  if (Array.isArray(value)) return `[${value.map(siacWorkspaceCanonicalJson_).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${siacWorkspaceCanonicalJson_(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function siacWorkspaceHex_(bytes) {
  return bytes.map(byte => (byte & 255).toString(16).padStart(2, '0')).join('');
}

function siacWorkspaceStorageUuid_(secret, { actorEmail, reportId, operationId }) {
  const key = secret.match(/../g).map(pair => parseInt(pair, 16) << 24 >> 24);
  const message = JSON.stringify(['siac-workspace-storage-v1', actorEmail, reportId, operationId]);
  const signature = Utilities.computeHmacSha256Signature(Utilities.newBlob(message).getBytes(), key).slice(0, 16);
  signature[6] = (signature[6] & 15) | 64;
  signature[8] = (signature[8] & 63) | 128;
  const hex = siacWorkspaceHex_(signature);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function siacWorkspaceExport_(payload, config, actor, context, renew) {
  siacRequireCoordinator_(actor);
  if (!siacHasOnlyFields_(payload, ['reportId', 'editionId', 'format']) ||
      !['docx', 'pdf'].includes(payload.format)) siacInput_('el informe o el formato de exportación');
  if (!config.docsExport) siacWorkspaceExportUnavailable_();
  const { reportId, editionId, format } = payload;
  const byEdition = siacOwn_(payload, 'editionId');
  if (byEdition) siacWorkflowUuid_(editionId, 'la edición');
  // documentModel refuses active workflows; they must name the edition exactly.
  const model = byEdition ? siacRun_('workflowDocumentModel', { reportId, editionId }, context, actor)
    : siacRun_('documentModel', { reportId }, context, actor);
  const createPrivateDocument = () => {
    renew();
    return siacWorkspacePrivateDocument_(config);
  };
  const options = {
    createPrivateDocument,
    verifyPrivateDocument: id => siacWorkspaceVerifyPrivateDocument_(config, id),
    privateIdentifiers: [config.spreadsheetId, config.journalId, config.evidenceFolderId, config.docsFolderId]
  };
  const basename = byEdition ? 'edicion-siac' : 'borrador-siac';
  const output = byEdition ? siacGoogleEditionExport_(model, format, options)
    : siacGoogleWorkspaceDraftExport_(model, format, options);
  renew();
  const mimeType = format === 'pdf' ? 'application/pdf' :
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const length = siacWorkspaceBase64Length_(output?.base64, SIAC_WORKSPACE_MAX_EXPORT_BYTES_);
  if (output?.mimeType !== mimeType || length < 1 || length > SIAC_WORKSPACE_MAX_EXPORT_BYTES_) {
    siacWorkspaceExportUnavailable_();
  }
  return { filename: `${basename}.${format}`, mimeType, base64: output.base64 };
}

function siacWorkspacePrivateDocument_(config) {
  const { docsFolderId, ownerEmail } = config;
  try {
    siacWorkspaceDrivePrivateFolder_(docsFolderId, ownerEmail);
    const created = Drive.Files.create({
      name: 'SIAC — borrador privado de piloto', mimeType: 'application/vnd.google-apps.document', parents: [docsFolderId]
    }, null, { fields: 'id', supportsAllDrives: false });
    if (typeof created?.id !== 'string' || !created.id || created.id.length > 128 ||
        /[^A-Za-z0-9_-]/.test(created.id)) siacWorkspaceExportUnavailable_();
    siacWorkspaceVerifyPrivateDocument_(config, created.id);
    return DocumentApp.openById(created.id);
  } catch (_) { siacWorkspaceExportUnavailable_(); }
}

function siacWorkspaceVerifyPrivateDocument_({ docsFolderId, ownerEmail }, id) {
  try {
    siacWorkspaceDrivePrivateFolder_(docsFolderId, ownerEmail);
    siacWorkspaceDrivePrivateFile_(id, docsFolderId, ownerEmail);
  } catch (_) { siacWorkspaceExportUnavailable_(); }
}

function siacWorkspaceExportUnavailable_() {
  siacFail_('EXPORT_UNAVAILABLE', 'La exportación privada del piloto Workspace no está disponible.');
}
