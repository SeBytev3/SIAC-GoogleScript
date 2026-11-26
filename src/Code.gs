// Superficie de Apps Script cuando no está vinculado un diario Workspace.
const SIAC_GOOGLE_LEGACY_ACTIONS_ = new Set([
  'list', 'syncPrograms', 'createProgram', 'createReport', 'getReport', 'assignSection',
  'saveContent', 'saveMaterials', 'draft', 'documentModel', 'exportDocument'
]);

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function include_(name) {
  if (name !== 'Styles' && name !== 'Client') throw new Error('Fragmento no reconocido.');
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function rpc(action, payload) {
  return siacEnvelope_(() => {
    const email = siacEmail_(Session.getActiveUser()?.getEmail());
    if (!email) siacFail_('UNAUTHENTICATED', 'No hay una identidad autorizada para este piloto.');
    const properties = PropertiesService.getScriptProperties();
    const workspaceEnabled = properties.getProperty('SIAC_WORKSPACE_V4_ENABLED') === 'true';
    if (workspaceEnabled) {
      if (typeof siacWorkspaceRpc_ !== 'function') siacBadConfig_();
      return siacWorkspaceRpc_(action, payload, email, properties);
    }
    siacRequireLegacyMode_(properties);
    const config = siacConfig_(properties);
    const actor = siacActor_(config.actors, email);
    siacRequireLegacyGoogleRequest_(action, payload);
    const context = {
      actors: config.actors,
      catalog: siacCatalog_(),
      get programSeed() { return siacProgramSeed_(); },
      get documentLayouts() { return typeof siacDocumentLayouts_ === 'function' ? siacDocumentLayouts_() : {}; },
      id: () => Utilities.getUuid(),
      now: () => new Date().toISOString(),
      transaction: work => siacGoogleLegacyTransaction_(config.spreadsheetId, work)
    };
    if (action === 'exportDocument') {
      siacRequireCoordinator_(actor);
      if (!siacObject_(payload) || Object.keys(payload).length !== 2 ||
          !siacOwn_(payload, 'reportId') || !['docx', 'pdf'].includes(payload.format)) {
        siacInput_('el informe o el formato de exportación');
      }
      // siacRun_ returns the snapshot after releasing the journal lock.
      const model = siacRun_('documentModel', { reportId: payload.reportId }, context, actor);
      return siacGoogleExport_(model, payload.format);
    }
    return siacRun_(action, payload, context, actor);
  });
}

function siacRequireLegacyGoogleRequest_(action, payload) {
  const versionedPayload = siacObject_(payload) && (
    (action === 'exportDocument' && siacOwn_(payload, 'editionId')) ||
    (['assignSection', 'saveContent', 'saveMaterials'].includes(action) &&
      ['editionId', 'operationId', 'expectedRevision'].some(key => siacOwn_(payload, key)))
  );
  if (versionedPayload || (typeof action === 'string' && /^(workflow|evidence)/.test(action))) {
    siacFail_('SIAC3_UNAVAILABLE', 'El flujo por ediciones y la custodia de evidencias no están habilitados en Google.');
  }
  if (!SIAC_GOOGLE_LEGACY_ACTIONS_.has(action)) siacFail_('INVALID_ACTION', 'Operación no reconocida.');
}

function siacRequireLegacyMode_(properties = PropertiesService.getScriptProperties()) {
  // No volver al escritor v1 de un diario vinculado, aunque el corte todavía
  // no contenga eventos v2. Repetir esta guarda bajo lock antes del append.
  if (properties.getProperty('SIAC_WORKSPACE_V4_ENABLED') === 'true' ||
      properties.getProperty('SIAC_WORKSPACE_JOURNAL_ID') != null) {
    siacFail_('SIAC_WORKSPACE_PAUSED', 'El piloto Workspace está pausado.');
  }
}

function siacGoogleLegacyTransaction_(spreadsheetId, work) {
  return siacSheetsTransaction_(spreadsheetId, (events, append) => {
    // Se comprueba todo el diario bajo el mismo lock, antes de proyectar cualquier evento.
    if (events.some(event => event?.v !== 1)) siacBadConfig_();
    return work(events, event => {
      if (event?.v !== 1) siacBadConfig_();
      append(event);
    });
  }, { forbidWorkspaceSeal: true, guardLegacyMode: siacRequireLegacyMode_ });
}

function siacBadConfig_() {
  siacFail_('CONFIG_ERROR', 'La configuración del piloto no está disponible o no es válida.');
}

function siacConfig_(properties = PropertiesService.getScriptProperties()) {
  const spreadsheetId = properties.getProperty('SIAC_SPREADSHEET_ID');
  const actorList = properties.getProperty('SIAC_ACTORS_JSON');
  if (typeof spreadsheetId !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(spreadsheetId) ||
      typeof actorList !== 'string' || actorList.length > 9000) {
    siacBadConfig_();
  }
  let parsed;
  try {
    parsed = JSON.parse(actorList);
  } catch (_) {
    siacBadConfig_();
  }
  if (!siacObject_(parsed) || Object.keys(parsed).length > 100) siacBadConfig_();
  const actors = Object.create(null);
  for (const [rawEmail, role] of Object.entries(parsed)) {
    const email = siacEmail_(rawEmail);
    if (!email || email.endsWith('.test') || siacOwn_(actors, email) || !SIAC_ROLES_.includes(role)) {
      siacBadConfig_();
    }
    actors[email] = role;
  }
  if (!Object.values(actors).includes('coordinator')) siacBadConfig_();
  return { spreadsheetId, actors };
}
