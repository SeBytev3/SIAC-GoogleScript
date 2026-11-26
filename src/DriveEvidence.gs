const SIAC_DRIVE_EVIDENCE_ID_ = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SIAC_DRIVE_EVIDENCE_MIMES_ = new Set([
  'application/pdf', 'image/png', 'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);
const SIAC_DRIVE_EVIDENCE_MAX_BYTES_ = 8 * 1024 * 1024;

function siacDriveEvidenceUnavailable_() {
  siacFail_('EVIDENCE_UNAVAILABLE', 'La custodia privada de evidencias en Drive no está disponible.');
}

// La entrada real no toma configuración, no recibe un puerto y no adquiere servicios.
function siacDriveEvidenceStore_() {
  const denied = siacDriveEvidenceUnavailable_;
  return Object.freeze({ stage: denied, read: denied, reconcile: denied });
}

function siacIsDriveEvidenceId_(value) {
  return typeof value === 'string' && value.length === 36 && SIAC_DRIVE_EVIDENCE_ID_.test(value);
}

function siacDriveEvidenceManifest_(raw, code = 'EVIDENCE_MANIFEST') {
  const { storageId, sha256, byteLength, mimeType } = raw ?? {};
  if (!siacIsDriveEvidenceId_(storageId) || typeof sha256 !== 'string' ||
      sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > SIAC_DRIVE_EVIDENCE_MAX_BYTES_ ||
      !SIAC_DRIVE_EVIDENCE_MIMES_.has(mimeType)) {
    siacFail_(code, 'El manifiesto de custodia no es válido.');
  }
  return { storageId, sha256, byteLength, mimeType };
}

// Contrato interno, no conectado a rpc ni a Drive. Solo para entradas ya autorizadas
// por el dominio: intención + verificación de servidor, versión resuelta o inventario
// completo. scope está ligado a un almacén privado, sin IDs de objetos de Drive:
// read(clave) -> null (ausencia comprobada) o {manifest, bytes};
// createIfAbsent(manifest, bytes) no sobrescribe y es atómico respecto a la clave;
// listStorageIds() enumera únicamente las claves/entradas de ese almacén.
function siacDriveEvidenceAdapter_(scope, digest) {
  function storeCall(work) {
    try {
      return work();
    } catch (_) {
      siacDriveEvidenceUnavailable_();
    }
  }

  function verifiedBytes(bytes, manifest, code) {
    if (!Array.isArray(bytes) || bytes.length !== manifest.byteLength) {
      siacFail_(code, 'Los bytes no corresponden al manifiesto de custodia.');
    }
    const copy = bytes.slice();
    for (const byte of copy) {
      if (!Number.isInteger(byte) || byte < -128 || byte > 255) {
        siacFail_(code, 'Los bytes de custodia no son válidos.');
      }
    }
    if (digest(copy) !== manifest.sha256) siacFail_(code, 'Los bytes no corresponden al manifiesto de custodia.');
    return copy;
  }

  function inspect(record, expected, mismatchCode) {
    const actual = siacDriveEvidenceManifest_(record?.manifest, 'EVIDENCE_CORRUPT');
    if (actual.storageId !== expected.storageId) siacFail_('EVIDENCE_CORRUPT', 'La clave de custodia no coincide.');
    if (actual.sha256 !== expected.sha256 || actual.byteLength !== expected.byteLength ||
        actual.mimeType !== expected.mimeType) {
      siacFail_(mismatchCode, 'La clave de custodia corresponde a otro manifiesto.');
    }
    return verifiedBytes(record.bytes, expected, 'EVIDENCE_CORRUPT');
  }

  function stage({ storageId, bytes, verifiedManifest, mimeType } = {}) {
    // fileName e indicaciones del cliente no se usan para resolver claves ni se guardan.
    const manifest = siacDriveEvidenceManifest_({ ...verifiedManifest, storageId });
    if (mimeType !== undefined && mimeType !== 'application/octet-stream' && mimeType !== manifest.mimeType) {
      siacFail_('EVIDENCE_MANIFEST', 'El tipo declarado no coincide con el manifiesto verificado.');
    }
    const copy = verifiedBytes(bytes, manifest, 'EVIDENCE_MANIFEST');
    const getRecord = () => storeCall(() => scope.read(storageId));
    let record = getRecord();
    if (record === null) {
      storeCall(() => scope.createIfAbsent({ ...manifest }, copy));
      record = getRecord(); // Verifica también si ganó un escritor concurrente.
      if (record === null) siacDriveEvidenceUnavailable_();
    }
    inspect(record, manifest, 'EVIDENCE_CONFLICT');
    return manifest;
  }

  function read(raw) {
    const manifest = siacDriveEvidenceManifest_(raw);
    const record = storeCall(() => scope.read(manifest.storageId));
    if (record === null) siacFail_('EVIDENCE_MISSING', 'No se encontró la versión en custodia.');
    return inspect(record, manifest, 'EVIDENCE_CORRUPT');
  }

  function reconcile(inventory) {
    if (!Array.isArray(inventory)) siacFail_('EVIDENCE_MANIFEST', 'Se requiere el inventario completo.');
    const expected = new Map();
    for (const raw of inventory) {
      const manifest = siacDriveEvidenceManifest_(raw);
      if (expected.has(manifest.storageId)) siacFail_('EVIDENCE_MANIFEST', 'El inventario contiene claves repetidas.');
      expected.set(manifest.storageId, manifest);
    }
    const listed = storeCall(() => scope.listStorageIds());
    if (!Array.isArray(listed)) siacDriveEvidenceUnavailable_();
    const observed = new Set();
    const report = { confirmed: [], corrupt: [], missing: [], orphans: [], unexpected: 0, atomic: false };
    for (const id of listed) {
      if (!siacIsDriveEvidenceId_(id)) report.unexpected++;
      else {
        if (observed.has(id)) siacDriveEvidenceUnavailable_();
        observed.add(id);
        if (!expected.has(id)) report.orphans.push(id); // No abrir ni eliminar huérfanos.
      }
    }
    for (const [id, manifest] of expected) {
      try {
        read(manifest);
        report.confirmed.push(id);
      } catch (error) {
        if (error.code === 'EVIDENCE_MISSING') report.missing.push(id);
        else if (error.code === 'EVIDENCE_CORRUPT') report.corrupt.push(id);
        else throw error;
      }
    }
    return report;
  }

  return Object.freeze({ stage, read, reconcile });
}
