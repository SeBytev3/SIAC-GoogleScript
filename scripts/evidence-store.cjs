'use strict';

const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  validateEvidence, validateEvidenceAsync, isIssuedManifest, matchesKnownSignature,
  digest, checkBytes, checkHints, checkLimit, evidenceError, MAX_BYTES, MIME_TYPES
} = require('./evidence-validation.cjs');
const { verifyWindowsEvidenceRoot } = require('./evidence-windows-acl.cjs');

const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const ID = new RegExp(`^${UUID}$`);
const RECORD = new RegExp(`^(${UUID})\\.(blob|claim)$`);
const PART = new RegExp(`^${UUID}\\.(blob|claim)\\.${UUID}\\.part$`);
const MAX_CLAIM_BYTES = 512;
const SHA256 = /^[a-f0-9]{64}$/;
const POSIX = process.platform !== 'win32';
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_STAGES = 4;
let activeStages = 0;

function fail(code, message) {
  throw evidenceError(`EVIDENCE_${code}`, message);
}

function checkId(storageId) {
  if (typeof storageId !== 'string' || !ID.test(storageId)) {
    fail('STORAGE_ID', 'Se requiere un UUID v4 canónico de custodia.');
  }
  return storageId;
}

function checkManifest(raw) {
  if (!raw || typeof raw !== 'object' ||
      typeof raw.sha256 !== 'string' || !SHA256.test(raw.sha256) ||
      !Number.isSafeInteger(raw.byteLength) || raw.byteLength < 1 || raw.byteLength > MAX_BYTES ||
      !MIME_TYPES.has(raw.mimeType)) fail('MANIFEST', 'El manifiesto de custodia es inválido.');
  const { sha256, byteLength, mimeType } = raw;
  return { storageId: checkId(raw.storageId), sha256, byteLength, mimeType };
}

function sameManifest(a, b) {
  return a.storageId === b.storageId && a.sha256 === b.sha256 && a.byteLength === b.byteLength && a.mimeType === b.mimeType;
}

function claimFor(manifest, commandFingerprint) {
  return commandFingerprint === undefined ? manifest : { ...manifest, commandFingerprint };
}

function validFingerprint(value) {
  return value === undefined || (typeof value === 'string' && SHA256.test(value));
}

function within(base, child) {
  const relative = path.relative(base, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function privateOwner(stat) {
  return !POSIX || ((stat.mode & 0o077) === 0 && stat.uid === process.getuid());
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function lstatMaybe(file) {
  try {
    return await fs.lstat(file, { bigint: false });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function openRoot(configured, windowsCreate) {
  if (typeof configured !== 'string' || !path.isAbsolute(configured)) {
    fail('CONFIG', 'Configure una ruta absoluta, privada y externa al proyecto.');
  }
  const target = path.resolve(configured);
  const project = await fs.realpath(path.resolve(__dirname, '..'));
  if (within(project, target) || within(target, project)) {
    fail('CONFIG', 'La custodia no puede contener el proyecto ni ubicarse dentro de él.');
  }
  // Deployment controls the existing parent and all ancestors. Resolve them once;
  // never use input file names or follow a symlink/junction at the root itself.
  const root = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
  if (within(project, root) || within(root, project)) {
    fail('CONFIG', 'La custodia no puede contener el proyecto ni ubicarse dentro de él.');
  }
  let before;
  if (POSIX) {
    try {
      await fs.mkdir(root, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } else {
    before = await lstatMaybe(root);
    if (before && (!before.isDirectory() || path.relative(root, await fs.realpath(root)) !== '')) {
      fail('CONFIG', 'La raíz de custodia debe ser un directorio canónico y privado.');
    }
    if (!before && !windowsCreate) fail('ACL', 'Se requiere una raíz Windows privada preexistente.');
    await verifyWindowsEvidenceRoot(root, { create: !before && windowsCreate });
  }
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || !privateOwner(stat) || path.relative(root, await fs.realpath(root)) !== '') {
    fail('CONFIG', 'La raíz de custodia debe ser un directorio canónico y privado.');
  }
  if (before && !sameFile(before, stat)) fail('ACL', 'La raíz cambió durante la verificación de ACL.');
  await syncDirectory(path.dirname(root));
  return { root, stat };
}

async function syncDirectory(directory) {
  // Windows Node cannot portably open/fsync a directory. Blob and claim files
  // are still fsynced and published atomically on a hard-link-capable volume.
  if (!POSIX) return;
  const handle = await fs.open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function privateRead(file, limit, expectedSize) {
  const stat = await lstatMaybe(file);
  if (!stat) return null;
  const acceptable = value => value.isFile() && privateOwner(value) &&
    value.size >= 1 && value.size <= limit && (expectedSize === undefined || value.size === expectedSize);
  if (!acceptable(stat)) fail('CORRUPT', 'El objeto de custodia no es un archivo privado del tamaño esperado.');
  let handle;
  try {
    handle = await fs.open(file, READ_FLAGS);
  } catch (error) {
    if (error.code === 'ELOOP') fail('CORRUPT', 'El objeto de custodia no se puede resolver como archivo regular.');
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (!sameFile(stat, opened) || !acceptable(opened) || opened.size !== stat.size) {
      fail('CORRUPT', 'El objeto de custodia cambió al abrirse.');
    }
    const bytes = Buffer.alloc(opened.size + 1);
    let cursor = 0;
    while (cursor < bytes.length) {
      const { bytesRead } = await handle.read(bytes, cursor, bytes.length - cursor, cursor);
      if (bytesRead === 0) break;
      cursor += bytesRead;
    }
    if (cursor !== opened.size) fail('CORRUPT', 'El objeto de custodia cambió durante la lectura.');
    return bytes.subarray(0, cursor);
  } finally {
    await handle.close();
  }
}

// Internal API only. Authorization and the stable UUID reservation by operation
// are caller responsibilities; neither bytes nor paths are exposed by reconciliation.
async function createEvidenceStore({ root: configured, maxBytes = MAX_BYTES, checkpoint, windowsCreate = false } = {}) {
  checkLimit(maxBytes);
  if (checkpoint !== undefined && typeof checkpoint !== 'function') fail('CONFIG', 'Punto de fallo inválido.');
  if (typeof windowsCreate !== 'boolean') fail('CONFIG', 'La opción de provisión de Windows debe ser booleana.');
  const { root, stat: original } = await openRoot(configured, windowsCreate);
  const fileFor = (id, kind) => path.join(root, `${id}.${kind}`);

  async function assertRoot() {
    const current = await lstatMaybe(root);
    if (!current?.isDirectory() || !privateOwner(current) || !sameFile(original, current) ||
        path.relative(root, await fs.realpath(root)) !== '') {
      fail('CONFIG', 'La raíz de custodia no está disponible o cambió.');
    }
  }

  async function loadClaim(id) {
    const raw = await privateRead(fileFor(id, 'claim'), MAX_CLAIM_BYTES);
    if (!raw) return null;
    try {
      const stored = JSON.parse(raw.toString('utf8'));
      const manifest = checkManifest(stored);
      if (manifest.storageId === id && validFingerprint(stored.commandFingerprint)) {
        const claim = claimFor(manifest, stored.commandFingerprint);
        if (raw.equals(Buffer.from(JSON.stringify(claim)))) return claim;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['EVIDENCE_MANIFEST', 'EVIDENCE_STORAGE_ID'].includes(error.code)) throw error;
    }
    fail('CORRUPT', 'La reserva de custodia es inválida.');
  }

  async function loadBlob(manifest) {
    const bytes = await privateRead(fileFor(manifest.storageId, 'blob'), MAX_BYTES, manifest.byteLength);
    if (!bytes) fail('MISSING', 'No existe el archivo de custodia.');
    if (digest(bytes) !== manifest.sha256) fail('CORRUPT', 'El archivo no coincide con su digest.');
    if (!matchesKnownSignature(bytes, manifest.mimeType)) fail('CORRUPT', 'El archivo no coincide con el tipo verificado.');
    return bytes;
  }

  async function publish(id, kind, bytes) {
    const destination = fileFor(id, kind);
    const temporary = `${destination}.${randomUUID()}.part`;
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      if (checkpoint && kind === 'blob') {
        const midpoint = Math.floor(bytes.length / 2);
        await handle.writeFile(bytes.subarray(0, midpoint));
        await checkpoint('blob-partial', { storageId: id });
        await handle.writeFile(bytes.subarray(midpoint));
      } else {
        await handle.writeFile(bytes);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertRoot();
    try {
      // link is atomic and exclusive; rename would overwrite on POSIX.
      await fs.link(temporary, destination);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // This candidate is ours and never became authoritative. A restart does
      // not inspect/delete it as part of ordinary retries.
      await fs.unlink(temporary);
      return false;
    }
    await syncDirectory(root);
    if (checkpoint) await checkpoint(`${kind}-published`, { storageId: id });
    // Drop only this call's temporary alias; leave failed/torn writers alone.
    await fs.unlink(temporary);
    return true;
  }

  async function checkExistingBlob(manifest) {
    try {
      await loadBlob(manifest);
    } catch (error) {
      if (error.code === 'EVIDENCE_MISSING') return false;
      throw error;
    }
    await syncDirectory(root); // also durably acknowledge a concurrent winner's link
    return true;
  }

  async function findClaim(id) {
    const claim = await loadClaim(id);
    if (claim) return claim;
    let blobArtifact = await lstatMaybe(fileFor(id, 'blob'));
    if (!blobArtifact) {
      const prefix = `${id}.blob.`;
      blobArtifact = (await fs.readdir(root)).some(name => name.startsWith(prefix) && PART.test(name));
    }
    if (!blobArtifact) return null;
    // A concurrent writer can publish after our first missing-claim probe.
    const winner = await loadClaim(id);
    if (!winner) fail('CORRUPT', 'Hay bytes de custodia sin una reserva válida.');
    return winner;
  }

  async function stage({ storageId, bytes, fileName, mimeType, verifiedManifest, commandFingerprint }) {
    checkId(storageId);
    if (!validFingerprint(commandFingerprint)) fail('MANIFEST', 'La huella del comando de custodia es inválida.');
    checkBytes(bytes, maxBytes);
    if (activeStages >= MAX_STAGES) fail('BUSY', 'El almacén de evidencias está ocupado.');
    activeStages++;
    try {
      const copy = Buffer.from(bytes); // stable across awaits even if the caller reuses its buffer
      await assertRoot();
      let claim = await findClaim(storageId);
      if (verifiedManifest !== undefined && (!isIssuedManifest(verifiedManifest) ||
          verifiedManifest.byteLength !== copy.length || verifiedManifest.sha256 !== digest(copy))) {
        fail('MANIFEST', 'La verificación de servidor no corresponde a los bytes.');
      }
      let manifest;
      if (claim) {
        // A legacy byte-only claim cannot authorize a normalized command.
        // An exact retry may reuse the prior bytes validation.
        if (claim.commandFingerprint !== commandFingerprint || claim.byteLength !== copy.length ||
            claim.sha256 !== (verifiedManifest?.sha256 ?? digest(copy))) {
          fail('CONFLICT', 'La clave de custodia ya corresponde a otro comando o contenido.');
        }
        if ((verifiedManifest && verifiedManifest.mimeType !== claim.mimeType) || !matchesKnownSignature(copy, claim.mimeType)) {
          fail('CORRUPT', 'La reserva no coincide con el tipo verificado.');
        }
        checkHints(fileName, mimeType, claim.mimeType);
        manifest = checkManifest(claim);
      } else {
        const validated = verifiedManifest ?? await validateEvidenceAsync(copy, { fileName, mimeType, maxBytes });
        checkHints(fileName, mimeType, validated.mimeType);
        manifest = { storageId, ...validated };
      }

      if (!claim) {
        const candidate = claimFor(manifest, commandFingerprint);
        claim = await publish(storageId, 'claim', Buffer.from(JSON.stringify(candidate))) ? candidate : await loadClaim(storageId);
      }
      if (!claim) fail('CORRUPT', 'La reserva de custodia desapareció durante la escritura.');
      if (claim.commandFingerprint !== commandFingerprint || !sameManifest(claim, manifest)) {
        fail('CONFLICT', 'La clave de custodia ya corresponde a otro comando o contenido.');
      }
      if (await checkExistingBlob(manifest)) return manifest;
      // Ensure a competing writer's reservation is durable before publishing bytes.
      await syncDirectory(root);
      if (!await publish(storageId, 'blob', copy)) await loadBlob(manifest);
      await syncDirectory(root);
      return manifest;
    } finally {
      activeStages--;
    }
  }

  async function read(raw) {
    const manifest = checkManifest(raw);
    await assertRoot();
    return loadBlob(manifest);
  }

  async function reconcile(inventory) {
    if (!Array.isArray(inventory)) fail('MANIFEST', 'Se requiere el inventario autoritativo completo.');
    const manifests = new Map();
    for (const raw of inventory) {
      const manifest = checkManifest(raw);
      if (manifests.has(manifest.storageId)) fail('MANIFEST', 'El inventario contiene claves repetidas.');
      manifests.set(manifest.storageId, manifest);
    }
    await assertRoot();
    // The supplied journal head and filesystem observations are not one
    // snapshot. A part or orphan may be in flight: never act on this report.
    const report = { confirmed: [], missing: [], corrupt: [], orphans: [], staging: [], unexpected: [],
      claimIssues: [], atomic: false };
    const names = (await fs.readdir(root)).sort();
    const listed = new Set(names);
    for (const [id, manifest] of [...manifests].sort(([a], [b]) => a.localeCompare(b))) {
      try {
        const claim = await loadClaim(id);
        if (!claim || !sameManifest(claim, manifest)) {
          report.claimIssues.push({ storageId: id, status: claim ? 'mismatch' : 'missing' });
        }
      } catch (error) {
        if (error.code !== 'EVIDENCE_CORRUPT') throw error;
        report.claimIssues.push({ storageId: id, status: 'corrupt' });
      }
      try {
        await loadBlob(manifest);
        report.confirmed.push(id);
      } catch (error) {
        if (error.code === 'EVIDENCE_MISSING') report.missing.push(id);
        else if (error.code === 'EVIDENCE_CORRUPT') report.corrupt.push(id);
        else throw error;
      }
    }
    for (const name of names) {
      const record = RECORD.exec(name);
      if (PART.test(name)) report.staging.push(name);
      else if (!record) report.unexpected.push(name);
      else if (record[2] === 'claim') {
        if (!listed.has(`${record[1]}.blob`)) report.staging.push(name);
      } else if (!manifests.has(record[1])) {
        const storageId = record[1];
        let status = 'unverified';
        try {
          const claim = await loadClaim(storageId);
          if (claim) {
            await loadBlob(claim);
            status = 'intact';
          } else if (!await privateRead(fileFor(storageId, 'blob'), MAX_BYTES)) status = 'corrupt';
        } catch (error) {
          if (!['EVIDENCE_CORRUPT', 'EVIDENCE_MISSING'].includes(error.code)) throw error;
          status = 'corrupt';
        }
        report.orphans.push({ storageId, status });
      }
    }
    return report;
  }
  return Object.freeze({ stage, read, reconcile });
}

module.exports = { createEvidenceStore, validateEvidence, validateEvidenceAsync, MAX_BYTES };
