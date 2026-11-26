// Editor-only setup. Never call these entries from the web app or a trigger.
const SIAC_WORKSPACE_SETUP_RESOURCES_ = [
  ['SHEET', 'SIAC_SPREADSHEET_ID', 'application/vnd.google-apps.spreadsheet', 'SIAC — diario privado'],
  ['EVIDENCE', 'SIAC_WORKSPACE_EVIDENCE_FOLDER_ID', 'application/vnd.google-apps.folder', 'SIAC — evidencias privadas'],
  ['DOCS', 'SIAC_WORKSPACE_DOCS_FOLDER_ID', 'application/vnd.google-apps.folder', 'SIAC — originales privados'],
];
const SIAC_WORKSPACE_SETUP_MESSAGES_ = {
  DENIED: 'Solo el custodio del dominio puede preparar el piloto con Setup habilitado y V4 pausado.',
  BUSY: 'La preparación está ocupada. Vuelva a intentar.',
  CONFIG: 'La configuración de preparación está incompleta, no es válida o cambió durante la operación.',
  RESOURCE: 'No se pudo verificar un recurso privado del custodio.',
  RECONCILE: 'Intención pendiente o no verificable. Reconcilie el recurso antes de continuar.',
  LEGACY_TAB: 'Se requiere la pestaña SIAC_EVENTS válida. No se reemplazó ni se borró ninguna pestaña.',
  INITIALIZE: 'No se pudo completar la inicialización. Verifique el estado antes de continuar.',
  UNAVAILABLE: 'La preparación no se pudo completar.',
};

class SiacWorkspaceSetupError_ extends Error {
  constructor(reason, slot) {
    super(SIAC_WORKSPACE_SETUP_MESSAGES_[reason] + (slot ? ` Recurso: ${slot}.` : ''));
    this.code = `WORKSPACE_SETUP_${reason}`;
  }
}

function siacWorkspaceProvisionFromEditor_() {
  return siacWorkspaceSetupEditor_(properties => siacWorkspaceSetupLocked_(() => {
    const state = siacWorkspaceSetupState_(properties);
    for (const resource of state.resources) {
      if (resource.id !== null) siacWorkspaceSetupVerify_(resource, resource.id, state.ownerEmail);
      if (resource.id === null && resource.intent !== null) {
        if (resource.recovery === null) throw new SiacWorkspaceSetupError_('RECONCILE', resource.slot);
        siacWorkspaceSetupVerify_(resource, resource.recovery, state.ownerEmail);
      }
    }
    for (const resource of state.resources) {
      if (resource.id !== null) continue;
      siacWorkspaceSetupUnchanged_(properties, state);
      const id = resource.intent === null
        ? siacWorkspaceSetupCreate_(properties, state, resource) : resource.recovery;
      if (state.resources.some(other => other !== resource && [other.id, other.recovery].includes(id))) {
        throw new SiacWorkspaceSetupError_('RECONCILE', resource.slot);
      }
      siacWorkspaceSetupVerify_(resource, id, state.ownerEmail);
      siacWorkspaceSetupUnchanged_(properties, state);
      // Never promote the result of create or a recovery candidate without
      // a fresh privacy/ownership and intent check.
      try {
        properties.setProperty(resource.key, id);
      } catch (_) {
        throw new SiacWorkspaceSetupError_('RECONCILE', resource.slot);
      }
      resource.id = id;
      siacWorkspaceSetupUnchanged_(properties, state);
    }
    return { status: 'provisioned' };
  }));
}

function siacWorkspaceInitializeFromEditor_() {
  return siacWorkspaceSetupEditor_(properties => {
    const { state, config } = siacWorkspaceSetupLocked_(() => {
      const state = siacWorkspaceSetupState_(properties);
      for (const resource of state.resources) {
        if (resource.id === null) {
          throw new SiacWorkspaceSetupError_(resource.intent === null ? 'CONFIG' : 'RECONCILE', resource.slot);
        }
        siacWorkspaceSetupVerify_(resource, resource.id, state.ownerEmail);
      }
      const [sheet, evidence, docs] = state.resources;
      siacWorkspaceSetupUnchanged_(properties, state);
      siacWorkspaceSetupLegacyTab_(sheet.id, sheet.intent !== null, () => {
        siacWorkspaceSetupUnchanged_(properties, state);
        siacWorkspaceSetupVerify_(sheet, sheet.id, state.ownerEmail);
        siacWorkspaceSetupUnchanged_(properties, state);
      });
      return { state, config: {
        spreadsheetId: sheet.id, ownerEmail: state.ownerEmail, journalId: state.journalId,
        evidenceFolderId: evidence.id, docsFolderId: docs.id,
      } };
    });
    // The existing initializers take the same ScriptLock themselves. Do
    // not hold it while calling either adapter.
    const beforeInitialBatch = () => siacWorkspaceSetupUnchanged_(properties, state);
    beforeInitialBatch();
    try {
      siacWorkspaceInitializeJournal_(config, beforeInitialBatch);
    } catch (error) {
      if (error instanceof SiacWorkspaceSetupError_) throw error;
      throw new SiacWorkspaceSetupError_('INITIALIZE', 'SHEET');
    }
    beforeInitialBatch();
    for (const resource of state.resources) siacWorkspaceSetupVerify_(resource, resource.id, state.ownerEmail);
    beforeInitialBatch();
    try {
      siacWorkspaceDriveSetupClaims_(config, beforeInitialBatch);
    } catch (error) {
      if (error instanceof SiacWorkspaceSetupError_) throw error;
      throw new SiacWorkspaceSetupError_('INITIALIZE', 'EVIDENCE');
    }
    return { status: 'initialized' };
  });
}

function siacWorkspaceSetupEditor_(work) {
  try {
    const properties = PropertiesService.getScriptProperties();
    siacWorkspaceSetupOwner_(properties);
    return work(properties);
  } catch (error) {
    // Provider messages and adapter summaries can contain IDs. Do not expose them.
    if (error instanceof SiacWorkspaceSetupError_) throw error;
    throw new SiacWorkspaceSetupError_('UNAVAILABLE');
  }
}

function siacWorkspaceSetupOwner_(properties) {
  if (properties.getProperty('SIAC_WORKSPACE_SETUP_ENABLED') !== 'true' ||
      properties.getProperty('SIAC_WORKSPACE_V4_ENABLED') === 'true') {
    throw new SiacWorkspaceSetupError_('DENIED');
  }
  const domain = properties.getProperty('SIAC_WORKSPACE_DOMAIN');
  const owner = properties.getProperty('SIAC_WORKSPACE_OWNER_EMAIL');
  if (typeof domain !== 'string' || domain.length > 253 || /(?:^|\.)test$/.test(domain) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain) ||
      !owner || siacEmail_(owner) !== owner || owner.split('@')[1] !== domain ||
      Session.getActiveUser()?.getEmail() !== owner || Session.getEffectiveUser()?.getEmail() !== owner) {
    throw new SiacWorkspaceSetupError_('DENIED');
  }
  return owner;
}

function siacWorkspaceSetupLocked_(work) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) throw new SiacWorkspaceSetupError_('BUSY');
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

function siacWorkspaceSetupState_(properties) {
  const ownerEmail = siacWorkspaceSetupOwner_(properties);
  const journalId = properties.getProperty('SIAC_WORKSPACE_JOURNAL_ID');
  // Binding a journal before publishing a spreadsheet ID also pauses the
  // legacy RPC writer (see Code.gs) when V4 remains off.
  if (!siacWorkspaceDriveId_(journalId) || journalId.length < 20) throw new SiacWorkspaceSetupError_('CONFIG');
  const ids = new Set();
  const intents = new Set();
  const resources = SIAC_WORKSPACE_SETUP_RESOURCES_.map(([slot, key, mimeType, name]) => {
    const prefix = `SIAC_WORKSPACE_SETUP_${slot}`;
    const intentKey = `${prefix}_INTENT_ID`;
    const id = properties.getProperty(key);
    const intent = properties.getProperty(intentKey);
    const recovery = properties.getProperty(`${prefix}_RECOVERY_ID`);
    const validId = candidate => siacWorkspaceDriveId_(candidate) && (slot !== 'SHEET' || candidate.length >= 20);
    if ((id !== null && !validId(id)) || (intent !== null && (!siacWorkspaceSetupIntentId_(intent) || intents.has(intent))) ||
        (recovery !== null && (intent === null || !validId(recovery) || (id !== null && recovery !== id)))) {
      throw new SiacWorkspaceSetupError_('CONFIG', slot);
    }
    const candidate = id ?? recovery;
    if (candidate !== null && ids.has(candidate)) throw new SiacWorkspaceSetupError_('CONFIG', slot);
    ids.add(candidate);
    intents.add(intent);
    return { slot, key, mimeType, name, intentKey, id, intent, recovery };
  });
  return { ownerEmail, journalId, resources };
}

function siacWorkspaceSetupUnchanged_(properties, state) {
  if (JSON.stringify(siacWorkspaceSetupState_(properties)) !== JSON.stringify(state)) {
    throw new SiacWorkspaceSetupError_('CONFIG');
  }
}

function siacWorkspaceSetupIntentId_(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

function siacWorkspaceSetupCreate_(properties, state, resource) {
  const { slot, mimeType, name, intentKey } = resource;
  const intent = Utilities.getUuid();
  if (!siacWorkspaceSetupIntentId_(intent) || state.resources.some(other => other.intent === intent)) {
    throw new SiacWorkspaceSetupError_('CONFIG', slot);
  }
  properties.setProperty(intentKey, intent);
  resource.intent = intent;
  siacWorkspaceSetupUnchanged_(properties, state);
  try {
    // Native Sheets cannot use a pre-generated Drive ID. No parent means
    // the owner's My Drive root; don't broaden OAuth to resolve root itself.
    const result = Drive.Files.create({
      name: `${name} [${intent}]`, mimeType, appProperties: { siacSetupIntent: intent },
    }, null, { fields: 'id', supportsAllDrives: false });
    const id = result?.id;
    if (siacWorkspaceDriveId_(id) && (slot !== 'SHEET' || id.length >= 20)) return id;
  } catch (_) {
    // Empty/missing replies and exceptions do not prove the create failed.
    // Never issue another create for this intent.
  }
  throw new SiacWorkspaceSetupError_('RECONCILE', slot);
}

function siacWorkspaceSetupVerify_(resource, id, ownerEmail) {
  const { slot, mimeType, intent } = resource;
  try {
    if (slot === 'SHEET') siacWorkspaceDrivePrivateClaimsWorkbook_({ spreadsheetId: id, ownerEmail });
    else siacWorkspaceDrivePrivateFolder_(id, ownerEmail);
    if (intent === null) return;
    const file = Drive.Files.get(id, { fields: 'id,mimeType,appProperties', supportsAllDrives: false });
    if (file?.id === id && file.mimeType === mimeType && file.appProperties?.siacSetupIntent === intent) return;
  } catch (_) {
    // Do not emit provider IDs or permission details.
  }
  throw new SiacWorkspaceSetupError_(intent === null ? 'RESOURCE' : 'RECONCILE', slot);
}

function siacWorkspaceSetupLegacyTab_(id, provisioned, beforeAdd) {
  function tabs() {
    const result = Sheets.Spreadsheets.get(id, { fields: 'sheets(properties(title,sheetType))' });
    return result.sheets.map(sheet => sheet.properties);
  }
  let sheets = tabs();
  let legacy = sheets.find(sheet => sheet.title === SIAC_SHEET_NAME_);
  if (!legacy && provisioned) {
    if (sheets.some(sheet => ['SIAC_EVENTS_V4', 'SIAC_V4_HEAD', 'SIAC_DRIVE_CLAIMS'].includes(sheet.title))) {
      throw new SiacWorkspaceSetupError_('LEGACY_TAB');
    }
    beforeAdd();
    try {
      Sheets.Spreadsheets.batchUpdate({
        requests: [{ addSheet: { properties: { title: SIAC_SHEET_NAME_ } } }],
      }, id);
    } catch (_) {
      // A timeout can still have created the tab; reread, never clear or rename.
    }
    sheets = tabs();
    legacy = sheets.find(sheet => sheet.title === SIAC_SHEET_NAME_);
  }
  if (legacy?.sheetType !== 'GRID' || (provisioned &&
      SpreadsheetApp.openById(id).getSheetByName(SIAC_SHEET_NAME_)?.getLastRow() !== 0)) {
    throw new SiacWorkspaceSetupError_('LEGACY_TAB');
  }
}
