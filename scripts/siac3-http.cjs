'use strict';

const { createHash, createHmac } = require('node:crypto');
const { createEvidenceStore } = require('./evidence-store.cjs');
const validation = require('./evidence-validation.cjs');

const MEDIA_JSON = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const MAX_METADATA_HEADER = 12 * 1024;
const { MAX_BYTES, MIME_TYPES } = validation;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTENSIONS = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx'
};
const RECONCILE_KEYS = ['confirmed', 'missing', 'corrupt', 'orphans', 'staging', 'unexpected'];
const RECEIPT_KEYS = ['reportId', 'operationId', 'editionId', 'revision', 'state', 'evidenceId', 'versionId'];
const HTTP_STATUS = {
  INVALID_INPUT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  CONFLICT: 409, INVALID_STATE: 409, LIMIT_REACHED: 409, BUSY: 409
};

const failure = (code, message) => ({ ok: false, error: { code, message } });
const badInput = () => failure('INVALID_INPUT', 'Los datos de la solicitud de evidencia no son válidos.');
const unavailable = () => failure('EVIDENCE_UNAVAILABLE', 'No se pudo verificar o acceder a la custodia local.');
const uncertain = () => failure(
  'EVIDENCE_COMMIT_UNCERTAIN', 'No se pudo confirmar el resultado de la carga. Conserve la clave de operación para consultar o reintentar.'
);
const busy = () => failure('BUSY', 'El diario o la custodia cambió durante la reconciliación. Vuelva a consultar.');
const minimal = () => ({ ok: true, data: { committed: true } });
const denied = result => ['NOT_FOUND', 'FORBIDDEN'].includes(result.error?.code);
const project = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));

function storageIdDeriver(secret) {
  return ({ actorEmail, reportId, operationId }) => {
    const email = typeof actorEmail === 'string' ? actorEmail.trim().toLowerCase() : '';
    const report = typeof reportId === 'string' ? reportId.toLowerCase() : '';
    const operation = typeof operationId === 'string' ? operationId.toLowerCase() : '';
    if (!email || !UUID.test(report) || !UUID.test(operation)) throw new Error('Clave de operación inválida.');
    const bytes = createHmac('sha256', secret)
      .update(JSON.stringify(['siac3-storage-1', email, report, operation])).digest().subarray(0, 16);
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}

// The domain has already validated and normalized the command to JSON values.
// Object member order does not affect domain equality; array order is preserved.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const members = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

function parseObject(value) {
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value));
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('JSON inválido.');
  return parsed;
}

function uploadMetadata(header) {
  if (typeof header !== 'string' || !header.length || header.length > MAX_METADATA_HEADER ||
      !/^[A-Za-z0-9_-]+$/.test(header)) throw new Error('Cabecera inválida.');
  const decoded = Buffer.from(header, 'base64url');
  if (decoded.toString('base64url') !== header) throw new Error('Cabecera inválida.');
  const { fileName, ...payload } = parseObject(decoded);
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 ||
      /[/\\:\x00-\x1f\x7f]/.test(fileName)) throw new Error('Nombre inválido.');
  return { fileName, payload };
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    let length = 0;
    let chunks = [];
    function cleanup() {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('close', onClose);
    }
    function onData(chunk) {
      length += chunk.length;
      if (length <= limit) {
        chunks.push(chunk);
        return;
      }
      request.pause();
      chunks = [];
      cleanup();
      reject(failure('PAYLOAD_TOO_LARGE', 'La solicitud excede el tamaño permitido.'));
    }
    function onEnd() {
      cleanup();
      resolve(Buffer.concat(chunks, length));
    }
    function onClose() {
      cleanup();
      reject(failure('INVALID_INPUT', 'La solicitud se cerró antes de recibir los datos.'));
    }
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('close', onClose);
  });
}

function attachment(title, mimeType) {
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9_-]+/g, '-')
    .slice(0, 80).replace(/^[-_]+|[-_]+$/g, '');
  return `attachment; filename="evidencia${slug ? `-${slug}` : ''}.${EXTENSIONS[mimeType]}"`;
}

function validationFailure(error) {
  if (error.code === 'EVIDENCE_BUSY') return busy();
  if (error.code === 'EVIDENCE_CONFLICT') {
    return failure('CONFLICT', 'La clave de operación ya se usó con otros valores.');
  }
  if (error.code === 'EVIDENCE_FORMAT' || error.code === 'EVIDENCE_TYPE_MISMATCH') {
    return failure('UNSUPPORTED_MEDIA_TYPE', 'El tipo declarado no coincide o el formato de evidencia no es admitido.');
  }
  if (error.code === 'EVIDENCE_SIZE') return badInput(); // the transport handles its own upper bound
  return unavailable();
}

function binaryStatus(result) {
  if (result.ok) return 200;
  const code = result.error.code;
  if (code === 'EVIDENCE_UNAVAILABLE' || code === 'EVIDENCE_COMMIT_UNCERTAIN') return 503;
  if (code === 'PAYLOAD_TOO_LARGE') return 413;
  if (code === 'UNSUPPORTED_MEDIA_TYPE') return 415;
  if (code === 'METHOD_NOT_ALLOWED') return 405;
  if (code === 'FORBIDDEN_ORIGIN') return 403;
  return Object.hasOwn(HTTP_STATUS, code) ? HTTP_STATUS[code] : 500;
}

function createEvidenceTransport({ evidence, contextFor, getWatermark, root, checkpoint, defaultActor, sendJson,
  sameOrigin, headers, maxJsonBytes }) {
  let store;
  let inFlight = 0;
  let loadSequence = 0;
  function getStore() {
    store ??= createEvidenceStore({ root, checkpoint, windowsCreate: true }).catch(error => {
      store = undefined;
      throw error;
    });
    return store;
  }

  function status(payload, context) {
    const result = evidence.status(payload, context);
    if (!result.ok) return result;
    if (result.data?.committed === true) return minimal();
    if (result.data?.committed === false && result.data.expired === true) {
      return { ok: true, data: { committed: false, expired: true } };
    }
    return unavailable();
  }

  async function reconcile(payload, context) {
    if (!payload || Array.isArray(payload) || typeof payload !== 'object' || Object.keys(payload).length) return badInput();
    // Authenticate before revealing whether another user is uploading.
    const inventory = evidence.inventory(context);
    if (!inventory.ok) return inventory;
    if (inFlight) return busy();
    try {
      const started = loadSequence;
      const watermark = getWatermark();
      const report = await (await getStore()).reconcile(inventory.data.items);
      if (inFlight || started !== loadSequence || watermark !== getWatermark()) return busy();
      return { ok: true, data: Object.fromEntries(RECONCILE_KEYS.map(key => [key, report[key].length])) };
    } catch {
      return unavailable();
    }
  }

  function completionAfterFailure(result, key, payload, verified, context) {
    if (result.error?.code !== 'INTERNAL' && !denied(result)) return result;
    const receipt = status(key, context);
    if (receipt.data?.committed !== true) return result.error.code === 'INTERNAL' ? uncertain() : result;
    // The minimal acknowledgement is not itself a proof that the supplied
    // command and bytes match. Replay for a full receipt only under live access.
    const replay = evidence.prepare(payload, verified, context);
    if (replay.ok && replay.data.committed) {
      return { ok: true, data: project(replay.data.receipt, RECEIPT_KEYS) };
    }
    if (denied(replay)) return receipt;
    return replay.ok || replay.error.code === 'INTERNAL' ? uncertain() : replay;
  }

  async function upload(request, response, context, expectContinue) {
    const mimeType = request.headers['content-type']?.toLowerCase();
    if ((mimeType !== 'application/octet-stream' && !MIME_TYPES.has(mimeType)) ||
        ![undefined, 'identity'].includes(request.headers['content-encoding'])) {
      return failure('UNSUPPORTED_MEDIA_TYPE', 'Envíe bytes sin codificación con un Content-Type admitido.');
    }
    if (Number(request.headers['content-length']) > MAX_BYTES) {
      return failure('PAYLOAD_TOO_LARGE', 'La evidencia supera el límite de 8 MiB.');
    }
    let metadata;
    try {
      metadata = uploadMetadata(request.headers['x-siac-evidence']);
    } catch {
      return badInput();
    }
    const { payload, fileName } = metadata;
    const key = project(payload, ['reportId', 'operationId']);
    const admission = evidence.admit(payload, context);
    if (!admission.ok) {
      if (denied(admission) && status(key, context).data?.committed === true) return minimal();
      return admission;
    }
    inFlight++;
    loadSequence++;
    try {
      const bytesPending = readBody(request, MAX_BYTES);
      if (expectContinue) response.writeContinue();
      const bytes = await bytesPending;
      let verified;
      try {
        verified = await validation.validateEvidenceAsync(bytes, { fileName, mimeType });
      } catch (error) {
        return validationFailure(error);
      }
      const prepared = evidence.prepare(payload, verified, context);
      if (!prepared.ok) {
        if (denied(prepared) && status(key, context).data?.committed === true) return minimal();
        return prepared;
      }
      if (prepared.data.committed) return { ok: true, data: project(prepared.data.receipt, RECEIPT_KEYS) };
      const { intent } = prepared.data;
      const storageId = context.deriveEvidenceStorageId({
        actorEmail: intent.actorEmail, reportId: intent.command.reportId, operationId: intent.command.operationId
      });
      let stored;
      try {
        const commandFingerprint = createHash('sha256').update(canonicalJson(intent.command)).digest('hex');
        stored = await (await getStore()).stage({
          storageId, bytes, fileName, mimeType, verifiedManifest: verified, commandFingerprint
        });
      } catch (error) {
        return validationFailure(error);
      }
      const result = evidence.commit(intent, stored, context);
      return result.ok ? { ok: true, data: project(result.data, RECEIPT_KEYS) } :
        completionAfterFailure(result, key, payload, verified, context);
    } finally {
      inFlight--;
    }
  }

  async function download(request, response, context, expectContinue) {
    if (!MEDIA_JSON.test(request.headers['content-type'] ?? '') ||
        ![undefined, 'identity'].includes(request.headers['content-encoding'])) {
      return failure('UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type application/json sin codificación adicional.');
    }
    if (Number(request.headers['content-length']) > maxJsonBytes) {
      return failure('PAYLOAD_TOO_LARGE', 'La solicitud excede el tamaño permitido.');
    }
    const body = readBody(request, maxJsonBytes);
    if (expectContinue) response.writeContinue();
    const raw = await body;
    let payload;
    try {
      payload = parseObject(raw);
    } catch {
      return badInput();
    }
    const resolved = evidence.resolve(payload, context);
    if (!resolved.ok) return resolved;
    let bytes;
    try {
      bytes = await (await getStore()).read(resolved.data);
    } catch {
      // Re-authorize even if reading fails before exposing a custody error.
    }
    const latest = evidence.resolve(payload, context);
    if (!latest.ok) return latest;
    const { mimeType, title } = latest.data;
    const manifest = ['storageId', 'sha256', 'byteLength', 'mimeType'];
    if (!bytes || !Object.hasOwn(EXTENSIONS, mimeType) ||
        manifest.some(key => latest.data[key] !== resolved.data[key])) return unavailable();
    if (!response.destroyed) {
      response.writeHead(200, {
        ...headers, 'Content-Type': mimeType, 'Content-Length': bytes.length, 'Content-Disposition': attachment(title, mimeType)
      });
      response.end(bytes);
    }
    return null;
  }

  async function handle(request, response, expectContinue) {
    let result;
    const extra = {};
    // Prevent late stream errors (e.g. a disconnect) from surfacing as unhandled.
    request.on('error', () => response.destroy());
    if (request.method !== 'POST') {
      result = failure('METHOD_NOT_ALLOWED', 'Use POST en esta ruta.');
      extra.Allow = 'POST';
    } else if (!sameOrigin(request)) {
      result = failure('FORBIDDEN_ORIGIN', 'La demo solo acepta solicitudes desde su mismo origen local.');
    } else {
      try {
        const context = contextFor(request.headers['x-siac-demo-actor'] ?? defaultActor);
        result = await (request.url === '/api/evidence/upload'
          ? upload(request, response, context, expectContinue)
          : download(request, response, context, expectContinue));
      } catch (error) {
        result = error?.error?.code === 'PAYLOAD_TOO_LARGE' ? error : unavailable();
      }
    }
    if (result && !response.destroyed) {
      if (!request.readableEnded) extra.Connection = 'close';
      sendJson(response, binaryStatus(result), result, extra);
    }
  }

  return { handle, reconcile, status };
}

module.exports = { createEvidenceTransport, storageIdDeriver };
