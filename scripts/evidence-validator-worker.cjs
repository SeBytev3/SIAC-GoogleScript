'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { validateEvidence } = require('./evidence-validation.cjs');

try {
  const { bytes, options } = workerData;
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  parentPort.postMessage({ manifest: validateEvidence(buffer, options) });
} catch (error) {
  if (!['EVIDENCE_FORMAT', 'EVIDENCE_TYPE_MISMATCH', 'EVIDENCE_SIZE'].includes(error.code)) throw error;
  parentPort.postMessage({ error: { code: error.code, message: error.message } });
}
