// Helper temporal de aprovisionamiento para SIAC 4.2 (GAS V8, solo editor).
// NUNCA incluir este archivo en el paquete operativo de 41 archivos.
const SIAC_GMAIL_PROVISION_STATE_KEY_ = 'SIAC_GMAIL_PROVISION_STATE';
const SIAC_GMAIL_PROVISION_ROLES_ = ['SHEET', 'EVIDENCE', 'DOCS'];
const SIAC_GMAIL_PROVISION_ROLE_SPEC_ = Object.freeze({
  SHEET: Object.freeze({
    key: 'SIAC_GMAIL_SPREADSHEET_ID',
    mimeType: 'application/vnd.google-apps.spreadsheet',
    name: 'SIAC 4.2 — Libro privado de piloto',
  }),
  EVIDENCE: Object.freeze({
    key: 'SIAC_GMAIL_EVIDENCE_FOLDER_ID',
    mimeType: 'application/vnd.google-apps.folder',
    name: 'SIAC 4.2 — Evidencias privadas de piloto',
  }),
  DOCS: Object.freeze({
    key: 'SIAC_GMAIL_DOCS_FOLDER_ID',
    mimeType: 'application/vnd.google-apps.folder',
    name: 'SIAC 4.2 — Documentos privados de piloto',
  }),
});
const SIAC_GMAIL_PROVISION_FORBIDDEN_TABS_ = Object.freeze([
  'SIAC_EVENTS', 'SIAC_EVENTS_V4', 'SIAC_V4_HEAD', 'SIAC_DRIVE_CLAIMS', 'SIAC_GMAIL_REGISTRY',
]);
const SIAC_GMAIL_PROVISION_FORBIDDEN_META_ = Object.freeze(['sgreg', 'siac4', 'siac.drive.slot']);
const SIAC_GMAIL_PROVISION_INSTALL_MARKERS_ = Object.freeze([
  'SIAC_GMAIL_READY', 'SIAC_GMAIL_INSTALL_MANIFEST', 'SIAC_GMAIL_REGISTRY_ANCHOR', 'SIAC_GMAIL_WRITE_FENCE',
]);

function siacGmailProvisionDryRunFromEditor() {
  if (arguments.length !== 0) {
    siacFail_('PROVISION_DENIED', 'Este punto de entrada del editor no acepta argumentos.');
  }
  return siacGmailProvisionDryRunFromEditor_();
}

function siacGmailProvisionExecuteFromEditor() {
  if (arguments.length !== 0) {
    siacFail_('PROVISION_DENIED', 'Este punto de entrada del editor no acepta argumentos.');
  }
  return siacGmailProvisionExecuteFromEditor_();
}

function siacGmailProvisionVerifyFromEditor() {
  if (arguments.length !== 0) {
    siacFail_('PROVISION_DENIED', 'Este punto de entrada del editor no acepta argumentos.');
  }
  return siacGmailProvisionVerifyFromEditor_();
}

function siacGmailProvisionReconcileFromEditor() {
  if (arguments.length !== 0) {
    siacFail_('PROVISION_DENIED', 'Este punto de entrada del editor no acepta argumentos.');
  }
  return siacGmailProvisionReconcileFromEditor_();
}

function siacGmailProvisionResetPendingFromEditor() {
  if (arguments.length !== 0) {
    siacFail_('PROVISION_DENIED', 'Este punto de entrada del editor no acepta argumentos.');
  }
  return siacGmailProvisionResetPendingFromEditor_();
}

function siacGmailProvisionFromEditor_() {
  const properties = siacGmailProvisionProperties_();
  const mode = properties.getProperty('SIAC_GMAIL_PROVISION_MODE');
  if (mode === 'execute') return siacGmailProvisionExecuteFromEditor_();
  if (mode !== null && mode !== 'dry-run') {
    siacFail_('PROVISION_CONFIG', 'Modo de aprovisionamiento no válido.');
  }
  return siacGmailProvisionDryRunFromEditor_();
}

function siacGmailProvisionDryRunFromEditor_() {
  const properties = siacGmailProvisionProperties_();
  return siacGmailProvisionLocked_(properties, pre => {
    const state = siacGmailProvisionReadState_(properties, pre.ownerEmail, true);
    if (state) {
      for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
        if (state.roles[roleName].status === 'pending') {
          siacFail_('PROVISION_RECONCILE_REQUIRED', 'Existe un aprovisionamiento pendiente que requiere reconciliación.');
        }
      }
    }
    const verified = {};
    const assets = {};
    let verifiedCount = 0;
    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const spec = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName];
      const stateRole = state ? state.roles[roleName] : null;
      const propId = pre.existingIds[roleName];
      if (stateRole && stateRole.status === 'verified' && propId !== null && stateRole.id !== propId) {
        siacFail_('PROVISION_CONFLICT', 'El estado de aprovisionamiento no coincide con las propiedades del script.');
      }
      const targetId = propId !== null ? propId : (stateRole && stateRole.status === 'verified' ? stateRole.id : null);
      if (targetId !== null) {
        const expectedAppProps = stateRole && stateRole.intentId !== null ? {
          siacProvisionOp: state.operationId,
          siacProvisionIntent: stateRole.intentId,
          siacProvisionRole: roleName,
        } : null;
        verified[roleName] = siacGmailProvisionVerifyAsset_(
          roleName, targetId, pre.ownerEmail, expectedAppProps, pre.journalId);
        verifiedCount++;
        assets[roleName] = siacGmailProvisionRedactedAsset_(roleName, 'verified', 'verify');
      } else {
        assets[roleName] = siacGmailProvisionRedactedAsset_(roleName, 'planned', 'create');
      }
    }
    if (verifiedCount > 1) {
      siacGmailProvisionCheckPartialConsistency_(verified, pre.journalId);
    }
    return {
      version: 1,
      schemaVersion: 1,
      dryRun: true,
      status: verifiedCount === SIAC_GMAIL_PROVISION_ROLES_.length ? 'verified' : 'planned',
      ownerVerified: true,
      assets,
    };
  });
}

function siacGmailProvisionExecuteFromEditor_() {
  const properties = siacGmailProvisionProperties_();
  siacGmailProvisionRequireExecuteMode_(properties);
  return siacGmailProvisionLocked_(properties, pre => {
    siacGmailProvisionRequireExecuteMode_(properties);
    let state = siacGmailProvisionReadState_(properties, pre.ownerEmail, true);
    if (state) {
      for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
        if (state.roles[roleName].status === 'pending') {
          siacFail_('PROVISION_RECONCILE_REQUIRED', 'Existe un rol pendiente; ejecute la reconciliación antes de reanudar.');
        }
      }
    } else {
      state = siacGmailProvisionNewState_(pre.ownerEmail);
    }

    const verified = {};
    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const role = state.roles[roleName];
      const propId = pre.existingIds[roleName];
      if (role.status === 'verified') {
        if (propId !== null && role.id !== propId) {
          siacFail_('PROVISION_CONFLICT', 'Conflicto entre el estado guardado y el identificador configurado.');
        }
        const expectedAppProps = role.intentId !== null ? {
          siacProvisionOp: state.operationId,
          siacProvisionIntent: role.intentId,
          siacProvisionRole: roleName,
        } : null;
        const obs = siacGmailProvisionVerifyAsset_(roleName, role.id, pre.ownerEmail, expectedAppProps, pre.journalId);
        role.parentId = obs.parentId;
        verified[roleName] = obs;
      } else if (propId !== null) {
        const obs = siacGmailProvisionVerifyAsset_(roleName, propId, pre.ownerEmail, null, pre.journalId);
        role.status = 'verified';
        role.id = obs.id;
        role.parentId = obs.parentId;
        verified[roleName] = obs;
        siacGmailProvisionSaveState_(properties, state);
      }
    }
    if (Object.keys(verified).length > 1) {
      siacGmailProvisionCheckPartialConsistency_(verified, pre.journalId);
    }

    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const role = state.roles[roleName];
      if (role.status === 'verified') continue;

      siacGmailProvisionPreconditions_(properties);
      siacGmailProvisionRequireExecuteMode_(properties);
      const existingParents = [...new Set(Object.values(verified).map(entry => entry.parentId))];
      if (existingParents.length > 1) {
        siacGmailProvisionCheckPartialConsistency_(verified, pre.journalId);
      }
      const existingParentId = existingParents.length === 1 ? existingParents[0] : null;
      const intentId = siacGmailProvisionUuid_();
      role.status = 'pending';
      role.intentId = intentId;
      role.id = null;
      role.parentId = null;
      siacGmailProvisionSaveAndConfirmIntent_(properties, state, roleName, intentId);

      const spec = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName];
      const expectedAppProps = {
        siacProvisionOp: state.operationId,
        siacProvisionIntent: intentId,
        siacProvisionRole: roleName,
      };
      let created;
      try {
        created = Drive.Files.create({
          name: spec.name,
          mimeType: spec.mimeType,
          appProperties: expectedAppProps,
          ...(existingParentId ? { parents: [existingParentId] } : {}),
        }, null, { fields: 'id', supportsAllDrives: false });
      } catch (err) {
        siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
      }
      if (!created || typeof created.id !== 'string' || !siacWorkspaceDriveId_(created.id) || created.id.length < 20) {
        siacFail_('PROVISION_UNAVAILABLE', 'El proveedor devolvió una respuesta incompleta al crear el recurso.');
      }
      role.id = created.id;
      siacGmailProvisionSaveState_(properties, state);

      const obs = siacGmailProvisionVerifyAsset_(
        roleName, created.id, pre.ownerEmail, expectedAppProps, pre.journalId);
      siacGmailProvisionCheckPartialConsistency_({ ...verified, [roleName]: obs }, pre.journalId);
      role.status = 'verified';
      role.parentId = obs.parentId;
      verified[roleName] = obs;
      siacGmailProvisionSaveState_(properties, state);
    }

    siacGmailProvisionRequireExecuteMode_(properties);
    return siacGmailProvisionPromote_(properties, pre, state, verified);
  });
}

function siacGmailProvisionReconcileFromEditor_() {
  const properties = siacGmailProvisionProperties_();
  return siacGmailProvisionLocked_(properties, pre => {
    const state = siacGmailProvisionReadState_(properties, pre.ownerEmail, false);
    const verified = {};
    const reconciledRoles = [];
    const pendingRoles = [];
    const remainingRoles = [];

    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const role = state.roles[roleName];
      const propId = pre.existingIds[roleName];
      if (role.status === 'verified') {
        if (propId !== null && role.id !== propId) {
          siacFail_('PROVISION_CONFLICT', 'Conflicto entre el estado guardado y las propiedades del script.');
        }
        const expectedAppProps = role.intentId !== null ? {
          siacProvisionOp: state.operationId,
          siacProvisionIntent: role.intentId,
          siacProvisionRole: roleName,
        } : null;
        verified[roleName] = siacGmailProvisionVerifyAsset_(
          roleName, role.id, pre.ownerEmail, expectedAppProps, pre.journalId);
        continue;
      }

      if (role.status === 'planned') {
        remainingRoles.push(roleName);
        continue;
      }

      // status === 'pending'
      pendingRoles.push(roleName);
      const expectedAppProps = {
        siacProvisionOp: state.operationId,
        siacProvisionIntent: role.intentId,
        siacProvisionRole: roleName,
      };
      let candidateId = role.id;
      if (candidateId === null) {
        let listRes;
        try {
          listRes = Drive.Files.list({
            corpora: 'user',
            spaces: 'drive',
            supportsAllDrives: false,
            includeItemsFromAllDrives: false,
            q: "trashed = false and appProperties has { key='siacProvisionIntent' and value='" + role.intentId + "' }",
            fields: 'nextPageToken,incompleteSearch,files(id,parents,mimeType,appProperties)',
            pageSize: 10,
          });
        } catch (err) {
          siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
        }
        if (!listRes || listRes.incompleteSearch === true || !Array.isArray(listRes.files) || listRes.nextPageToken !== undefined) {
          siacFail_('PROVISION_UNAVAILABLE', 'La búsqueda de reconciliación devolvió una respuesta incompleta.');
        }
        if (listRes.files.length === 0) {
          siacFail_('PROVISION_RECONCILE_REQUIRED', 'No se encontró coincidencia única para reconciliar la intención pendiente.');
        }
        if (listRes.files.length > 1) {
          siacFail_('PROVISION_CONFLICT', 'Se encontraron múltiples coincidencias para una única intención de aprovisionamiento.');
        }
        const candidate = listRes.files[0];
        if (!candidate || typeof candidate.id !== 'string' || !siacWorkspaceDriveId_(candidate.id) || candidate.id.length < 20) {
          siacFail_('PROVISION_UNAVAILABLE', 'La coincidencia de reconciliación no contiene un identificador válido.');
        }
        candidateId = candidate.id;
      }
      if (propId !== null && propId !== candidateId) {
        siacFail_('PROVISION_CONFLICT', 'El identificador conciliado difiere de la propiedad existente.');
      }
      const obs = siacGmailProvisionVerifyAsset_(
        roleName, candidateId, pre.ownerEmail, expectedAppProps, pre.journalId);
      siacGmailProvisionCheckPartialConsistency_({ ...verified, [roleName]: obs }, pre.journalId);
      role.id = obs.id;
      role.parentId = obs.parentId;
      role.status = 'verified';
      verified[roleName] = obs;
      reconciledRoles.push(roleName);
      siacGmailProvisionSaveState_(properties, state);
    }

    if (SIAC_GMAIL_PROVISION_ROLES_.every(r => state.roles[r].status === 'verified')) {
      return siacGmailProvisionPromote_(properties, pre, state, verified);
    }

    return {
      version: 1,
      schemaVersion: 1,
      status: 'reconciled',
      operationId: state.operationId,
      ownerVerified: true,
      reconciledRoles,
      remainingRoles,
    };
  });
}

function siacGmailProvisionResetPendingFromEditor_() {
  const properties = siacGmailProvisionProperties_();
  return siacGmailProvisionLocked_(properties, pre => {
    if (properties.getProperty('SIAC_GMAIL_PROVISION_RESET_PENDING') !== 'true') {
      siacFail_('PROVISION_CONFIG', 'El restablecimiento de roles pendientes requiere SIAC_GMAIL_PROVISION_RESET_PENDING=true.');
    }
    const state = siacGmailProvisionReadState_(properties, pre.ownerEmail, false);
    const resetRoles = [];
    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const role = state.roles[roleName];
      if (role.status !== 'pending') continue;
      if (role.id !== null) {
        siacFail_('PROVISION_RECONCILE_REQUIRED', 'El rol pendiente ya tiene un identificador asignado; ejecute reconciliación.');
      }
      let listRes;
      try {
        listRes = Drive.Files.list({
          corpora: 'user',
          spaces: 'drive',
          supportsAllDrives: false,
          includeItemsFromAllDrives: false,
          q: "trashed = false and appProperties has { key='siacProvisionIntent' and value='" + role.intentId + "' }",
          fields: 'nextPageToken,incompleteSearch,files(id,parents,mimeType,appProperties)',
          pageSize: 10,
        });
      } catch (err) {
        siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
      }
      if (!listRes || listRes.incompleteSearch !== false || !Array.isArray(listRes.files) || listRes.nextPageToken !== undefined) {
        siacFail_('PROVISION_UNAVAILABLE', 'La búsqueda de verificación devolvió una respuesta incompleta.');
      }
      if (listRes.files.length >= 1) {
        siacFail_('PROVISION_RECONCILE_REQUIRED', 'Existen recursos asociados en Drive para la intención pendiente; ejecute reconciliación.');
      }
      role.status = 'planned';
      role.intentId = null;
      role.id = null;
      role.parentId = null;
      resetRoles.push(roleName);
    }
    if (resetRoles.length) {
      siacGmailProvisionSaveState_(properties, state);
    }
    return {
      version: 1,
      schemaVersion: 1,
      status: 'reset',
      operationId: state.operationId,
      ownerVerified: true,
      resetRoles,
    };
  });
}

function siacGmailProvisionVerifyFromEditor_() {
  const properties = siacGmailProvisionProperties_();
  return siacGmailProvisionLocked_(properties, pre => {
    const state = siacGmailProvisionReadState_(properties, pre.ownerEmail, true);
    if (state) {
      for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
        if (state.roles[roleName].status === 'pending') {
          siacFail_('PROVISION_RECONCILE_REQUIRED', 'Existe un rol pendiente que requiere reconciliación.');
        }
      }
    }
    const verified = {};
    const assets = {};
    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const propId = pre.existingIds[roleName];
      if (propId === null) {
        siacFail_('PROVISION_CONFIG', 'Faltan identificadores de recursos para completar la verificación.');
      }
      const stateRole = state ? state.roles[roleName] : null;
      if (stateRole && stateRole.status === 'verified' && stateRole.id !== propId) {
        siacFail_('PROVISION_CONFLICT', 'El identificador configurado no coincide con el estado de aprovisionamiento.');
      }
      const expectedAppProps = stateRole && stateRole.intentId !== null ? {
        siacProvisionOp: state.operationId,
        siacProvisionIntent: stateRole.intentId,
        siacProvisionRole: roleName,
      } : null;
      verified[roleName] = siacGmailProvisionVerifyAsset_(
        roleName, propId, pre.ownerEmail, expectedAppProps, pre.journalId);
      assets[roleName] = siacGmailProvisionRedactedAsset_(roleName, 'verified', 'verify');
    }
    siacGmailProvisionCheckGlobalConsistency_(verified, pre.journalId);
    return {
      version: 1,
      schemaVersion: 1,
      status: 'verified',
      operationId: state ? state.operationId : null,
      ownerVerified: true,
      assets,
    };
  });
}

function siacGmailProvisionProperties_() {
  try {
    const props = PropertiesService.getScriptProperties();
    if (!props || typeof props.getProperty !== 'function' || typeof props.setProperty !== 'function') {
      siacFail_('PROVISION_CONFIG', 'No se pudo acceder a las propiedades del script.');
    }
    return props;
  } catch (err) {
    if (err instanceof SiacError_) throw err;
    siacFail_('PROVISION_UNAVAILABLE', 'El servicio de propiedades no está disponible.');
  }
}

function siacGmailProvisionRequireExecuteMode_(properties) {
  if (properties.getProperty('SIAC_GMAIL_PROVISION_MODE') !== 'execute') {
    siacFail_('PROVISION_CONFIG', 'El aprovisionamiento real requiere SIAC_GMAIL_PROVISION_MODE=execute.');
  }
}

function siacGmailProvisionPreconditions_(properties) {
  const rawOwner = properties.getProperty('SIAC_GMAIL_OWNER_EMAIL');
  const ownerEmail = typeof rawOwner === 'string' ? siacGmailCanonicalEmail_(rawOwner) : null;
  if (!ownerEmail || rawOwner !== ownerEmail) {
    siacFail_('PROVISION_CONFIG', 'El correo custodio configurado no es una cuenta Gmail canónica.');
  }

  if (properties.getProperty('SIAC_GMAIL_ENABLED') !== 'false' ||
      properties.getProperty('SIAC_GMAIL_SETUP_ENABLED') !== 'true' ||
      properties.getProperty('SIAC_GMAIL_DOCS_EXPORT_ENABLED') !== 'false' ||
      properties.getProperty('SIAC_GMAIL_PROVISION_ENABLED') !== 'true') {
    siacFail_('PROVISION_CONFIG', 'Las banderas del script no permiten ejecutar el aprovisionamiento.');
  }

  let activeEmail = null;
  let effectiveEmail = null;
  try {
    activeEmail = Session.getActiveUser()?.getEmail();
    effectiveEmail = Session.getEffectiveUser()?.getEmail();
  } catch (_) {
    siacFail_('PROVISION_DENIED', 'No se pudo verificar la sesión Google activa y efectiva.');
  }
  if (typeof activeEmail !== 'string' || typeof effectiveEmail !== 'string' ||
      activeEmail !== ownerEmail || effectiveEmail !== ownerEmail) {
    siacFail_('PROVISION_DENIED', 'La identidad activa y efectiva debe coincidir exactamente con el custodio.');
  }

  for (const marker of SIAC_GMAIL_PROVISION_INSTALL_MARKERS_) {
    if (properties.getProperty(marker) !== null) {
      siacFail_('PROVISION_CONFLICT', 'Existe una instalación previa de SIAC; el aprovisionamiento está bloqueado.');
    }
  }

  const journalId = properties.getProperty('SIAC_GMAIL_JOURNAL_ID');
  if (journalId !== null && (!siacWorkspaceDriveId_(journalId) || journalId.length < 20)) {
    siacFail_('PROVISION_CONFIG', 'SIAC_GMAIL_JOURNAL_ID no cumple el formato o longitud mínima requerida.');
  }

  const existingIds = {};
  const seen = new Set();
  for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
    const key = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName].key;
    const value = properties.getProperty(key);
    if (value !== null) {
      if (!siacWorkspaceDriveId_(value) || value.length < 20) {
        siacFail_('PROVISION_CONFIG', 'Un identificador de recurso existente es inválido.');
      }
      if (journalId !== null && value === journalId) {
        siacFail_('PROVISION_CONFLICT', 'Un identificador de recurso coincide con el diario lógico.');
      }
      if (seen.has(value)) {
        siacFail_('PROVISION_CONFLICT', 'Existen identificadores de recursos duplicados en la configuración.');
      }
      seen.add(value);
    }
    existingIds[roleName] = value;
  }

  return { ownerEmail, journalId, existingIds };
}

function siacGmailProvisionLocked_(properties, work) {
  siacGmailProvisionPreconditions_(properties);
  let lock;
  try {
    lock = LockService.getScriptLock();
  } catch (_) {
    siacFail_('PROVISION_UNAVAILABLE', 'No se pudo obtener el servicio de bloqueo del script.');
  }
  let acquired = false;
  try {
    acquired = Boolean(lock && lock.tryLock(5000));
  } catch (_) {
    siacFail_('PROVISION_UNAVAILABLE', 'Error al adquirir el bloqueo de aprovisionamiento.');
  }
  if (!acquired) {
    siacFail_('PROVISION_BUSY', 'Otra operación de aprovisionamiento está en curso.');
  }
  try {
    const pre = siacGmailProvisionPreconditions_(properties);
    return work(pre);
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function siacGmailProvisionUuid_() {
  let uuid;
  try {
    uuid = Utilities.getUuid();
  } catch (_) {
    siacFail_('PROVISION_UNAVAILABLE', 'No se pudo generar un identificador opaco de operación.');
  }
  if (typeof uuid !== 'string' || !siacWorkspaceDriveId_(uuid) || uuid.length < 16) {
    siacFail_('PROVISION_UNAVAILABLE', 'Identificador generado inválido.');
  }
  return uuid;
}

function siacGmailProvisionNewState_(ownerEmail) {
  const roles = {};
  for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
    const spec = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName];
    roles[roleName] = {
      key: spec.key,
      mimeType: spec.mimeType,
      intentId: null,
      status: 'planned',
      id: null,
      parentId: null,
    };
  }
  return {
    version: 1,
    operationId: siacGmailProvisionUuid_(),
    ownerEmail,
    roles,
  };
}

function siacGmailProvisionReadState_(properties, ownerEmail, allowMissing) {
  const raw = properties.getProperty(SIAC_GMAIL_PROVISION_STATE_KEY_);
  if (raw === null) {
    if (allowMissing) return null;
    siacFail_('PROVISION_CONFIG', 'No existe estado de aprovisionamiento para reconciliar.');
  }
  if (typeof raw !== 'string' || raw.length > 8192) {
    siacFail_('PROVISION_CONFIG', 'El estado de aprovisionamiento guardado es inválido.');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    siacFail_('PROVISION_CONFIG', 'El estado de aprovisionamiento guardado está corrupto.');
  }
  if (!siacObject_(parsed) || parsed.version !== 1 ||
      typeof parsed.operationId !== 'string' || !siacWorkspaceDriveId_(parsed.operationId) || parsed.operationId.length < 16 ||
      !siacObject_(parsed.roles)) {
    siacFail_('PROVISION_CONFIG', 'El esquema del estado de aprovisionamiento es inválido.');
  }
  if (parsed.ownerEmail !== ownerEmail) {
    siacFail_('PROVISION_CONFLICT', 'El estado de aprovisionamiento pertenece a otro custodio.');
  }
  const topKeys = Object.keys(parsed);
  if (topKeys.length !== 4 || !['version', 'operationId', 'ownerEmail', 'roles'].every(k => siacOwn_(parsed, k))) {
    siacFail_('PROVISION_CONFIG', 'El estado de aprovisionamiento contiene campos inesperados.');
  }
  const roleKeys = Object.keys(parsed.roles);
  if (roleKeys.length !== 3 || !SIAC_GMAIL_PROVISION_ROLES_.every(r => siacOwn_(parsed.roles, r))) {
    siacFail_('PROVISION_CONFIG', 'Los roles del estado de aprovisionamiento son inválidos.');
  }
  for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
    const role = parsed.roles[roleName];
    const spec = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName];
    if (!siacObject_(role) || Object.keys(role).length !== 6 ||
        !['key', 'mimeType', 'intentId', 'status', 'id', 'parentId'].every(k => siacOwn_(role, k)) ||
        role.key !== spec.key || role.mimeType !== spec.mimeType ||
        !['planned', 'pending', 'verified'].includes(role.status)) {
      siacFail_('PROVISION_CONFIG', 'Un rol del estado de aprovisionamiento es inválido.');
    }
    if (role.intentId !== null && (!siacWorkspaceDriveId_(role.intentId) || role.intentId.length < 16)) {
      siacFail_('PROVISION_CONFIG', 'La intención de aprovisionamiento es inválida.');
    }
    if (role.id !== null && (!siacWorkspaceDriveId_(role.id) || role.id.length < 20)) {
      siacFail_('PROVISION_CONFIG', 'El identificador guardado en estado es inválido.');
    }
    if (role.parentId !== null && !siacWorkspaceDriveId_(role.parentId)) {
      siacFail_('PROVISION_CONFIG', 'El identificador de padre guardado en estado es inválido.');
    }
    if (role.status === 'planned' && (role.id !== null || role.parentId !== null || role.intentId !== null)) {
      siacFail_('PROVISION_CONFIG', 'Estado inconsistente para rol planificado.');
    }
    if (role.status === 'pending' && role.intentId === null) {
      siacFail_('PROVISION_CONFIG', 'Un rol pendiente carece de intentId.');
    }
    if (role.status === 'verified' && (role.id === null || role.parentId === null)) {
      siacFail_('PROVISION_CONFIG', 'Un rol verificado carece de identificadores.');
    }
  }
  return parsed;
}

function siacGmailProvisionSaveState_(properties, state) {
  try {
    properties.setProperty(SIAC_GMAIL_PROVISION_STATE_KEY_, JSON.stringify(state));
  } catch (_) {
    siacFail_('PROVISION_UNAVAILABLE', 'No se pudo persistir el estado de aprovisionamiento.');
  }
}

function siacGmailProvisionSaveAndConfirmIntent_(properties, state, roleName, intentId) {
  siacGmailProvisionSaveState_(properties, state);
  const reread = siacGmailProvisionReadState_(properties, state.ownerEmail, false);
  if (reread.operationId !== state.operationId ||
      reread.roles[roleName].status !== 'pending' ||
      reread.roles[roleName].intentId !== intentId) {
    siacFail_('PROVISION_UNAVAILABLE', 'No se pudo confirmar la persistencia previa de la intención.');
  }
}

function siacGmailProvisionClassifyError_(err, fallbackCode) {
  if (err instanceof SiacError_) throw err;
  const code = Number(err?.code ?? err?.status ?? err?.details?.code);
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (code === 401 || code === 403 || /\b(?:401|403|unauthorized|forbidden|insufficient|permission|invalid[_ ]?token)\b/i.test(msg)) {
    siacFail_('PROVISION_DENIED', 'El proveedor rechazó la autorización o permisos de aprovisionamiento.');
  }
  if (code === 404 || /File not found/i.test(msg)) {
    siacFail_('PROVISION_UNAVAILABLE', 'No se encontró el recurso solicitado en el proveedor.');
  }
  if (code === 429 || (code >= 500 && code < 600) ||
      /429|rate|quota|timeout|timed out|unavailable|backend|network|socket/i.test(msg)) {
    siacFail_('PROVISION_UNAVAILABLE', 'El proveedor no estuvo disponible o excedió el tiempo de espera.');
  }
  siacFail_(fallbackCode || 'PROVISION_UNAVAILABLE', 'Fallo de comunicación con el proveedor.');
}

function siacGmailProvisionVerifyAsset_(roleName, id, ownerEmail, expectedAppProps, journalId) {
  if (!siacWorkspaceDriveId_(id) || id.length < 20) {
    siacFail_('PROVISION_CONFIG', 'Identificador de recurso inválido.');
  }
  if (journalId !== null && id === journalId) {
    siacFail_('PROVISION_CONFLICT', 'El recurso coincide con el identificador del diario.');
  }

  const spec = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName];
  let file;
  try {
    file = Drive.Files.get(id, {
      fields: SIAC_WORKSPACE_DRIVE_FILE_FIELDS_,
      supportsAllDrives: true,
      includePermissionsForView: 'published',
    });
  } catch (err) {
    siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
  }

  if (!file || typeof file.id !== 'string' || typeof file.mimeType !== 'string') {
    siacFail_('PROVISION_UNAVAILABLE', 'El proveedor devolvió metadatos incompletos del recurso.');
  }
  if (file.id !== id) {
    siacFail_('PROVISION_CONFLICT', 'El identificador devuelto por Drive no coincide con el esperado.');
  }
  if (file.driveId !== undefined) {
    siacFail_('PROVISION_CONFLICT', 'El recurso está alojado en una unidad compartida.');
  }
  if (file.mimeType !== spec.mimeType) {
    siacFail_('PROVISION_CONFLICT', 'El tipo MIME del recurso no coincide con el esperado.');
  }
  if (file.trashed !== false) {
    siacFail_('PROVISION_CONFLICT', 'El recurso está marcado como eliminado.');
  }
  if (file.ownedByMe !== true || file.shared !== false ||
      !Array.isArray(file.owners) || file.owners.length !== 1 ||
      typeof file.owners[0]?.emailAddress !== 'string' ||
      file.owners[0].emailAddress.toLowerCase() !== ownerEmail ||
      !siacWorkspaceDriveId_(file.owners[0].permissionId)) {
    siacFail_('PROVISION_DENIED', 'El recurso no pertenece exclusivamente al custodio autorizado.');
  }
  if (file.permissions !== undefined && (!Array.isArray(file.permissions) ||
      file.permissions.some(p => p?.id !== file.owners[0].permissionId || p.view !== undefined))) {
    siacFail_('PROVISION_DENIED', 'El recurso presenta permisos adicionales o vistas publicadas.');
  }
  if (!Array.isArray(file.parents) || file.parents.length !== 1 ||
      !siacWorkspaceDriveId_(file.parents[0]) || file.parents[0] === id ||
      (journalId !== null && file.parents[0] === journalId)) {
    siacFail_('PROVISION_CONFLICT', 'El recurso no tiene un único padre privado válido.');
  }

  if (expectedAppProps) {
    const actual = file.appProperties;
    const expectedKeys = ['siacProvisionOp', 'siacProvisionIntent', 'siacProvisionRole'];
    if (!siacObject_(actual) || Object.keys(actual).length !== expectedKeys.length ||
        expectedKeys.some(k => actual[k] !== expectedAppProps[k])) {
      siacFail_('PROVISION_CONFLICT', 'Las propiedades de aplicación del recurso no coinciden con la intención.');
    }
  } else if (siacObject_(file.appProperties) && siacOwn_(file.appProperties, 'siacProvisionRole') &&
      file.appProperties.siacProvisionRole !== roleName) {
    siacFail_('PROVISION_CONFLICT', 'El recurso contiene marcadores de otro rol.');
  }

  try {
    if (roleName === 'SHEET') {
      siacWorkspaceDrivePrivateClaimsWorkbook_({ spreadsheetId: id, ownerEmail });
    } else {
      siacWorkspaceDrivePrivateFolder_(id, ownerEmail);
    }
  } catch (err) {
    if (err instanceof SiacError_ && err.code === 'EVIDENCE_UNAVAILABLE') {
      siacFail_('PROVISION_DENIED', 'La verificación de ACL privada del recurso fue rechazada.');
    }
    siacGmailProvisionClassifyError_(err, 'PROVISION_DENIED');
  }

  if (roleName === 'SHEET') {
    siacGmailProvisionVerifyEmptySheet_(id);
  }

  return { id, parentId: file.parents[0] };
}

function siacGmailProvisionVerifyEmptySheet_(id) {
  let meta;
  try {
    meta = Sheets.Spreadsheets.get(id, {
      fields: 'spreadsheetId,sheets(properties(sheetId,title,sheetType)),developerMetadata(metadataId,metadataKey)',
    });
  } catch (err) {
    siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
  }
  if (!meta || !Array.isArray(meta.sheets) || !meta.sheets.length) {
    siacFail_('PROVISION_UNAVAILABLE', 'La respuesta de Sheets sobre el libro es incompleta.');
  }
  if (meta.spreadsheetId !== undefined && meta.spreadsheetId !== id) {
    siacFail_('PROVISION_CONFLICT', 'El identificador devuelto por Sheets no coincide con el libro.');
  }
  for (const sheet of meta.sheets) {
    if (SIAC_GMAIL_PROVISION_FORBIDDEN_TABS_.includes(sheet?.properties?.title)) {
      siacFail_('PROVISION_CONFLICT', 'El libro ya contiene pestañas reservadas de SIAC.');
    }
  }
  if (Array.isArray(meta.developerMetadata) &&
      meta.developerMetadata.some(item => SIAC_GMAIL_PROVISION_FORBIDDEN_META_.includes(item?.metadataKey))) {
    siacFail_('PROVISION_CONFLICT', 'El libro contiene metadata reservada de SIAC.');
  }

  let book;
  try {
    book = SpreadsheetApp.openById(id);
  } catch (err) {
    siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
  }
  if (!book || typeof book.getSheets !== 'function' ||
      (typeof book.getId === 'function' && book.getId() !== id)) {
    siacFail_('PROVISION_UNAVAILABLE', 'No se pudo abrir el libro con SpreadsheetApp.');
  }
  const sheets = book.getSheets();
  if (!Array.isArray(sheets) || !sheets.length) {
    siacFail_('PROVISION_UNAVAILABLE', 'El libro no devolvió hojas válidas.');
  }
  for (const sheet of sheets) {
    if (SIAC_GMAIL_PROVISION_FORBIDDEN_TABS_.includes(sheet.getName())) {
      siacFail_('PROVISION_CONFLICT', 'El libro ya contiene pestañas reservadas de SIAC.');
    }
    if (sheet.getLastRow() !== 0 || sheet.getLastColumn() !== 0) {
      siacFail_('PROVISION_CONFLICT', 'El libro de hojas de cálculo no está vacío.');
    }
  }
}

function siacGmailProvisionCheckPartialConsistency_(verifiedMap, journalId) {
  const entries = Object.values(verifiedMap);
  const ids = entries.map(e => e.id);
  if (new Set(ids).size !== ids.length) {
    siacFail_('PROVISION_CONFLICT', 'Los activos aprovisionados deben tener identificadores distintos.');
  }
  if (journalId !== null && ids.includes(journalId)) {
    siacFail_('PROVISION_CONFLICT', 'Un activo coincide con el identificador lógico del diario.');
  }
  const parents = entries.map(e => e.parentId);
  if (new Set(parents).size !== 1) {
    siacFail_('PROVISION_CONFLICT', 'Los activos no comparten la misma carpeta padre privada.');
  }
  if (ids.includes(parents[0]) || (journalId !== null && parents[0] === journalId)) {
    siacFail_('PROVISION_CONFLICT', 'La carpeta padre no puede coincidir con los activos o el diario.');
  }
}

function siacGmailProvisionCheckGlobalConsistency_(verifiedMap, journalId) {
  if (!SIAC_GMAIL_PROVISION_ROLES_.every(r => verifiedMap[r])) {
    siacFail_('PROVISION_CONFLICT', 'Faltan activos verificados para comprobar consistencia global.');
  }
  siacGmailProvisionCheckPartialConsistency_(verifiedMap, journalId);
}

function siacGmailProvisionPromote_(properties, pre, state, verified) {
  siacGmailProvisionCheckGlobalConsistency_(verified, pre.journalId);
  siacGmailProvisionPreconditions_(properties);
  try {
    for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
      const key = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName].key;
      if (properties.getProperty(key) !== verified[roleName].id) {
        properties.setProperty(key, verified[roleName].id);
      }
    }
    siacGmailProvisionSaveState_(properties, state);
  } catch (err) {
    siacGmailProvisionClassifyError_(err, 'PROVISION_UNAVAILABLE');
  }

  const assets = {};
  for (const roleName of SIAC_GMAIL_PROVISION_ROLES_) {
    assets[roleName] = siacGmailProvisionRedactedAsset_(roleName, 'verified', 'verified');
  }
  return {
    version: 1,
    schemaVersion: 1,
    status: 'provisioned',
    operationId: state.operationId,
    ownerVerified: true,
    assets,
  };
}

function siacGmailProvisionRedactedAsset_(roleName, status, action) {
  const spec = SIAC_GMAIL_PROVISION_ROLE_SPEC_[roleName];
  const result = {
    key: spec.key,
    mimeType: spec.mimeType,
    status,
    action,
    acl: status === 'verified' ? 'owner-only' : 'pending',
    parentMatched: status === 'verified',
  };
  if (roleName === 'SHEET') result.empty = status === 'verified';
  return result;
}
