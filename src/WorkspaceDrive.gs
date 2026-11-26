const SIAC_WORKSPACE_DRIVE_FOLDER_MIME_ = 'application/vnd.google-apps.folder';
const SIAC_WORKSPACE_DRIVE_SHEET_MIME_ = 'application/vnd.google-apps.spreadsheet';
const SIAC_WORKSPACE_DRIVE_FILE_FIELDS_ =
  'id,parents,mimeType,size,sha256Checksum,appProperties,driveId,' +
  'owners(emailAddress,permissionId),ownedByMe,trashed,shared,permissions(id,view)';
const SIAC_WORKSPACE_DRIVE_PERM_FIELDS_ =
  'nextPageToken,permissions(id,emailAddress,type,role,deleted,pendingOwner,view,permissionDetails(inherited))';
const SIAC_WORKSPACE_DRIVE_MAX_PERM_PAGES_ = 8;
const SIAC_WORKSPACE_DRIVE_MAX_LIST_PAGES_ = 8;
const SIAC_WORKSPACE_DRIVE_MAX_SCAN_ITEMS_ = 64;
const SIAC_WORKSPACE_DRIVE_MAX_SCAN_BYTES_ = 64 * 1024 * 1024;

function siacWorkspaceDriveId_(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[^a-zA-Z0-9_-]/.test(id);
}

function siacWorkspaceDriveHash_(digest) {
  return typeof digest === 'string' && digest.length === 64 && !/[^a-f0-9]/.test(digest);
}

function siacWorkspaceDriveDigest_(value) {
  return siacWorkspaceDriveCall_(() => {
    const algorithm = Utilities.DigestAlgorithm.SHA_256;
    const bytes = typeof value === 'string'
      ? Utilities.computeDigest(algorithm, value, Utilities.Charset.UTF_8)
      : Utilities.computeDigest(algorithm, value);
    return bytes.map(byte => (byte & 255).toString(16).padStart(2, '0')).join('');
  });
}

function siacWorkspaceDriveCall_(work) {
  try {
    return work();
  } catch (_) {
    siacDriveEvidenceUnavailable_();
  }
}

function siacWorkspaceDriveCorrupt_() {
  siacFail_('EVIDENCE_CORRUPT', 'La custodia de la versión no se pudo verificar.');
}

function siacWorkspaceDriveSameManifest_(a, b) {
  return a.storageId === b.storageId && a.sha256 === b.sha256 &&
    a.byteLength === b.byteLength && a.mimeType === b.mimeType;
}

function siacWorkspaceDriveOwner_(raw) {
  if (typeof raw !== 'string' || raw.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ||
      /[\x00-\x20\x7f]/.test(raw)) siacDriveEvidenceUnavailable_();
  return raw.toLowerCase();
}

function siacWorkspaceDriveScope_(config) {
  const { ownerEmail, spreadsheetId, evidenceFolderId, journalId } = config ?? {};
  if (![spreadsheetId, evidenceFolderId, journalId].every(siacWorkspaceDriveId_)) siacDriveEvidenceUnavailable_();
  const owner = siacWorkspaceDriveOwner_(ownerEmail);
  const vault = siacWorkspaceDriveDigest_(JSON.stringify(['siac-drive-v1', owner, spreadsheetId, evidenceFolderId, journalId]));
  return { ownerEmail: owner, spreadsheetId, evidenceFolderId, journalId, vault };
}

function siacWorkspaceDriveLocked_(work) {
  const lock = siacWorkspaceDriveCall_(() => LockService.getScriptLock());
  if (!siacWorkspaceDriveCall_(() => lock.tryLock(5000))) siacFail_('BUSY', 'La custodia está ocupada.');
  try {
    return work();
  } finally {
    siacWorkspaceDriveCall_(() => lock.releaseLock());
  }
}

function siacWorkspaceDriveNextPage_(token, seen) {
  if (token === undefined) return undefined;
  if (typeof token !== 'string' || !token || token.length > 8192 || seen.has(token)) siacDriveEvidenceUnavailable_();
  seen.add(token);
  return token;
}

function siacWorkspaceDriveGet_(id) {
  if (!siacWorkspaceDriveId_(id)) siacDriveEvidenceUnavailable_();
  try {
    return Drive.Files.get(id, { fields: SIAC_WORKSPACE_DRIVE_FILE_FIELDS_, supportsAllDrives: true,
      includePermissionsForView: 'published' });
  } catch (error) {
    const message = error?.message;
    // Advanced services need not preserve the HTTP code. Recognize the
    // specific Files.get wrapper when the provider includes the requested ID.
    if (error?.code === 404 || error?.status === 404 ||
        message === 'API call to drive.files.get failed with error: File not found: ' + id ||
        message === 'API call to drive.files.get failed with error: File not found: ' + id + '.') return null;
    siacDriveEvidenceUnavailable_();
  }
}

function siacWorkspaceDrivePrivateMetadata_(file, id, owner, deny) {
  if (!file || file.id !== id || file.driveId !== undefined || file.ownedByMe !== true ||
      file.trashed !== false || file.shared !== false ||
      !Array.isArray(file.owners) || file.owners.length !== 1) deny();
  const actualOwner = file.owners[0];
  if (typeof actualOwner?.emailAddress !== 'string' || actualOwner.emailAddress.toLowerCase() !== owner ||
      !siacWorkspaceDriveId_(actualOwner.permissionId)) deny();
  // Files.get may omit its permissions array; never use it in place of a
  // complete Permissions.list. Reject contradictory entries if it is present.
  if (file.permissions !== undefined && (!Array.isArray(file.permissions) ||
      file.permissions.some(permission => permission?.id !== actualOwner.permissionId ||
        permission.view !== undefined))) deny();

  const tokens = new Set();
  let pageToken;
  let ownerCount = 0;
  for (let n = 0; n < SIAC_WORKSPACE_DRIVE_MAX_PERM_PAGES_; n++) {
    const page = siacWorkspaceDriveCall_(() => Drive.Permissions.list(id, {
      fields: SIAC_WORKSPACE_DRIVE_PERM_FIELDS_, supportsAllDrives: true, pageSize: 100,
      includePermissionsForView: 'published',
      ...(pageToken === undefined ? {} : { pageToken }),
    }));
    if (!Array.isArray(page?.permissions) || page.permissions.length > 100) siacDriveEvidenceUnavailable_();
    for (const permission of page.permissions) {
      if (permission?.id !== actualOwner.permissionId || permission.type !== 'user' || permission.role !== 'owner' ||
          typeof permission.emailAddress !== 'string' || permission.emailAddress.toLowerCase() !== owner ||
          permission.view !== undefined ||
          (permission.permissionDetails !== undefined && (!Array.isArray(permission.permissionDetails) ||
            permission.permissionDetails.some(detail => detail?.inherited !== false))) ||
          ![false, undefined].includes(permission.deleted) || ![false, undefined].includes(permission.pendingOwner) ||
          ++ownerCount !== 1) deny();
    }
    pageToken = siacWorkspaceDriveNextPage_(page.nextPageToken, tokens);
    if (pageToken === undefined) {
      if (ownerCount !== 1) deny();
      return file;
    }
  }
  siacDriveEvidenceUnavailable_();
}

// Helpers are private, return provider metadata to server-side callers only.
function siacWorkspaceDrivePrivateNative_(id, ownerEmail, mimeType) {
  const file = siacWorkspaceDriveGet_(id);
  if (file?.mimeType !== mimeType) siacDriveEvidenceUnavailable_();
  return siacWorkspaceDrivePrivateMetadata_(
    file, id, siacWorkspaceDriveOwner_(ownerEmail), siacDriveEvidenceUnavailable_);
}

function siacWorkspaceDrivePrivateFolder_(folderId, ownerEmail) {
  return siacWorkspaceDrivePrivateNative_(folderId, ownerEmail, SIAC_WORKSPACE_DRIVE_FOLDER_MIME_);
}

function siacWorkspaceDrivePrivateClaimsWorkbook_(scope) {
  // Protected ranges prevent edits, not reads. The whole workbook, including
  // its published view, must be owner-only before any use of the claims tab.
  siacWorkspaceDrivePrivateNative_(scope.spreadsheetId, scope.ownerEmail, SIAC_WORKSPACE_DRIVE_SHEET_MIME_);
}

function siacWorkspaceDriveChild_(file, id, folderId, owner, deny) {
  if (!file || !Array.isArray(file.parents) || file.parents.length !== 1 || file.parents[0] !== folderId ||
      typeof file.mimeType !== 'string' || !file.mimeType || file.mimeType === SIAC_WORKSPACE_DRIVE_FOLDER_MIME_ ||
      file.mimeType === 'application/vnd.google-apps.shortcut') deny();
  return siacWorkspaceDrivePrivateMetadata_(file, id, owner, deny);
}

function siacWorkspaceDrivePrivateFile_(id, folderId, ownerEmail) {
  siacWorkspaceDrivePrivateFolder_(folderId, ownerEmail);
  return siacWorkspaceDriveChild_(siacWorkspaceDriveGet_(id), id, folderId,
    siacWorkspaceDriveOwner_(ownerEmail), siacDriveEvidenceUnavailable_);
}

function siacWorkspaceDriveVerifiedBytes_(bytes, manifest, code) {
  if (!Array.isArray(bytes) || bytes.length !== manifest.byteLength) {
    siacFail_(code, 'El contenido no corresponde al manifiesto de custodia.');
  }
  const signed = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (!Number.isInteger(byte) || byte < -128 || byte > 255) siacFail_(code, 'Los bytes de custodia no son válidos.');
    signed[i] = byte > 127 ? byte - 256 : byte;
  }
  if (siacWorkspaceDriveDigest_(signed) !== manifest.sha256) {
    siacFail_(code, 'El contenido no corresponde al manifiesto de custodia.');
  }
  return signed;
}

function siacWorkspaceDriveMedia_(id, manifest) {
  if (!siacWorkspaceDriveId_(id)) siacDriveEvidenceUnavailable_();
  const url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media';
  const response = siacWorkspaceDriveCall_(() => {
    const token = ScriptApp.getOAuthToken();
    if (typeof token !== 'string' || !token || /[\s\x00-\x1f\x7f]/.test(token)) throw new Error();
    return UrlFetchApp.fetch(url, {
      method: 'get', headers: { Authorization: 'Bearer ' + token },
      followRedirects: false, muteHttpExceptions: true, validateHttpsCertificates: true,
    });
  });
  if (siacWorkspaceDriveCall_(() => response.getResponseCode()) !== 200) siacDriveEvidenceUnavailable_();
  const headers = siacWorkspaceDriveCall_(() => response.getAllHeaders());
  const types = Object.entries(headers ?? {}).filter(([key]) => key.toLowerCase() === 'content-type');
  if (types.length !== 1 || typeof types[0][1] !== 'string' ||
      types[0][1].trim().toLowerCase() !== manifest.mimeType) siacWorkspaceDriveCorrupt_();
  return siacWorkspaceDriveVerifiedBytes_(
    siacWorkspaceDriveCall_(() => response.getContent()), manifest, 'EVIDENCE_CORRUPT');
}

function siacWorkspaceDriveSetupClaims_(config, beforeInitialBatch) {
  const scope = siacWorkspaceDriveScope_(config);
  siacWorkspaceDrivePrivateClaimsWorkbook_(scope);
  siacWorkspaceDriveLocked_(() => siacWorkspaceDriveClaims_(scope).setup(beforeInitialBatch));
}

// Unwired server-side adapter. stage/read/reconcile must receive only the
// domain's authorized intent/version/complete inventory, never browser IDs.
function siacWorkspaceDriveStore_(config) {
  const scope = siacWorkspaceDriveScope_(config);
  const { ownerEmail, evidenceFolderId, vault } = scope;
  const claims = siacWorkspaceDriveClaims_(scope);
  const folder = () => siacWorkspaceDrivePrivateFolder_(evidenceFolderId, ownerEmail);
  const workbook = () => siacWorkspaceDrivePrivateClaimsWorkbook_(scope);
  const withClaims = work => {
    workbook(); // Drive ACL checks never run while holding the journal lock.
    return siacWorkspaceDriveLocked_(work);
  };
  const unavailable = siacDriveEvidenceUnavailable_;
  const corrupt = siacWorkspaceDriveCorrupt_;
  const appProperties = claim => ({
    siacVault: vault, siacStorageId: claim.storageId, siacSha256: claim.sha256,
    siacCommand: claim.commandFingerprint,
  });

  function newId() {
    const generated = siacWorkspaceDriveCall_(() => Drive.Files.generateIds({ count: 1, space: 'drive', type: 'files' }));
    const id = generated?.ids?.[0];
    if (generated?.space !== 'drive' || !Array.isArray(generated.ids) || generated.ids.length !== 1 ||
        !siacWorkspaceDriveId_(id) || id === evidenceFolderId) unavailable();
    return id;
  }

  function verifyFile(claim, file) {
    if (file === null) unavailable();
    if (!claim.attempted) corrupt();
    const verified = siacWorkspaceDriveChild_(file, claim.driveId, evidenceFolderId, ownerEmail, corrupt);
    const expectedProps = appProperties(claim);
    if (verified.mimeType !== claim.mimeType || verified.size !== String(claim.byteLength) ||
        verified.sha256Checksum !== undefined && verified.sha256Checksum !== claim.sha256 ||
        Object.keys(verified.appProperties ?? {}).length !== Object.keys(expectedProps).length ||
        Object.entries(expectedProps).some(([key, value]) => verified.appProperties?.[key] !== value)) corrupt();
  }

  function load(claim, file) {
    folder();
    if (file === undefined) file = siacWorkspaceDriveGet_(claim.driveId);
    verifyFile(claim, file);
    const bytes = siacWorkspaceDriveMedia_(claim.driveId, claim);
    folder();
    verifyFile(claim, siacWorkspaceDriveGet_(claim.driveId));
    return bytes;
  }

  function upload(claim, bytes) {
    // Pilot custody requires no ACL, parent or publish changes during use.
    // Pre/post checks detect observable changes, not transient privileged
    // changes. Never attempt ACL repair or deletion on a failed post-check.
    folder();
    const name = 'siac-evidence';
    const blob = siacWorkspaceDriveCall_(() => Utilities.newBlob(bytes, claim.mimeType, name));
    let created;
    try {
      // The Apps Script wrapper selects the upload type for a resource + media.
      created = Drive.Files.create({ id: claim.driveId, name, parents: [evidenceFolderId],
        mimeType: claim.mimeType, appProperties: appProperties(claim) }, blob,
      { supportsAllDrives: true, fields: 'id' });
    } catch (_) {
      // Timeout, 409 and ambiguous response are recovered by looking up the
      // reserved ID. No immediate second create or replacement ID.
    }
    if (created !== undefined && created?.id !== claim.driveId) corrupt();
    return siacWorkspaceDriveGet_(claim.driveId);
  }

  const mark = (claim, state) => withClaims(() => claims.mark(claims.snapshot(), claim, state));

  function stage({ storageId, bytes, verifiedManifest, commandFingerprint } = {}) {
    const manifest = siacDriveEvidenceManifest_({ ...verifiedManifest, storageId });
    if (!siacWorkspaceDriveHash_(commandFingerprint) ||
        (verifiedManifest?.storageId !== undefined && verifiedManifest.storageId !== storageId)) {
      siacFail_('EVIDENCE_MANIFEST', 'La intención de custodia es inválida.');
    }
    const content = siacWorkspaceDriveVerifiedBytes_(bytes, manifest, 'EVIDENCE_MANIFEST');
    let claim = withClaims(() => claims.snapshot().byStorage.get(storageId));
    folder();
    if (!claim) {
      const candidate = newId();
      claim = withClaims(() => claims.reserve(claims.snapshot(), manifest, commandFingerprint, candidate));
    }
    if (!siacWorkspaceDriveSameManifest_(claim, manifest) || claim.commandFingerprint !== commandFingerprint) {
      siacFail_('EVIDENCE_CONFLICT', 'La clave de custodia ya corresponde a otro comando o contenido.');
    }
    let file = siacWorkspaceDriveGet_(claim.driveId);
    if (file === null && !claim.verified) {
      claim = mark(claim, 'attempted');
      file = claim.verified ? siacWorkspaceDriveGet_(claim.driveId) : upload(claim, content);
    }
    workbook();
    load(claim, file);
    if (!claim.verified) mark(claim, 'verified');
    else workbook();
    return manifest;
  }

  function read(raw) {
    const manifest = siacDriveEvidenceManifest_(raw);
    workbook();
    const claim = claims.snapshot().byStorage.get(manifest.storageId);
    // Missing reservation is authoritative locally; no object absence is
    // inferred from a Drive 404, whether returned by metadata or alt=media.
    if (!claim) siacFail_('EVIDENCE_MISSING', 'La versión no tiene reserva de custodia.');
    if (!siacWorkspaceDriveSameManifest_(claim, manifest)) corrupt();
    const bytes = load(claim);
    workbook();
    return bytes;
  }

  function listChildren() {
    const tokens = new Set();
    const files = [];
    let pageToken;
    for (let n = 0; n < SIAC_WORKSPACE_DRIVE_MAX_LIST_PAGES_; n++) {
      const page = siacWorkspaceDriveCall_(() => Drive.Files.list({
        corpora: 'user', spaces: 'drive', supportsAllDrives: false, includeItemsFromAllDrives: false,
        q: "'" + evidenceFolderId + "' in parents and trashed = false",
        fields: 'nextPageToken,incompleteSearch,files(id,parents,appProperties)', pageSize: 100,
        ...(pageToken === undefined ? {} : { pageToken }),
      }));
      if (![undefined, false].includes(page?.incompleteSearch) ||
          !Array.isArray(page?.files) || page.files.length > 100) unavailable();
      for (const file of page.files) files.push(file);
      pageToken = siacWorkspaceDriveNextPage_(page.nextPageToken, tokens);
      if (pageToken === undefined) return files;
    }
    unavailable();
  }

  function reconcile(inventory) {
    if (!Array.isArray(inventory)) siacFail_('EVIDENCE_MANIFEST', 'Se requiere el inventario autoritativo completo.');
    if (inventory.length > SIAC_WORKSPACE_DRIVE_MAX_SCAN_ITEMS_) unavailable();
    const expected = new Map();
    let bytes = 0;
    for (const raw of inventory) {
      const manifest = siacDriveEvidenceManifest_(raw);
      if (expected.has(manifest.storageId)) siacFail_('EVIDENCE_MANIFEST', 'El inventario contiene claves repetidas.');
      if ((bytes += manifest.byteLength) > SIAC_WORKSPACE_DRIVE_MAX_SCAN_BYTES_) unavailable();
      expected.set(manifest.storageId, manifest);
    }
    const state = withClaims(claims.snapshot);
    const before = stateWatermark(state);
    const report = inspectInventory(expected, state);
    if (watermark() !== before) siacFail_('BUSY', 'La custodia cambió durante la conciliación.');
    return report;
  }

  function inspectInventory(expected, state) {
    folder();
    const report = { confirmed: [], missing: [], corrupt: [], orphans: [], staging: [], unexpected: [],
      inaccessible: [], duplicates: [], claimIssues: [], atomic: false };
    const listed = new Set();
    const keysSeen = new Set();
    const duplicateKeys = new Set();
    const orphanKeys = new Set();
    const invalidClaims = new Set();
    for (const file of listChildren()) {
      if (!siacWorkspaceDriveId_(file?.id) || !Array.isArray(file.parents) || file.parents.length !== 1 ||
          file.parents[0] !== evidenceFolderId) {
        report.unexpected.push('foreign');
        continue;
      }
      const stored = state.byDriveId.get(file.id);
      const key = file.appProperties?.siacVault === vault ? file.appProperties.siacStorageId : undefined;
      if (listed.has(file.id)) report.duplicates.push('repeated-item');
      listed.add(file.id);
      if (stored && (!stored.attempted || key !== stored.storageId)) invalidClaims.add(stored.storageId);
      if (!siacIsDriveEvidenceId_(key)) {
        if (!stored) report.unexpected.push('foreign');
        continue;
      }
      if (keysSeen.has(key) || (state.byStorage.has(key) && state.byStorage.get(key).driveId !== file.id)) {
        duplicateKeys.add(key);
      }
      keysSeen.add(key);
      if (!expected.has(key)) orphanKeys.add(key);
    }
    for (const key of duplicateKeys) report.duplicates.push(key);
    for (const key of orphanKeys) report.orphans.push(key);

    for (const [key, manifest] of expected) {
      const claim = state.byStorage.get(key);
      if (!claim) {
        report.missing.push(key);
        report.claimIssues.push({ storageId: key, status: 'missing' });
      } else if (!siacWorkspaceDriveSameManifest_(claim, manifest) || invalidClaims.has(key)) {
        report.corrupt.push(key);
        report.claimIssues.push({ storageId: key, status: 'mismatch' });
      } else if (claim.attempted) {
        try {
          load(claim);
          report.confirmed.push(key);
        } catch (error) {
          if (error?.code === 'EVIDENCE_UNAVAILABLE') report.inaccessible.push(key);
          else if (error?.code === 'EVIDENCE_CORRUPT') report.corrupt.push(key);
          else throw error;
        }
      }
    }
    for (const [key, claim] of state.byStorage) {
      if (invalidClaims.has(key) && !expected.has(key)) report.corrupt.push(key);
      if (!claim.attempted && !invalidClaims.has(key)) report.staging.push(key);
      else if (claim.attempted && !expected.has(key) && !listed.has(claim.driveId)) {
        // The listing is diagnostic; it must not be used as proof of absence.
        report.inaccessible.push(key);
      }
    }
    return report;
  }

  // Diagnostic in repose only: a claim watermark does not detect ACL history,
  // an in-flight upload or a visibility/list change without a claims write.
  // 409 followed by 404 remains unobservable, never missing or safe to clean.
  const stateWatermark = state => siacWorkspaceDriveDigest_(JSON.stringify([...state.byStorage.values()]));
  const watermark = () => stateWatermark(withClaims(claims.snapshot));
  return Object.freeze({ stage, read, reconcile, watermark });
}
