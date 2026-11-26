const SIAC_WORKSPACE_RECEIPT_KEYS_ = [
  'reportId', 'operationId', 'editionId', 'revision', 'state', 'evidenceId', 'versionId'
];
const SIAC_WORKSPACE_STATUS_KEYS_ = ['reportId', 'operationId', 'editionId', 'expectedRevision'];
const SIAC_WORKSPACE_BASE64_ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function siacWorkspaceEvidenceReadContext_(context, payload, actor) {
  if (actor.role === 'coordinator') return context;
  return {
    __proto__: context,
    transaction: work => context.transaction((events, ...args) => {
      // Scope and snapshot are checked inside the very read used by the domain.
      // A reviewer cannot ask for draft heads by passing an unsent edition ID.
      const entry = siacReport_(siacReplay_(events), payload);
      if (entry.workflow?.reviewerEmail === actor.email) {
        const scope = siacWorkflowScope_(entry, actor);
        if (!scope.full || payload.editionId === undefined ||
            !siacWorkflowEdition_(entry.workflow, payload.editionId).snapshot) siacNotFound_();
      }
      return work(events, ...args);
    })
  };
}

function siacWorkspaceBase64Length_(value, maxBytes) {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0) return -1;
  if (value.length > 4 * Math.ceil(maxBytes / 3)) return maxBytes + 1;
  const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const rawLength = value.length - pad;
  if (/[^A-Za-z0-9+/]/.test(value.slice(0, rawLength))) return -1;
  if (pad && (SIAC_WORKSPACE_BASE64_.indexOf(value[rawLength - 1]) & (pad === 2 ? 15 : 3))) return -1;
  return value.length / 4 * 3 - pad;
}

function siacWorkspaceEvidenceDecode_(encoded) {
  const length = siacWorkspaceBase64Length_(encoded, SIAC_WORKSPACE_MAX_UPLOAD_BYTES_);
  if (length < 1) siacInput_('los bytes de la evidencia');
  if (length > SIAC_WORKSPACE_MAX_UPLOAD_BYTES_) {
    siacFail_('PAYLOAD_TOO_LARGE', 'La evidencia supera el límite de 1 MiB.');
  }
  const bytes = Utilities.base64Decode(encoded);
  if (!Array.isArray(bytes) || bytes.length !== length || Utilities.base64Encode(bytes) !== encoded) {
    siacInput_('los bytes de la evidencia');
  }
  return bytes;
}

function siacWorkspaceEvidenceUpload_(payload, config, context, renew) {
  if (!siacHasOnlyFields_(payload, ['command', 'fileName', 'mimeType', 'base64']) ||
      !siacObject_(payload.command)) siacInput_('la carga');
  const { command, fileName, mimeType, base64 } = payload;
  siacWorkspaceEvidenceResult_(siacEvidenceAdmit_(command, context));
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 ||
      /[/\\:\x00-\x1f\x7f\u2028\u2029]/.test(fileName) || typeof mimeType !== 'string' || mimeType.length > 120) {
    siacInput_('el nombre o tipo de evidencia');
  }
  const bytes = siacWorkspaceEvidenceDecode_(base64);
  let verifiedManifest;
  try {
    verifiedManifest = siacWorkspaceValidateEvidence_(bytes, { fileName, mimeType, maxBytes: SIAC_WORKSPACE_MAX_UPLOAD_BYTES_ });
  } catch (error) {
    if (['EVIDENCE_FORMAT', 'EVIDENCE_TYPE_MISMATCH'].includes(error?.code)) {
      siacFail_('UNSUPPORTED_MEDIA_TYPE', 'El formato no está admitido o no coincide con el tipo declarado.');
    }
    if (['EVIDENCE_SIZE', 'EVIDENCE_BYTES'].includes(error?.code)) siacInput_('los bytes de la evidencia');
    siacWorkspaceEvidenceUnavailable_();
  }
  const prepared = siacWorkspaceEvidenceResult_(siacEvidencePrepare_(command, verifiedManifest, context));
  if (prepared.committed === true) {
    renew();
    return siacWorkspaceProjectKeys_(prepared.receipt, SIAC_WORKSPACE_RECEIPT_KEYS_);
  }
  const { intent } = prepared;
  let stored;
  try {
    const commandFingerprint = siacWorkspaceHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
      siacWorkspaceCanonicalJson_(intent.command), Utilities.Charset.UTF_8));
    stored = siacWorkspaceDriveStore_(config).stage({ storageId: intent.storageId, bytes, verifiedManifest, commandFingerprint });
  } catch (error) {
    if (['EVIDENCE_BUSY', 'BUSY'].includes(error?.code)) siacWorkspaceBusy_();
    if (['EVIDENCE_CONFLICT', 'CONFLICT'].includes(error?.code)) {
      siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
    }
    siacWorkspaceEvidenceUnavailable_();
  }
  const live = renew();
  // A transport or verification failure may occur after the event persisted.
  // Never append again automatically and never infer failure from the exception.
  const commit = siacWorkspaceEvidenceAttempt_(() => siacEvidenceCommit_(intent, stored, live));
  const afterCommit = renew();
  if (!commit.ok) {
    const code = commit.error?.code;
    const denied = code === 'FORBIDDEN' || code === 'NOT_FOUND';
    if (!denied && !['INTERNAL', 'BUSY', 'WRITE_UNCERTAIN', 'COMMIT_UNCERTAIN', 'EVIDENCE_COMMIT_UNCERTAIN',
      'JOURNAL_COMMIT_UNCERTAIN'].includes(code)) return siacWorkspaceEvidenceResult_(commit);
    const key = siacWorkspaceProjectKeys_(intent.command, SIAC_WORKSPACE_STATUS_KEYS_);
    const status = siacWorkspaceEvidenceAttempt_(() => siacEvidenceOperationStatus_(key, afterCommit));
    renew();
    if (!status.ok || status.data?.committed !== true) {
      if (denied) return siacWorkspaceEvidenceResult_(commit);
      siacWorkspaceEvidenceUncertain_();
    }
  }
  // Even a successful provider response cannot authorize the receipt. Replay
  // the normalized command and bytes against the current scope without writing.
  const replayContext = commit.ok ? afterCommit : renew();
  const replay = siacWorkspaceEvidenceAttempt_(() => siacEvidencePrepare_(command, verifiedManifest, replayContext));
  renew();
  if (replay.ok && replay.data?.committed === true) {
    return siacWorkspaceProjectKeys_(replay.data.receipt, SIAC_WORKSPACE_RECEIPT_KEYS_);
  }
  if (['FORBIDDEN', 'NOT_FOUND'].includes(replay.error?.code)) return { committed: true };
  if (replay.error?.code === 'CONFLICT') return siacWorkspaceEvidenceResult_(replay);
  siacWorkspaceEvidenceUncertain_();
}

function siacWorkspaceEvidenceAttempt_(operation) {
  const attempt = siacEnvelope_(operation);
  return attempt.ok ? attempt.data : attempt;
}

function siacWorkspaceEvidenceResult_(result) {
  if (result.ok) return result.data;
  siacFail_(result.error.code, result.error.message);
}

function siacWorkspaceEvidenceStatus_(payload, context) {
  const data = siacWorkspaceEvidenceResult_(siacEvidenceOperationStatus_(payload, context));
  if (data.committed === true) return { committed: true };
  if (data.committed === false && data.expired === true) return { committed: false, expired: true };
  siacWorkspaceEvidenceUncertain_();
}

function siacWorkspaceEvidenceDownload_(payload, config, actor, context, renew) {
  const resolve = live => siacWorkspaceEvidenceResult_(
    siacEvidenceResolve_(payload, siacWorkspaceEvidenceReadContext_(live, payload, actor)));
  const resolved = resolve(context);
  if (!siacWorkspaceDownloadManifest_(resolved)) siacWorkspaceEvidenceUnavailable_();
  let bytes;
  try { bytes = siacWorkspaceDriveStore_(config).read(resolved); } catch (_) {
    // Reauthorize even on a failed read; never reveal a storage error to a user who lost scope.
  }
  const latest = resolve(renew());
  if (!siacWorkspaceDownloadManifest_(latest) ||
      ['evidenceId', 'versionId', 'storageId', 'title', 'mimeType', 'byteLength', 'sha256'].some(key => latest[key] !== resolved[key]) ||
      !Array.isArray(bytes) || bytes.length !== latest.byteLength) siacWorkspaceEvidenceUnavailable_();
  const copy = [];
  for (const byte of bytes) {
    if (!Number.isInteger(byte) || byte < -128 || byte > 255) siacWorkspaceEvidenceUnavailable_();
    copy.push(byte << 24 >> 24);
  }
  if (siacWorkspaceHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, copy)) !== latest.sha256) {
    siacWorkspaceEvidenceUnavailable_();
  }
  const { title, mimeType, byteLength } = latest;
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9_-]+/g, '-')
    .slice(0, 80).replace(/^[-_]+|[-_]+$/g, '');
  const filename = `evidencia${slug ? `-${slug}` : ''}.${SIAC_WORKSPACE_EVIDENCE_EXTENSIONS_.get(mimeType)}`;
  return { filename, mimeType, byteLength, base64: Utilities.base64Encode(copy) };
}

function siacWorkspaceDownloadManifest_(data) {
  return typeof data?.title === 'string' && SIAC_WORKSPACE_EVIDENCE_EXTENSIONS_.has(data.mimeType) &&
    Number.isSafeInteger(data.byteLength) && data.byteLength > 0 && data.byteLength <= SIAC_WORKSPACE_MAX_DOWNLOAD_BYTES_ &&
    typeof data.sha256 === 'string' && /^[0-9a-f]{64}$/.test(data.sha256);
}

function siacWorkspaceEvidenceReconcile_(payload, config, actor, context, renew) {
  siacRequireCoordinator_(actor);
  if (!siacHasOnlyFields_(payload, [])) siacInput_('el diagnóstico');
  let watermark;
  const inventory = siacWorkspaceEvidenceResult_(siacEvidenceInventory_({
    __proto__: context,
    transaction: work => context.transaction((events, append, head) => {
      watermark = siacWorkspaceEvidenceWatermark_(events, head);
      return work(events, append);
    })
  }));
  let result, error, custodyChanged;
  try {
    const store = siacWorkspaceDriveStore_(config);
    const before = store.watermark();
    result = store.reconcile(inventory.items);
    custodyChanged = typeof before !== 'string' || !before || before !== store.watermark();
  } catch (caught) { error = caught; }
  const live = renew();
  const latest = live.transaction((events, append, head) => siacWorkspaceEvidenceWatermark_(events, head));
  if (watermark !== latest || custodyChanged || ['BUSY', 'EVIDENCE_BUSY'].includes(error?.code) ||
      result?.busy === true) siacWorkspaceBusy_();
  if (error || !result) siacWorkspaceEvidenceUnavailable_();
  const counts = {};
  for (const key of ['confirmed', 'missing', 'corrupt', 'orphans', 'staging', 'unexpected']) {
    const value = result[key] ?? (key === 'staging' ? 0 : undefined);
    const count = Array.isArray(value) ? value.length : value;
    if (!Number.isSafeInteger(count) || count < 0) siacWorkspaceEvidenceUnavailable_();
    counts[key] = count;
  }
  for (const key of ['inaccessible', 'duplicates', 'claimIssues']) {
    if (Array.isArray(result[key])) counts[key] = result[key].length;
  }
  return counts;
}

function siacWorkspaceEvidenceWatermark_(events, head) {
  // Ports that expose a verified head avoid hashing the journal a second time.
  const watermark = typeof head === 'string' ? head : head?.watermark;
  if (typeof watermark === 'string' && watermark.length > 0) return watermark;
  return siacWorkspaceHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    siacWorkspaceCanonicalJson_(events), Utilities.Charset.UTF_8));
}

function siacWorkspaceProjectKeys_(object, keys) {
  const result = {};
  for (const key of keys) {
    if (siacOwn_(object, key) && object[key] !== undefined) result[key] = object[key];
  }
  return result;
}

function siacWorkspaceEvidenceUnavailable_() {
  siacFail_('EVIDENCE_UNAVAILABLE', 'No se pudo verificar o acceder a la custodia privada de evidencia.');
}

function siacWorkspaceEvidenceUncertain_() {
  siacFail_('EVIDENCE_COMMIT_UNCERTAIN', 'No se pudo confirmar la carga. Conserve la clave de operación para consultar o reintentar.');
}

function siacWorkspaceBusy_() {
  siacFail_('BUSY', 'El diario o la custodia cambió durante la operación. Vuelva a consultar.');
}
