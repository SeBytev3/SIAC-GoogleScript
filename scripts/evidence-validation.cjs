'use strict';

const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { TextDecoder } = require('node:util');
const workers = require('node:worker_threads');
const { inflateRawSync } = require('node:zlib');

const MAX_BYTES = 8 * 1024 * 1024;
const PDF = 'application/pdf';
const PNG = 'image/png';
const JPEG = 'image/jpeg';
const OFFICE = 'application/vnd.openxmlformats-officedocument.';
const DOCX = `${OFFICE}wordprocessingml.document`;
const XLSX = `${OFFICE}spreadsheetml.sheet`;
const MIME_TYPES = new Set([PDF, PNG, JPEG, DOCX, XLSX]);
const EXTENSIONS = new Map(Object.entries({ pdf: PDF, png: PNG, jpg: JPEG, jpeg: JPEG, docx: DOCX, xlsx: XLSX }));
const MAX_WORKERS = 2;
const MAX_WORK_MS = 5000;
const issued = new WeakSet();
let activeWorkers = 0;

function evidenceError(code, message) {
  return Object.assign(new Error(message), { code });
}

function requireFormat(condition) {
  if (!condition) throw evidenceError('EVIDENCE_FORMAT', 'Formato de evidencia inválido o no admitido.');
}

function checkLimit(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES) {
    throw evidenceError('EVIDENCE_CONFIG', 'El límite de carga debe estar entre 1 byte y 8 MiB.');
  }
  return maxBytes;
}

function checkBytes(bytes, maxBytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > maxBytes) {
    throw evidenceError('EVIDENCE_SIZE', 'Se requiere un Buffer no vacío dentro del límite de carga.');
  }
}

function wrongHint() {
  throw evidenceError('EVIDENCE_TYPE_MISMATCH', 'Los indicios de tipo no concuerdan con los bytes.');
}

function checkHintShape(fileName, mimeType) {
  if ((fileName !== undefined &&
       (typeof fileName !== 'string' || fileName.length > 255 || /[/\\:\x00-\x1f\x7f]/.test(fileName))) ||
      (mimeType !== undefined && (typeof mimeType !== 'string' || mimeType.length > 127))) wrongHint();
}

function checkHints(fileName, mimeType, detected) {
  checkHintShape(fileName, mimeType);
  const hint = mimeType?.trim().toLowerCase();
  const extension = fileName && /\.([^.]*)$/.exec(fileName);
  if ((hint && hint !== 'application/octet-stream' && hint !== detected) ||
      (extension && EXTENSIONS.get(extension[1].toLowerCase()) !== detected)) wrongHint();
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validateEvidence(bytes, { fileName, mimeType, maxBytes = MAX_BYTES } = {}) {
  checkBytes(bytes, checkLimit(maxBytes));
  const detected = sniff(bytes);
  checkHints(fileName, mimeType, detected);
  return { sha256: digest(bytes), byteLength: bytes.length, mimeType: detected };
}

async function validateEvidenceAsync(bytes, { fileName, mimeType, maxBytes = MAX_BYTES } = {}) {
  checkBytes(bytes, checkLimit(maxBytes));
  checkHintShape(fileName, mimeType);
  if (activeWorkers >= MAX_WORKERS) throw evidenceError('EVIDENCE_BUSY', 'El validador de evidencias está ocupado.');
  // Own and transfer the buffer, never detach the caller's memory or clone a
  // full pooled backing Buffer. No unbounded queue behind the active workers.
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  let worker;
  try {
    worker = new workers.Worker(join(__dirname, 'evidence-validator-worker.cjs'), {
      workerData: { bytes: copy, options: { fileName, mimeType, maxBytes } },
      transferList: [copy.buffer],
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 }
    });
  } catch {
    throw evidenceError('EVIDENCE_VALIDATOR', 'No se pudo iniciar la validación aislada.');
  }
  activeWorkers++;
  return new Promise((resolve, reject) => {
    let reply, failure;
    const timer = setTimeout(() => {
      failure = evidenceError('EVIDENCE_TIMEOUT', 'La validación superó su tiempo de trabajo.');
      reject(failure);
      void worker.terminate().catch(() => {});
    }, MAX_WORK_MS);
    worker.once('message', message => { reply = message; });
    worker.once('error', () => {
      failure ??= evidenceError('EVIDENCE_VALIDATOR', 'No se completó la validación aislada.');
    });
    worker.once('exit', code => {
      clearTimeout(timer);
      activeWorkers--;
      if (failure) return reject(failure);
      if (code !== 0 || !reply) return reject(evidenceError('EVIDENCE_VALIDATOR', 'No se completó la validación aislada.'));
      if (reply.error) return reject(evidenceError(reply.error.code, reply.error.message));
      const manifest = Object.freeze(reply.manifest);
      issued.add(manifest);
      resolve(manifest);
    });
  });
}

function isIssuedManifest(manifest) {
  return issued.has(manifest);
}

// Stable family check for previously admitted bytes; never runs today's parser.
// For OOXML, the authoritative manifest distinguishes the two ZIP subtypes.
function matchesKnownSignature(bytes, mimeType) {
  switch (mimeType) {
    case PDF: return bytes.toString('latin1', 0, 5) === '%PDF-';
    case PNG: return bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE);
    case JPEG: return bytes[0] === 0xff && bytes[1] === 0xd8;
    case DOCX:
    case XLSX: return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
    default: return false;
  }
}

function sniff(bytes) {
  if (matchesKnownSignature(bytes, PDF)) return inspectPdf(bytes);
  if (matchesKnownSignature(bytes, PNG)) return inspectPng(bytes);
  if (matchesKnownSignature(bytes, JPEG)) return inspectJpeg(bytes);
  if (matchesKnownSignature(bytes, DOCX)) return inspectOffice(bytes);
  requireFormat(false);
}

function inspectPdf(bytes) {
  const prefix = bytes.toString('latin1', 0, 16);
  requireFormat(/^%PDF-(1\.[0-7]|2\.0)(?:\r\n|\r|\n)/.test(prefix));
  const tailStart = Math.max(0, bytes.length - 1024);
  const tail = bytes.toString('latin1', tailStart);
  const end = /(?:\r\n|\r|\n)startxref[ \t]*(?:\r\n|\r|\n)[ \t]*(\d{1,10})[ \t]*(?:\r\n|\r|\n)%%EOF[ \t\r\n]*$/.exec(tail);
  requireFormat(end && +end[1] >= 9 && +end[1] < tailStart + end.index);
  const finalXref = bytes.toString('latin1', +end[1], tailStart + end.index + 1);
  if (/^xref[\x00\t\n\f\r ]/.test(finalXref)) inspectPdfTable(finalXref, bytes.length);
  else inspectPdfStream(finalXref);
  return PDF;
}

function pdfAt(re, text, offset) {
  re.lastIndex = offset;
  return re.exec(text);
}

function pdfSkip(text, offset) {
  return offset + pdfAt(/(?:[\x00\t\n\f\r ]+|%[^\r\n]*)*/y, text, offset)[0].length;
}

function hasPdfInt(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

// Only the final cross-reference section is recognized, not the PDF object graph.
function inspectPdfTable(text, fileLength) {
  const row = /(\d{10}) (\d{5}) ([fn])[ \t]*(?:\r\n|\r|\n)/y;
  const subsection = /(\d{1,10})[ \t]+(\d{1,10})[ \t]*(?:\r\n|\r|\n)/y;
  const seen = new Set();
  let maxIndex = 0;
  let cursor = pdfSkip(text, 4);
  while (!text.startsWith('trailer', cursor)) {
    const range = pdfAt(subsection, text, cursor);
    requireFormat(range && +range[2] > 0 && seen.size + +range[2] <= 65536);
    cursor += range[0].length;
    const first = +range[1], limit = first + +range[2];
    maxIndex = Math.max(maxIndex, limit);
    for (let entry = first; entry < limit; entry++) {
      const item = pdfAt(row, text, cursor);
      requireFormat(item && !seen.has(entry) && +item[2] <= 65535 &&
        (item[3] === 'f' || hasPdfInt(+item[1], 9, fileLength - 1)));
      seen.add(entry);
      cursor += item[0].length;
    }
    cursor = pdfSkip(text, cursor);
  }
  const { fields, end } = pdfDictionary(text, pdfSkip(text, cursor + 7));
  requireFormat(seen.size > 0 && hasPdfInt(fields.get('/Size'), maxIndex) && pdfSkip(text, end) === text.length);
}

function inspectPdfStream(text) {
  const object = /^\d{1,10}[ \t]+\d{1,5}[ \t]+obj(?=[\x00\t\n\f\r <])/.exec(text);
  requireFormat(object);
  const { fields, end } = pdfDictionary(text, pdfSkip(text, object[0].length));
  const length = fields.get('/Length');
  const widths = fields.get('/W');
  requireFormat(fields.get('/Type') === '/XRef' && hasPdfInt(fields.get('/Size'), 1) &&
    Array.isArray(widths) && widths.length === 3 && widths.every(width => hasPdfInt(width, 0, 8)) &&
    widths.some(Boolean) && hasPdfInt(length, 1, text.length - end));
  const start = pdfAt(/stream[ \t]*(?:\r\n|\r|\n)/y, text, pdfSkip(text, end));
  requireFormat(start);
  const bodyEnd = start.index + start[0].length + length;
  const close = pdfAt(/(?:\r\n|\r|\n)?endstream(?=[\x00\t\n\f\r %])/y, text, bodyEnd);
  requireFormat(close);
  const endObj = pdfAt(/endobj(?=$|[\x00\t\n\f\r %])/y, text, pdfSkip(text, bodyEnd + close[0].length));
  requireFormat(endObj && pdfSkip(text, endObj.index + endObj[0].length) === text.length);
}

function pdfDictionary(source, begin) {
  const text = source.slice(begin, begin + 65536);
  const lexical = /<<|>>|[\[\](<]|\/[^\x00\t\n\f\r ()<>\[\]{}/%]+|[^\x00\t\n\f\r ()<>\[\]{}/%]+/y;
  let cursor = 0, tokens = 0;
  function token() {
    requireFormat(++tokens <= 4096);
    cursor = pdfSkip(text, cursor);
    const next = pdfAt(lexical, text, cursor);
    requireFormat(next);
    cursor += next[0].length;
    if (next[0].startsWith('/')) {
      requireFormat(!/#(?![a-fA-F0-9]{2})/.test(next[0]));
      return next[0].replace(/#([a-fA-F0-9]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    return next[0];
  }
  function dictionary(depth) {
    const fields = new Map();
    for (let key = token(); key !== '>>'; key = token()) {
      requireFormat(key.startsWith('/') && !fields.has(key));
      fields.set(key, value(token(), depth + 1));
    }
    return fields;
  }
  function value(first, depth) {
    requireFormat(depth <= 24);
    if (first === '<<') return dictionary(depth);
    if (first === '[') {
      const entries = [];
      for (let item = token(); item !== ']'; item = token()) entries.push(value(item, depth + 1));
      return entries;
    }
    if (first === '(') {
      let balance = 1;
      while (cursor < text.length && balance) {
        const char = text[cursor++];
        if (char === '\\') cursor++;
        else if (char === '(') requireFormat(++balance <= 24);
        else if (char === ')') balance--;
      }
      requireFormat(balance === 0);
      return null;
    }
    if (first === '<') {
      const hex = pdfAt(/[0-9a-fA-F\x00\t\n\f\r ]*>/y, text, cursor);
      requireFormat(hex);
      cursor += hex[0].length;
      return null;
    }
    if (/^[+-]?\d{1,15}$/.test(first)) {
      const reference = pdfAt(/[\x00\t\n\f\r ]+\d{1,5}[\x00\t\n\f\r ]+R(?=$|[\x00\t\n\f\r /<>\[\]()%])/y, text, cursor);
      if (!reference) return Number(first);
      cursor += reference[0].length;
      return null;
    }
    requireFormat(first.startsWith('/') || /^(?:true|false|null|[+-]?(?:\d+\.\d*|\.\d+))$/.test(first));
    return first;
  }
  requireFormat(token() === '<<');
  const fields = dictionary(0);
  return { fields, end: begin + cursor };
}

// Used by both containers; portable across the supported Node 22 releases.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function checkDimensions(width, height) {
  requireFormat(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 40_000_000);
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_DEPTHS = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);

function inspectPng(bytes) {
  let offset = 8;
  let color, depth, palette = false, dataBytes = 0, sawData = false, dataEnded = false;
  for (let chunks = 0; chunks < 4096 && offset + 12 <= bytes.length; chunks++) {
    const size = bytes.readUInt32BE(offset);
    const data = offset + 8;
    const end = data + size;
    requireFormat(end + 4 <= bytes.length && crc32(bytes.subarray(offset + 4, end)) === bytes.readUInt32BE(end));
    const name = bytes.toString('latin1', offset + 4, data);
    requireFormat(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name));
    if (chunks === 0) {
      requireFormat(name === 'IHDR' && size === 13);
      checkDimensions(bytes.readUInt32BE(data), bytes.readUInt32BE(data + 4));
      depth = bytes[data + 8];
      color = bytes[data + 9];
      requireFormat(PNG_DEPTHS.get(color)?.includes(depth) && bytes[data + 10] === 0 &&
        bytes[data + 11] === 0 && bytes[data + 12] <= 1);
    } else if (name === 'PLTE') {
      requireFormat(!palette && !sawData && size > 0 && size % 3 === 0 &&
        size <= 768 && color !== 0 && color !== 4 && (color !== 3 || size / 3 <= 2 ** depth));
      palette = true;
    } else if (name === 'IDAT') {
      requireFormat(!dataEnded && (color !== 3 || palette));
      dataBytes += size;
      sawData = true;
    } else if (name === 'IEND') {
      requireFormat(size === 0 && dataBytes > 0 && end + 4 === bytes.length);
      return PNG;
    } else {
      requireFormat(/[a-z]/.test(name[0]) && !['acTL', 'fcTL', 'fdAT'].includes(name));
    }
    if (name !== 'IDAT' && sawData) dataEnded = true;
    offset = end + 4;
  }
  requireFormat(false);
}

function inspectJpeg(bytes) {
  let offset = 2, components, scans = 0;
  for (let segments = 0; segments < 4096 && offset < bytes.length; segments++) {
    requireFormat(bytes[offset++] === 0xff);
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      requireFormat(scans > 0 && offset === bytes.length);
      return JPEG;
    }
    requireFormat(offset + 2 <= bytes.length);
    const length = bytes.readUInt16BE(offset);
    const end = offset + length;
    requireFormat(length >= 2 && end <= bytes.length);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      requireFormat(!components && length >= 11 && bytes[offset + 2] === 8);
      checkDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
      const count = bytes[offset + 7];
      requireFormat([1, 3, 4].includes(count) && length === 8 + 3 * count);
      components = new Set();
      for (let i = offset + 8; i < end; i += 3) {
        requireFormat(!components.has(bytes[i]) && bytes[i + 1] >> 4 >= 1 && bytes[i + 1] >> 4 <= 4 &&
          (bytes[i + 1] & 15) >= 1 && (bytes[i + 1] & 15) <= 4 && bytes[i + 2] <= 3);
        components.add(bytes[i]);
      }
    } else if (marker === 0xda) {
      const count = bytes[offset + 2];
      requireFormat(components && count >= 1 && count <= components.size && length === 6 + 2 * count);
      const selectors = new Set();
      for (let i = offset + 3; i < end - 3; i += 2) {
        requireFormat(components.has(bytes[i]) && !selectors.has(bytes[i]) && (bytes[i + 1] & 0xcc) === 0);
        selectors.add(bytes[i]);
      }
      scans++;
      offset = jpegScanEnd(bytes, end);
      continue;
    } else {
      requireFormat(marker >= 0xe0 && marker <= 0xef || [0xc4, 0xdb, 0xdd, 0xfe].includes(marker));
    }
    offset = end;
  }
  requireFormat(false);
}

function jpegScanEnd(bytes, offset) {
  let data = false;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) {
      data = true;
      continue;
    }
    const markerStart = offset - 1;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0) data = true;
    else if (!(marker >= 0xd0 && marker <= 0xd7)) {
      requireFormat(data && marker !== undefined);
      return markerStart;
    }
  }
  requireFormat(false);
}

const MAX_ZIP_ENTRIES = 1024;
const MAX_ZIP_EXPANDED = 32 * 1024 * 1024;
const MAX_METADATA_XML = 256 * 1024;
const NEEDED_PARTS = new Set(['[Content_Types].xml', 'word/document.xml', 'xl/workbook.xml']);
const isRelationships = name => /\.rels$/i.test(name);

function readZip(bytes) {
  const end = zipEnd(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  requireFormat(bytes.readUInt32LE(end + 4) === 0 && bytes.readUInt16LE(end + 8) === count &&
    count > 0 && count <= MAX_ZIP_ENTRIES && start + bytes.readUInt32LE(end + 12) === end);
  const entries = [];
  const names = new Set();
  let offset = start, expanded = 0;
  for (let i = 0; i < count; i++) {
    requireFormat(offset + 46 <= end && bytes.readUInt32LE(offset) === 0x02014b50);
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const packed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameEnd = offset + 46 + bytes.readUInt16LE(offset + 28);
    const extraEnd = nameEnd + bytes.readUInt16LE(offset + 30);
    const next = extraEnd + bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const fileMode = bytes.readUInt32LE(offset + 38) >>> 16;
    requireFormat(next <= end && bytes.readUInt16LE(offset + 34) === 0 &&
      [0, 0x4000, 0x8000].includes(fileMode & 0xf000) &&
      (method === 0 && packed === size && (flags & ~0x0808) === 0 ||
       method === 8 && packed > 0 && (flags & ~0x080e) === 0) &&
      size <= MAX_BYTES && (expanded += size) <= MAX_ZIP_EXPANDED);
    const name = bytes.toString('latin1', offset + 46, nameEnd);
    const key = name.replace(/\/$/, '').toLowerCase();
    requireFormat(safeZipName(name) && !names.has(key) && (!name.endsWith('/') || size === 0) &&
      !/vba|macrosheet|macroenabled|activex/i.test(name));
    names.add(key);
    checkZipExtras(bytes, nameEnd, extraEnd);
    entries.push({ name, flags, method, checksum, packed, size, localOffset });
    offset = next;
  }
  requireFormat(offset === end);
  return readZipMembers(bytes, entries, start);
}

function safeZipName(name) {
  return name.length <= 240 && name.replace(/\/$/, '').split('/').every(segment =>
    /^[a-zA-Z0-9_.()[\] -]+$/.test(segment) && segment !== '.' && segment !== '..' && !/[. ]$/.test(segment));
}

function zipEnd(bytes) {
  // ZIP32: EOCD must end at EOF (apart from the declared comment).
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) return i;
  }
  requireFormat(false);
}

function checkZipExtras(bytes, start, end) {
  while (start < end) {
    requireFormat(start + 4 <= end && ![0x0001, 0x7075].includes(bytes.readUInt16LE(start))); // ZIP64, alternate path
    start += 4 + bytes.readUInt16LE(start + 2);
  }
  requireFormat(start === end);
}

function readZipMembers(bytes, entries, centralStart) {
  const parts = new Map();
  entries.sort((a, b) => a.localOffset - b.localOffset);
  let cursor = 0;
  for (let i = 0; i < entries.length; i++) {
    const { name, flags, method, checksum, packed, size, localOffset } = entries[i];
    const next = entries[i + 1]?.localOffset ?? centralStart;
    requireFormat(cursor === localOffset && next <= centralStart && cursor + 30 <= next &&
      bytes.readUInt32LE(cursor) === 0x04034b50 && bytes.readUInt16LE(cursor + 6) === flags &&
      bytes.readUInt16LE(cursor + 8) === method);
    const nameStart = cursor + 30;
    const nameEnd = nameStart + bytes.readUInt16LE(cursor + 26);
    const data = nameEnd + bytes.readUInt16LE(cursor + 28);
    const end = data + packed;
    requireFormat(end <= next && bytes.toString('latin1', nameStart, nameEnd) === name);
    checkZipExtras(bytes, nameEnd, data);
    const same = offset => bytes.readUInt32LE(offset) === checksum &&
      bytes.readUInt32LE(offset + 4) === packed && bytes.readUInt32LE(offset + 8) === size;
    if (flags & 8) {
      const descriptor = next - end === 16 && bytes.readUInt32LE(end) === 0x08074b50 ? end + 4 : end;
      requireFormat(descriptor + 12 === next && same(descriptor) && (same(cursor + 14) ||
        bytes.subarray(cursor + 14, cursor + 26).every(byte => byte === 0)));
    } else {
      requireFormat(end === next && same(cursor + 14));
    }
    let content = bytes.subarray(data, end);
    if (method === 8) {
      let result;
      try {
        result = inflateRawSync(content, { maxOutputLength: Math.max(1, size), info: true });
      } catch {
        requireFormat(false);
      }
      requireFormat(result.engine.bytesWritten === packed);
      content = result.buffer;
    }
    requireFormat(content.length === size && crc32(content) === checksum);
    if (isRelationships(name) || NEEDED_PARTS.has(name)) parts.set(name, content);
    cursor = next;
  }
  return parts;
}

const TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RELS_MIME = 'application/vnd.openxmlformats-package.relationships+xml';
const MAIN_RELS = '_rels/.rels';
const TRANSITIONAL = 'http://schemas.openxmlformats.org/';
const STRICT = 'http://purl.oclc.org/ooxml/';
const REL_TYPES = new Set([`${TRANSITIONAL}officeDocument/2006/relationships/officeDocument`,
  `${STRICT}officeDocument/relationships/officeDocument`]);
const MAIN_PARTS = {
  'word/document.xml': { mime: DOCX, root: 'document', ns: 'wordprocessingml' },
  'xl/workbook.xml': { mime: XLSX, root: 'workbook', ns: 'spreadsheetml' }
};

function inspectOffice(bytes) {
  const parts = readZip(bytes);
  const mainParts = Object.keys(MAIN_PARTS).filter(name => parts.has(name));
  requireFormat(mainParts.length === 1);
  const [main] = mainParts;
  const { mime, root, ns } = MAIN_PARTS[main];
  const overrides = new Map(), defaults = new Map();
  inspectXml(parts.get('[Content_Types].xml'), MAX_METADATA_XML, ({ depth, local, namespace, attributes }) => {
    requireFormat(namespace === TYPES_NS && depth <= 1);
    if (depth === 0) return requireFormat(local === 'Types');
    const type = attributes.get('ContentType');
    requireFormat(type && /^[\w.+-]+\/[\w.+-]+$/.test(type) && !/macro|vba|activex/i.test(type));
    if (local === 'Override') {
      const part = attributes.get('PartName');
      requireFormat(part?.startsWith('/') && safeZipName(part.slice(1)) && !overrides.has(part.toLowerCase()));
      overrides.set(part.toLowerCase(), { part, type });
    } else {
      const extension = attributes.get('Extension')?.toLowerCase();
      requireFormat(local === 'Default' && /^[a-z0-9]+$/.test(extension ?? '') && !defaults.has(extension));
      defaults.set(extension, type);
    }
  }, true);
  const declaration = overrides.get(`/${main}`);
  requireFormat(declaration?.part === `/${main}` && declaration.type === `${mime}.main+xml`);
  requireFormat(parts.has(MAIN_RELS));
  for (const [name, content] of parts) {
    if (!isRelationships(name)) continue;
    requireFormat((overrides.get(`/${name.toLowerCase()}`)?.type ?? defaults.get('rels')) === RELS_MIME);
    inspectRelationships(content, name === MAIN_RELS ? main : undefined);
  }
  inspectXml(parts.get(main), MAX_BYTES, ({ depth, local, namespace }) => {
    if (depth === 0) requireFormat(local === root &&
      (namespace === `${TRANSITIONAL}${ns}/2006/main` || namespace === `${STRICT}${ns}/main`));
  });
  return mime;
}

function inspectRelationships(content, main) {
  let mainRelations = 0;
  const ids = new Set();
  inspectXml(content, MAX_METADATA_XML, ({ depth, local, namespace, attributes }) => {
    requireFormat(namespace === RELS_NS && depth <= 1);
    if (depth === 0) return requireFormat(local === 'Relationships');
    const id = attributes.get('Id');
    const type = attributes.get('Type');
    const target = attributes.get('Target');
    requireFormat(local === 'Relationship' && id && type && /^[\x21-\x7e]+$/.test(type) &&
      !/[&%]|macro|vba|activex/i.test(type) && target && !ids.has(id));
    ids.add(id);
    if (REL_TYPES.has(type)) {
      const mode = attributes.get('TargetMode');
      requireFormat(main && ++mainRelations === 1 && (mode === undefined || mode === 'Internal') &&
        target.replace(/^\//, '') === main);
    }
  }, true);
  if (main) requireFormat(mainRelations === 1);
}

// Small bounded XML recognizer: no DTD, external entities, processing instructions or I/O.
// Fields used for identification are checked against canonical literals, not decoded aliases.
function inspectXml(bytes, limit, onElement, metadata = false) {
  requireFormat(bytes && bytes.length > 0 && bytes.length <= limit);
  let xml;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    requireFormat(false);
  }
  requireFormat(!/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(xml));
  const declaration = /^<\?xml[ \r\n\t]+version\s*=\s*(['"])1\.0\1(?:[ \r\n\t]+encoding\s*=\s*(['"])UTF-8\2)?(?:[ \r\n\t]+standalone\s*=\s*(['"])(?:yes|no)\3)?[ \r\n\t]*\?>/i;
  const stack = [];
  const tags = /<\/?([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)/y;
  const attr = /([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
  const spaces = /[ \r\n\t]*/y;
  const xmlNamespace = 'http://www.w3.org/XML/1998/namespace';
  const prefixes = new Map([['xml', xmlNamespace], ['', '']]);
  function restore(undo) {
    for (const [prefix, previous] of undo) {
      if (previous === undefined) prefixes.delete(prefix);
      else prefixes.set(prefix, previous);
    }
  }
  let declarations = 0;
  let cursor = declaration.exec(xml)?.[0].length ?? 0, sawRoot = false;
  for (let tokens = 0; cursor < xml.length; tokens++) {
    requireFormat(tokens < 250_000);
    if (xml[cursor] !== '<') {
      const end = xml.indexOf('<', cursor);
      const text = xml.slice(cursor, end === -1 ? xml.length : end);
      requireFormat(stack.length && !metadata ? xmlText(text) && !text.includes(']]>') : /^[ \t\r\n]*$/.test(text));
      cursor += text.length;
      continue;
    }
    if (xml.startsWith('<!--', cursor)) {
      const end = xml.indexOf('--', cursor + 4);
      requireFormat(end !== -1 && xml[end + 2] === '>');
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', cursor) && stack.length && !metadata) {
      const end = xml.indexOf(']]>', cursor + 9);
      requireFormat(end !== -1);
      cursor = end + 3;
      continue;
    }
    tags.lastIndex = cursor;
    const tag = tags.exec(xml);
    requireFormat(tag);
    const name = tag[1];
    const closing = xml[cursor + 1] === '/';
    cursor = tags.lastIndex;
    const attributes = new Map();
    const undo = [];
    while (true) {
      spaces.lastIndex = cursor;
      spaces.exec(xml);
      const separated = spaces.lastIndex > cursor;
      cursor = spaces.lastIndex;
      if (xml[cursor] === '>' || xml.startsWith('/>', cursor)) break;
      attr.lastIndex = cursor;
      const pair = attr.exec(xml);
      requireFormat(!closing && separated && pair && attributes.size < 128 && !attributes.has(pair[1]));
      const value = pair[2] ?? pair[3];
      requireFormat(xmlText(value));
      attributes.set(pair[1], value);
      if (pair[1] === 'xmlns' || pair[1].startsWith('xmlns:')) {
        const prefix = pair[1] === 'xmlns' ? '' : pair[1].slice(6);
        requireFormat(++declarations <= 4096 && prefix !== 'xmlns' && (!prefix || value) && !value.includes('&') &&
          (prefix === 'xml') === (value === xmlNamespace) && value !== 'http://www.w3.org/2000/xmlns/');
        undo.push([prefix, prefixes.get(prefix)]);
        prefixes.set(prefix, value);
      }
      cursor = attr.lastIndex;
    }
    const selfClosing = xml[cursor] === '/';
    cursor += selfClosing ? 2 : 1;
    if (closing) {
      const open = stack.pop();
      requireFormat(!selfClosing && open?.name === name);
      restore(open.undo);
      continue;
    }
    const [prefix, local] = name.includes(':') ? name.split(':') : ['', name];
    requireFormat((stack.length || !sawRoot) && stack.length < 128 && prefixes.has(prefix));
    const expanded = new Set();
    for (const key of attributes.keys()) {
      if (key === 'xmlns' || key.startsWith('xmlns:') || !key.includes(':')) continue;
      const [attrPrefix, attrLocal] = key.split(':');
      const ns = prefixes.get(attrPrefix);
      requireFormat(ns && !expanded.has(`${ns}\0${attrLocal}`));
      expanded.add(`${ns}\0${attrLocal}`);
    }
    onElement({ depth: stack.length, local, namespace: prefixes.get(prefix), attributes });
    sawRoot = true;
    if (selfClosing) restore(undo);
    else stack.push({ name, undo });
  }
  requireFormat(sawRoot && stack.length === 0);
}

function xmlText(value) {
  const invalid = /&(?!(?:amp|lt|gt|apos|quot|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});)/;
  if (invalid.test(value)) return false;
  for (const [, code] of value.matchAll(/&#(x[0-9a-fA-F]+|[0-9]+);/g)) {
    const n = code.startsWith('x') ? Number.parseInt(code.slice(1), 16) : Number(code);
    if (![9, 10, 13].includes(n) && !(n >= 32 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) &&
        n !== 0xfffe && n !== 0xffff)) return false;
  }
  return true;
}

module.exports = {
  validateEvidence, validateEvidenceAsync, isIssuedManifest, matchesKnownSignature,
  digest, checkBytes, checkHints, checkLimit, evidenceError, MAX_BYTES, MIME_TYPES
};
