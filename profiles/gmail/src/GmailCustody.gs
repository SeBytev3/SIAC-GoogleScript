// Keep Gmail authorization adjacent to effects. Claims reuse the V4 protected
// sheet, unique reservation slot, and one-way markers; bytes and ACLs are
// verified by the same V4 read adapter used for downloads.
function siacGmailStageEvidence_(runtime, upload, withUncommittedIntent) {
  const { storageId, bytes, verifiedManifest, commandFingerprint } = upload;
  const config = runtime.config;
  const scope = siacWorkspaceDriveScope_(config);
  const claims = siacWorkspaceDriveClaims_(scope);
  const manifest = siacDriveEvidenceManifest_({ ...verifiedManifest, storageId });
  const content = siacWorkspaceDriveVerifiedBytes_(bytes, manifest, 'EVIDENCE_MANIFEST');
  if (!siacWorkspaceDriveHash_(commandFingerprint)) siacWorkspaceEvidenceUnavailable_();
  const folder = () => siacWorkspaceDrivePrivateFolder_(scope.evidenceFolderId, scope.ownerEmail);
  const guard = () => withUncommittedIntent(check => check());
  const updateClaim = write => withUncommittedIntent(check => {
    const snapshot = claims.snapshot(); // Sheets only, under the same journal lock.
    check(); // Session expiry/config changes during the snapshot win before batchUpdate.
    return write(snapshot);
  });
  folder();
  let claim = withUncommittedIntent(() => claims.snapshot().byStorage.get(storageId));
  if (!claim) {
    guard();
    const generated = siacWorkspaceDriveCall_(() => Drive.Files.generateIds({ count: 1, space: 'drive', type: 'files' }));
    const id = generated?.ids?.[0];
    if (generated?.space !== 'drive' || !Array.isArray(generated.ids) || generated.ids.length !== 1 ||
        !siacWorkspaceDriveId_(id) || id === scope.evidenceFolderId) siacWorkspaceEvidenceUnavailable_();
    folder();
    claim = updateClaim(snapshot => claims.reserve(snapshot, manifest, commandFingerprint, id));
  }
  if (!siacWorkspaceDriveSameManifest_(claim, manifest) || claim.commandFingerprint !== commandFingerprint) {
    siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
  }

  if (!claim.verified && siacWorkspaceDriveGet_(claim.driveId) === null) {
    claim = updateClaim(snapshot => claims.mark(snapshot, claim, 'attempted'));
    if (!claim.verified) {
      folder();
      if (siacWorkspaceDriveGet_(claim.driveId) === null) {
        const name = 'siac-evidence';
        const blob = Utilities.newBlob(content, claim.mimeType, name);
        const resource = { id: claim.driveId, name, parents: [scope.evidenceFolderId], mimeType: claim.mimeType,
          appProperties: { siacVault: scope.vault, siacStorageId: storageId,
            siacSha256: manifest.sha256, siacCommand: commandFingerprint } };
        guard(); // After folder/metadata IO and immediately before starting Drive create.
        let created;
        try {
          created = Drive.Files.create(resource, blob, { supportsAllDrives: true, fields: 'id' });
        } catch (_) {
          // An ambiguous create never gets another ID or a second create in
          // this invocation. Read the reserved ID and verify all invariants.
        }
        if (created !== undefined && created?.id !== claim.driveId) siacWorkspaceDriveCorrupt_();
      }
    }
  }
  guard();
  siacWorkspaceDriveStore_(config).read(manifest);
  if (!claim.verified) updateClaim(snapshot => claims.mark(snapshot, claim, 'verified'));
  return manifest;
}

function siacGmailOpenPrivateDocument_(runtime, reauthorize) {
  const { config } = runtime;
  const { docsFolderId, ownerEmail } = config;
  runtime.requirePrivateCustody();
  siacWorkspaceDrivePrivateFolder_(docsFolderId, ownerEmail);
  reauthorize();
  const created = Drive.Files.create({
    name: 'SIAC — borrador privado de piloto', mimeType: 'application/vnd.google-apps.document', parents: [docsFolderId],
  }, null, { fields: 'id', supportsAllDrives: false });
  if (!siacWorkspaceDriveId_(created?.id)) siacWorkspaceExportUnavailable_();
  siacWorkspaceVerifyPrivateDocument_(config, created.id);
  reauthorize();
  const document = DocumentApp.openById(created.id);
  if (document.getId() !== created.id) siacWorkspaceExportUnavailable_();
  return document;
}

// Reuse the V4 renderer and binary validators, but own the I/O sequence:
// the shared export driver cannot authorize after getBody or getOAuthToken.
function siacGmailRenderPrivateEdition_(runtime, format, edition, reauthorize) {
  const output = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
  if (!output) siacInput_('el formato');
  const logo = siacGoogleExportLogo_();
  const document = siacGmailOpenPrivateDocument_(runtime, reauthorize);
  const id = document.getId();
  if (!siacWorkspaceDriveId_(id)) siacWorkspaceExportUnavailable_();
  const verify = () => {
    siacWorkspaceVerifyPrivateDocument_(runtime.config, id);
    reauthorize();
  };

  verify(); // Preserve the check after open and before accessing the body.
  const body = document.getBody();
  verify(); // After obtaining the body, immediately before the first renderer mutation.
  siacGoogleExportBuild_(body, edition, logo, true);
  siacGoogleExportParagraph_(document.addFooter(), SIAC_GOOGLE_EDITION_NOTICE_,
    siacGoogleExportStyle_(10, SIAC_GOOGLE_EXPORT_NAVY_, true));
  verify();
  document.saveAndClose();
  verify();

  const url = `${SIAC_GOOGLE_DRIVE_FILES_}${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(output.mimeType)}`;
  const oauth = ScriptApp.getOAuthToken();
  if (!siacGmailAscii_(oauth, 8192)) siacWorkspaceExportUnavailable_();
  verify(); // Token acquisition may yield; no export request under stale authority.
  const response = UrlFetchApp.fetch(url, {
    method: 'get', headers: { Authorization: `Bearer ${oauth}` },
    followRedirects: false, validateHttpsCertificates: true, muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) siacWorkspaceExportUnavailable_();
  const bytes = response.getContent();
  if (!Array.isArray(bytes) || bytes.length <= output.signature.length ||
      bytes.length > SIAC_WORKSPACE_MAX_EXPORT_BYTES_ || !siacGoogleExportHasPrefix_(bytes, output.signature)) {
    siacWorkspaceExportUnavailable_();
  }
  verify();
  return { mimeType: output.mimeType, base64: Utilities.base64Encode(bytes) };
}
