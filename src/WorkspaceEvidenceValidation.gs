/**
 * Valida bytes ya decodificados, no identidad ni autorización. No abre archivos
 * ni verifica que su contenido sea seguro para renderizar. Lanza Error con code.
 */
function siacWorkspaceValidateEvidence_(bytes, options) {
  return SIAC_WORKSPACE_EVIDENCE_VALIDATOR_(bytes, options);
}

const SIAC_WORKSPACE_EVIDENCE_VALIDATOR_ = (() => {
  const MAX_BYTES = 1024 * 1024;
  const PDF = 'application/pdf';
  const PNG = 'image/png';
  const JPEG = 'image/jpeg';
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const EXTENSIONS = new Map([['pdf', PDF], ['png', PNG], ['jpg', JPEG], ['jpeg', JPEG], ['docx', DOCX], ['xlsx', XLSX]]);

  function fail(code, message) {
    throw Object.assign(new Error(message), { code });
  }

  function requireFormat(condition) {
    if (!condition) fail('EVIDENCE_FORMAT', 'Formato de evidencia inválido o fuera del perfil SIAC V4.');
  }

  function wrongHint() {
    fail('EVIDENCE_TYPE_MISMATCH', 'Los indicios de tipo no concuerdan con los bytes.');
  }

  function validate(bytes, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      fail('EVIDENCE_CONFIG', 'Las opciones de validación no son válidas.');
    }
    const { fileName, mimeType, maxBytes = MAX_BYTES } = options;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES) {
      fail('EVIDENCE_CONFIG', 'El límite de carga debe estar entre 1 byte y 1 MiB.');
    }
    if (!Array.isArray(bytes) || bytes.length < 1 || bytes.length > maxBytes) {
      fail('EVIDENCE_SIZE', 'Se requiere un array de bytes no vacío dentro del límite de carga.');
    }
    if ((fileName !== undefined &&
         (typeof fileName !== 'string' || fileName.length > 255 || /[/\\:\x00-\x1f\x7f\u2028\u2029]/.test(fileName))) ||
        (mimeType !== undefined && (typeof mimeType !== 'string' || mimeType.length > 127))) wrongHint();
    const snapshot = new Uint8Array(bytes.length);
    for (let i = 0; i < snapshot.length; i++) {
      const byte = bytes[i];
      if (!Number.isInteger(byte) || byte < -128 || byte > 255 || !Object.prototype.hasOwnProperty.call(bytes, i)) {
        fail('EVIDENCE_BYTES', 'El array contiene valores que no son bytes.');
      }
      snapshot[i] = byte;
    }
    const detected = sniff(snapshot);
    const mime = mimeType?.trim().toLowerCase();
    const extension = fileName && /\.([^.]*)$/.exec(fileName);
    if ((mime && mime !== 'application/octet-stream' && mime !== detected) ||
        (extension && EXTENSIONS.get(extension[1].toLowerCase()) !== detected)) wrongHint();

    // Utilities requiere un byte[] de Java (-128..127), también para entradas 0..255.
    const signed = Array.from(snapshot, byte => byte << 24 >> 24);
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, signed);
    const sha256 = Array.from(digest, byte => (byte & 255).toString(16).padStart(2, '0')).join('');
    return { sha256, byteLength: snapshot.length, mimeType: detected };
  }

  const u16be = (b, p) => b[p] * 256 + b[p + 1];
  const u32be = (b, p) => u16be(b, p) * 65536 + u16be(b, p + 2);
  const u16le = (b, p) => b[p] + b[p + 1] * 256;
  const u32le = (b, p) => u16le(b, p) + u16le(b, p + 2) * 65536;

  function latin1(bytes, start, end) {
    let text = '';
    for (let offset = start; offset < end; offset += 4096) {
      text += String.fromCharCode(...bytes.subarray(offset, Math.min(end, offset + 4096)));
    }
    return text;
  }

  function sniff(bytes) {
    if (latin1(bytes, 0, 5) === '%PDF-') return inspectPdf(bytes);
    if (u32be(bytes, 0) === 0x89504e47 && u32be(bytes, 4) === 0x0d0a1a0a) return inspectPng(bytes);
    if (u16be(bytes, 0) === 0xffd8) return inspectJpeg(bytes);
    if (u32le(bytes, 0) === 0x04034b50) return inspectOffice(bytes);
    requireFormat(false);
  }

  // Perfil estructural de SIAC3 portado a Uint8Array. Sólo verifica el xref
  // final, no recorre el grafo ni descomprime streams del documento.
  function inspectPdf(bytes) {
    const header = /^%PDF-(?:1\.[0-7]|2\.0)(?:\r\n|\r|\n)/.exec(latin1(bytes, 0, 16));
    requireFormat(header);
    const tailStart = Math.max(0, bytes.length - 1024);
    const tail = latin1(bytes, tailStart, bytes.length);
    const end = /(?:\r\n|\r|\n)startxref[ \t]*(?:\r\n|\r|\n)[ \t]*(\d{1,10})[ \t]*(?:\r\n|\r|\n)%%EOF[ \t\r\n]*$/.exec(tail);
    requireFormat(end);
    const xref = Number(end[1]), endXref = tailStart + end.index;
    requireFormat(xref >= header[0].length && xref < endXref && [10, 13].includes(bytes[xref - 1]));
    const text = latin1(bytes, xref, endXref + 1);
    if (/^xref[ \t]*(?:\r\n|\r|\n)/.test(text)) inspectPdfTable(text, bytes, xref, header[0].length);
    else inspectPdfStream(text);
    return PDF;
  }

  function at(re, text, offset) {
    re.lastIndex = offset;
    return re.exec(text);
  }

  function pdfSkip(text, offset) {
    return offset + at(/(?:[\x00\t\n\f\r ]+|%[^\r\n]*)*/y, text, offset)[0].length;
  }

  function pdfInt(value, min, max = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger(value) && value >= min && value <= max;
  }

  function inspectPdfTable(text, bytes, xref, headerLength) {
    const row = /(\d{10}) (\d{5}) ([fn])[ \t]*(?:\r\n|\r|\n)/y;
    const subsection = /(\d{1,10})[ \t]+(\d{1,10})[ \t]*(?:\r\n|\r|\n)/y;
    const seen = new Set();
    let maxIndex = 0;
    let cursor = pdfSkip(text, 4);
    while (!text.startsWith('trailer', cursor)) {
      const range = at(subsection, text, cursor);
      requireFormat(range && +range[2] > 0 && seen.size + +range[2] <= 32768);
      cursor += range[0].length;
      const first = +range[1], limit = first + +range[2];
      maxIndex = Math.max(maxIndex, limit);
      for (let entry = first; entry < limit; entry++) {
        const item = at(row, text, cursor);
        requireFormat(item && !seen.has(entry) && +item[2] <= 65535);
        if (item[3] === 'n') {
          const offset = Number(item[1]);
          requireFormat(entry > 0 && pdfInt(offset, headerLength, xref - 1) &&
            ([10, 13, 32, 9].includes(bytes[offset - 1])));
          const head = /^(\d{1,10})[\t ]+(\d{1,5})[\t ]+obj(?=[\x00\t\n\f\r <[(\/%])/.exec(
            latin1(bytes, offset, Math.min(offset + 64, xref))
          );
          requireFormat(head && +head[1] === entry && +head[2] === +item[2]);
        }
        seen.add(entry);
        cursor += item[0].length;
      }
      cursor = pdfSkip(text, cursor);
    }
    const { fields, end } = pdfDictionary(text, pdfSkip(text, cursor + 7));
    requireFormat(seen.size > 0 && pdfInt(fields.get('/Size'), maxIndex) && pdfSkip(text, end) === text.length);
  }

  function inspectPdfStream(text) {
    const object = /^(\d{1,10})[ \t]+(\d{1,5})[ \t]+obj(?=[\x00\t\n\f\r <])/.exec(text);
    requireFormat(object && +object[1] > 0 && +object[2] <= 65535);
    const { fields, end } = pdfDictionary(text, pdfSkip(text, object[0].length));
    const length = fields.get('/Length'), widths = fields.get('/W'), size = fields.get('/Size');
    requireFormat(fields.get('/Type') === '/XRef' && pdfInt(size, Number(object[1]) + 1) &&
      Array.isArray(widths) && widths.length === 3 && widths.every(width => pdfInt(width, 0, 8)) &&
      widths.some(Boolean) && pdfInt(length, 1, text.length - end));
    const index = fields.has('/Index') ? fields.get('/Index') : [0, size];
    requireFormat(Array.isArray(index) && index.length >= 2 && index.length % 2 === 0);
    let rows = 0, previousEnd = 0;
    for (let i = 0; i < index.length; i += 2) {
      const first = index[i], count = index[i + 1];
      requireFormat(pdfInt(first, previousEnd, size - 1) && pdfInt(count, 1, size - first));
      previousEnd = first + count;
      rows += count;
    }
    if (!fields.has('/Filter')) requireFormat(length === rows * (widths[0] + widths[1] + widths[2]));
    const start = at(/stream[ \t]*(?:\r\n|\n)/y, text, pdfSkip(text, end));
    requireFormat(start);
    const bodyEnd = start.index + start[0].length + length;
    const close = at(/(?:\r\n|\r|\n)?endstream(?=[\x00\t\n\f\r %])/y, text, bodyEnd);
    requireFormat(close);
    const endObj = at(/endobj(?=$|[\x00\t\n\f\r %])/y, text, pdfSkip(text, bodyEnd + close[0].length));
    requireFormat(endObj && pdfSkip(text, endObj.index + endObj[0].length) === text.length);
  }

  function pdfDictionary(source, begin) {
    const text = source.slice(begin, begin + 65536);
    const lexical = /<<|>>|[\[\](<]|\/[^\x00\t\n\f\r ()<>\[\]{}/%]+|[^\x00\t\n\f\r ()<>\[\]{}/%]+/y;
    let cursor = 0, tokens = 0;
    function token() {
      requireFormat(++tokens <= 4096);
      cursor = pdfSkip(text, cursor);
      const next = at(lexical, text, cursor);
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
        const hex = at(/[0-9a-fA-F\x00\t\n\f\r ]*>/y, text, cursor);
        requireFormat(hex);
        cursor += hex[0].length;
        return null;
      }
      if (/^[+-]?\d{1,15}$/.test(first)) {
        const reference = at(/[\x00\t\n\f\r ]+\d{1,5}[\x00\t\n\f\r ]+R(?=$|[\x00\t\n\f\r /<>\[\]()%])/y, text, cursor);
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

  const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
    let crc = byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    return crc;
  });

  function crc32(bytes, start = 0, end = bytes.length) {
    let crc = 0xffffffff;
    for (let i = start; i < end; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 255];
    return (crc ^ 0xffffffff) >>> 0;
  }

  function checkDimensions(width, height) {
    requireFormat(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 40000000);
  }

  const PNG_DEPTHS = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);

  function inspectPng(bytes) {
    let offset = 8;
    let color, depth, palette = false, dataBytes = 0, sawData = false, dataEnded = false, zlibHead = 0;
    for (let chunks = 0; chunks < 4096 && offset + 12 <= bytes.length; chunks++) {
      const size = u32be(bytes, offset);
      const data = offset + 8, end = data + size;
      requireFormat(end + 4 <= bytes.length && crc32(bytes, offset + 4, end) === u32be(bytes, end));
      const name = latin1(bytes, offset + 4, data);
      requireFormat(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name));
      if (chunks === 0) {
        requireFormat(name === 'IHDR' && size === 13);
        checkDimensions(u32be(bytes, data), u32be(bytes, data + 4));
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
        for (let i = 0; i < Math.min(size, 2 - dataBytes); i++) zlibHead = zlibHead * 256 + bytes[data + i];
        dataBytes += size;
        sawData = true;
      } else if (name === 'IEND') {
        // Comprueba la envoltura zlib básica, sin descomprimir píxeles.
        requireFormat(size === 0 && dataBytes >= 8 && end + 4 === bytes.length &&
          zlibHead >>> 12 <= 7 && (zlibHead >>> 8 & 15) === 8 && (zlibHead & 32) === 0 && zlibHead % 31 === 0);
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
    let offset = 2, frameMarker, components, scans = 0;
    const quantTables = new Map(), huffmanTables = new Set();
    for (let segments = 0; segments < 4096 && offset < bytes.length; segments++) {
      requireFormat(bytes[offset++] === 0xff);
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xd9) {
        requireFormat(scans > 0 && offset === bytes.length);
        return JPEG;
      }
      requireFormat(offset + 2 <= bytes.length);
      const length = u16be(bytes, offset), end = offset + length;
      requireFormat(length >= 2 && end <= bytes.length);
      if (marker === 0xdb) {
        jpegQuantizationTables(bytes, offset + 2, end, quantTables);
      } else if (marker === 0xc4) {
        jpegHuffmanTables(bytes, offset + 2, end, huffmanTables);
      } else if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        requireFormat(!components && length >= 11 && bytes[offset + 2] === 8);
        frameMarker = marker;
        checkDimensions(u16be(bytes, offset + 5), u16be(bytes, offset + 3));
        const count = bytes[offset + 7];
        requireFormat([1, 3, 4].includes(count) && length === 8 + 3 * count);
        components = new Map();
        for (let i = offset + 8; i < end; i += 3) {
          requireFormat(!components.has(bytes[i]) && bytes[i + 1] >> 4 >= 1 && bytes[i + 1] >> 4 <= 4 &&
            (bytes[i + 1] & 15) >= 1 && (bytes[i + 1] & 15) <= 4 && bytes[i + 2] <= 3);
          components.set(bytes[i], bytes[i + 2]);
        }
      } else if (marker === 0xda) {
        const count = bytes[offset + 2];
        requireFormat(components && count >= 1 && count <= components.size && length === 6 + 2 * count);
        const first = bytes[end - 3], last = bytes[end - 2], approximation = bytes[end - 1];
        const progressive = frameMarker === 0xc2, high = approximation >>> 4, low = approximation & 15;
        if (progressive) {
          requireFormat((first === 0 ? last === 0 : count === 1 && first <= last && last <= 63) &&
            low <= 13 && high <= 13 && (high === 0 || high === low + 1));
        } else requireFormat(first === 0 && last === 63 && approximation === 0);
        // SOF declara selectores; la tabla puede llegar después de SOF, pero
        // debe existir al iniciar el scan que la usa. DC refinement no usa DHT.
        const usesDc = !progressive || first === 0 && high === 0;
        const usesAc = !progressive || first > 0;
        const selectors = new Set();
        for (let i = offset + 3; i < end - 3; i += 2) {
          const id = bytes[i], tables = bytes[i + 1];
          const precision = quantTables.get(components.get(id));
          requireFormat(components.has(id) && !selectors.has(id) && (tables & 0xcc) === 0 &&
            precision !== undefined && (frameMarker !== 0xc0 || precision === 0) &&
            (!usesDc || huffmanTables.has(tables >>> 4)) &&
            (!usesAc || huffmanTables.has(0x10 | (tables & 15))));
          selectors.add(id);
        }
        scans++;
        offset = jpegScanEnd(bytes, end);
        continue;
      } else {
        requireFormat(marker >= 0xe0 && marker <= 0xef || marker === 0xfe ||
          marker === 0xdd && length === 4);
      }
      offset = end;
    }
    requireFormat(false);
  }

  function jpegQuantizationTables(bytes, cursor, end, tables) {
    requireFormat(cursor < end);
    while (cursor < end) {
      const descriptor = bytes[cursor++];
      const precision = descriptor >>> 4, id = descriptor & 15;
      const step = precision + 1, tableEnd = cursor + 64 * step;
      requireFormat(precision <= 1 && id <= 3 && tableEnd <= end);
      for (; cursor < tableEnd; cursor += step) {
        requireFormat(precision ? u16be(bytes, cursor) !== 0 : bytes[cursor] !== 0);
      }
      tables.set(id, precision);
    }
  }

  function jpegHuffmanTables(bytes, cursor, end, tables) {
    requireFormat(cursor < end);
    while (cursor < end) {
      requireFormat(cursor + 17 <= end);
      const descriptor = bytes[cursor++];
      requireFormat((descriptor & 0xec) === 0); // Tc en 0..1, Th en 0..3.
      let slots = 1, count = 0;
      for (let i = 0; i < 16; i++) {
        const codes = bytes[cursor++];
        slots = 2 * slots - codes;
        // JPEG no permite asignar un código de sólo unos (relleno de scan).
        requireFormat(slots > 0);
        count += codes;
      }
      requireFormat(count > 0 && count <= 256 && cursor + count <= end);
      if (descriptor < 0x10) {
        for (let i = cursor; i < cursor + count; i++) requireFormat(bytes[i] <= 15);
      }
      cursor += count;
      tables.add(descriptor);
    }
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

  // OOXML: ZIP32 STORE/DEFLATE, 128 partes, 1 MiB por parte (256 KiB para
  // metadatos OPC) y 4 MiB expandidos en total. Se valida cada miembro sin
  // extraer a disco ni llamar a Utilities.unzip. No se admiten ZIP64, cifrado,
  // nombres alternos, relaciones externas, ni paquetes con rasgos activos
  // OOXML conocidos (macros, ActiveX, OLE, objetos embebidos, enlaces a libros).
  const MAX_ZIP_EXPANDED = 4 * MAX_BYTES;
  const MAX_OPC_XML = 256 * 1024;
  const TYPES_FILE = '[Content_Types].xml', RELS_FILE = '_rels/.rels';
  const TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const RELS_MIME = 'application/vnd.openxmlformats-package.relationships+xml';
  const XML_MIMES = new Set([
    'application/xml', 'text/xml', 'application/vnd.openxmlformats-officedocument.vmldrawing'
  ]);
  const TRANSITIONAL = 'http://schemas.openxmlformats.org/';
  const STRICT = 'http://purl.oclc.org/ooxml/';
  const OFFICE_RELS = new Set([`${TRANSITIONAL}officeDocument/2006/relationships/officeDocument`,
    `${STRICT}officeDocument/relationships/officeDocument`]);
  const OFFICE_PARTS = [
    ['word/document.xml', DOCX, 'document', 'wordprocessingml'],
    ['xl/workbook.xml', XLSX, 'workbook', 'spreadsheetml']
  ];
  const unsafeOfficeFeature = /vba|macro|activex|oleobject|embedded|(?:^|\/)embeddings(?:\/|$)|externallink/i;

  function zipEnd(bytes) {
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
      if (u32le(bytes, i) === 0x06054b50 && i + 22 + u16le(bytes, i + 20) === bytes.length) return i;
    }
    requireFormat(false);
  }

  function safeZipName(name) {
    return name.length <= 240 && name.replace(/\/$/, '').split('/').every(segment =>
      /^[a-zA-Z0-9_.()[\] -]+$/.test(segment) && !/[. ]$/.test(segment));
  }

  function zipExtras(bytes, cursor, end) {
    while (cursor < end) {
      requireFormat(cursor + 4 <= end && ![0x0001, 0x7075].includes(u16le(bytes, cursor)));
      cursor += 4 + u16le(bytes, cursor + 2);
    }
    requireFormat(cursor === end);
  }

  function zipDirectory(bytes) {
    const end = zipEnd(bytes);
    const count = u16le(bytes, end + 10), start = u32le(bytes, end + 16);
    requireFormat(u32le(bytes, end + 4) === 0 && u16le(bytes, end + 8) === count &&
      count > 0 && count <= 128 && start + u32le(bytes, end + 12) === end);
    const entries = new Map(), lowerNames = new Map();
    let cursor = start, expanded = 0;
    for (let i = 0; i < count; i++) {
      requireFormat(cursor + 46 <= end && u32le(bytes, cursor) === 0x02014b50);
      const version = u16le(bytes, cursor + 6), flags = u16le(bytes, cursor + 8), method = u16le(bytes, cursor + 10);
      const checksum = u32le(bytes, cursor + 16), packed = u32le(bytes, cursor + 20), size = u32le(bytes, cursor + 24);
      const nameStart = cursor + 46, nameEnd = nameStart + u16le(bytes, cursor + 28);
      const extraEnd = nameEnd + u16le(bytes, cursor + 30), next = extraEnd + u16le(bytes, cursor + 32);
      const localOffset = u32le(bytes, cursor + 42), fileMode = u32le(bytes, cursor + 38) >>> 16 & 0xf000;
      requireFormat(next <= end && nameEnd - nameStart <= 240 && u16le(bytes, cursor + 34) === 0 &&
        version >= 10 && version <= 20 && [0, 0x4000, 0x8000].includes(fileMode) &&
        (method === 0 && packed === size && (flags & ~0x0808) === 0 ||
         method === 8 && packed > 0 && (flags & ~0x080e) === 0) &&
        size <= MAX_BYTES && (expanded += size) <= MAX_ZIP_EXPANDED);
      const name = latin1(bytes, nameStart, nameEnd);
      const directory = name.endsWith('/'), key = name.replace(/\/$/, '').toLowerCase();
      requireFormat(safeZipName(name) && !lowerNames.has(key) && !unsafeOfficeFeature.test(name) &&
        (!directory || size === 0 && fileMode !== 0x8000) && (directory || fileMode !== 0x4000));
      lowerNames.set(key, directory);
      zipExtras(bytes, nameEnd, extraEnd);
      entries.set(name, { name, version, flags, method, checksum, packed, size, localOffset, directory });
      cursor = next;
    }
    requireFormat(cursor === end);
    for (const key of lowerNames.keys()) {
      const segments = key.split('/');
      while (segments.length > 1) {
        segments.pop();
        requireFormat(lowerNames.get(segments.join('/')) !== false);
      }
    }
    return { entries, start };
  }

  function locateZipMembers(bytes, entries, centralStart) {
    const ordered = Array.from(entries.values()).sort((a, b) => a.localOffset - b.localOffset);
    let cursor = 0;
    for (let i = 0; i < ordered.length; i++) {
      const { name, version, flags, method, checksum, packed, size, localOffset } = ordered[i];
      const next = ordered[i + 1]?.localOffset ?? centralStart;
      requireFormat(cursor === localOffset && next <= centralStart && cursor + 30 <= next &&
        u32le(bytes, cursor) === 0x04034b50 && u16le(bytes, cursor + 4) === version &&
        u16le(bytes, cursor + 6) === flags && u16le(bytes, cursor + 8) === method);
      const nameStart = cursor + 30, nameEnd = nameStart + u16le(bytes, cursor + 26);
      const data = nameEnd + u16le(bytes, cursor + 28), end = data + packed;
      requireFormat(end <= next && nameEnd - nameStart === name.length && latin1(bytes, nameStart, nameEnd) === name);
      zipExtras(bytes, nameEnd, data);
      const same = at => u32le(bytes, at) === checksum && u32le(bytes, at + 4) === packed && u32le(bytes, at + 8) === size;
      if (flags & 8) {
        const descriptor = next - end === 16 && u32le(bytes, end) === 0x08074b50 ? end + 4 : end;
        requireFormat(descriptor + 12 === next && same(descriptor) && (same(cursor + 14) ||
          bytes.subarray(cursor + 14, cursor + 26).every(byte => byte === 0)));
      } else requireFormat(end === next && same(cursor + 14));
      ordered[i].dataStart = data;
      cursor = next;
    }
  }

  function readZipMember(bytes, member, budget, limit = MAX_BYTES) {
    const { dataStart, method, packed, size, checksum } = member;
    requireFormat(size <= limit);
    const end = dataStart + packed;
    const content = method === 8 ? inflateRaw(bytes, dataStart, end, size, budget) : bytes.subarray(dataStart, end);
    requireFormat(crc32(content) === checksum);
    return content;
  }

  const DEFLATE_LENGTH = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const DEFLATE_DISTANCE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DEFLATE_CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  // Árbol canónico RFC 1951, sin tablas exponenciales. Sólo se admite un
  // árbol incompleto de literal/distancia si contiene un símbolo de un bit.
  function huffman(lengths, flavor) {
    const counts = new Uint16Array(16), first = new Uint16Array(16), offsets = new Uint16Array(16);
    let max = 0;
    for (const length of lengths) {
      if (length) counts[length]++;
      max = Math.max(max, length);
    }
    requireFormat(max || flavor === 'distance');
    let left = 1, count = 0;
    for (let width = 1; width <= max; width++) {
      left = (left << 1) - counts[width];
      requireFormat(left >= 0);
      first[width] = (first[width - 1] + counts[width - 1]) << 1;
      offsets[width] = count;
      count += counts[width];
    }
    requireFormat(!max || left === 0 || max === 1 && flavor !== 'code-length');
    const symbols = new Uint16Array(count), next = offsets.slice();
    for (let i = 0; i < lengths.length; i++) {
      const width = lengths[i];
      if (width) symbols[next[width]++] = i;
    }
    return { counts, first, offsets, symbols, max };
  }

  const FIXED_LITERAL = huffman(Uint8Array.from({ length: 288 }, (_, i) =>
    i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8), 'literal');
  const FIXED_DISTANCE = huffman(new Uint8Array(32).fill(5), 'distance');

  function inflateRaw(bytes, start, end, size, budget) {
    const output = new Uint8Array(size);
    let pos = 0, bit = start * 8, stop = end * 8;
    function spend(units) {
      requireFormat((budget.work -= units) >= 0);
    }
    function bits(count) {
      requireFormat(bit + count <= stop);
      const index = bit >>> 3;
      const word = bytes[index] | bytes[index + 1] << 8 | bytes[index + 2] << 16;
      const value = (word >>> (bit & 7)) & ((1 << count) - 1);
      bit += count;
      return value;
    }
    function symbol(tree) {
      let code = 0;
      for (let width = 1; width <= tree.max && bit < stop; width++) {
        code = (code << 1) | ((bytes[bit >>> 3] >>> (bit & 7)) & 1);
        bit++;
        const delta = code - tree.first[width];
        if (delta >= 0 && delta < tree.counts[width]) {
          spend(width);
          return tree.symbols[tree.offsets[width] + delta];
        }
      }
      requireFormat(false);
    }
    function dynamicTrees() {
      const literals = bits(5) + 257, distances = bits(5) + 1, codeLengths = bits(4) + 4;
      requireFormat(literals <= 286 && distances <= 30);
      spend(literals + distances + codeLengths);
      const header = new Uint8Array(19);
      for (let i = 0; i < codeLengths; i++) header[DEFLATE_CODE_ORDER[i]] = bits(3);
      const codes = huffman(header, 'code-length');
      const lengths = new Uint8Array(literals + distances);
      for (let i = 0; i < lengths.length;) {
        const code = symbol(codes);
        if (code < 16) {
          lengths[i++] = code;
          continue;
        }
        requireFormat(code !== 16 || i > 0);
        const repeat = code === 16 ? 3 + bits(2) : code === 17 ? 3 + bits(3) : 11 + bits(7);
        requireFormat(i + repeat <= lengths.length);
        if (code === 16) lengths.fill(lengths[i - 1], i, i + repeat);
        i += repeat;
      }
      requireFormat(lengths[256] !== 0);
      return [huffman(lengths.subarray(0, literals), 'literal'), huffman(lengths.subarray(literals), 'distance')];
    }
    let final;
    do {
      requireFormat(--budget.blocks >= 0);
      final = bits(1);
      const type = bits(2);
      if (type === 0) {
        bit = (bit + 7) & ~7;
        const len = bits(16), complement = bits(16), head = bit >>> 3;
        requireFormat((len ^ complement) === 0xffff && head + len <= end && pos + len <= size);
        spend(len);
        output.set(bytes.subarray(head, head + len), pos);
        pos += len;
        bit += len * 8;
        continue;
      }
      requireFormat(type !== 3);
      const [literals, distances] = type === 1 ? [FIXED_LITERAL, FIXED_DISTANCE] : dynamicTrees();
      for (let code = symbol(literals); code !== 256; code = symbol(literals)) {
        if (code < 256) {
          requireFormat(pos < size);
          spend(1);
          output[pos++] = code;
          continue;
        }
        requireFormat(code <= 285);
        const lenIndex = code - 257;
        const lenExtra = lenIndex < 8 || lenIndex === 28 ? 0 : (lenIndex >>> 2) - 1;
        const len = DEFLATE_LENGTH[lenIndex] + bits(lenExtra);
        const distCode = symbol(distances);
        requireFormat(distCode < 30);
        const dist = DEFLATE_DISTANCE[distCode] + bits(distCode < 4 ? 0 : (distCode >>> 1) - 1);
        requireFormat(pos >= dist && pos + len <= size);
        spend(len);
        for (let i = 0; i < len; i++, pos++) output[pos] = output[pos - dist];
      }
    } while (!final);
    requireFormat(pos === size && ((bit + 7) >>> 3) === end);
    return output;
  }

  function inspectOffice(bytes) {
    const { entries, start } = zipDirectory(bytes);
    const kinds = OFFICE_PARTS.filter(([name]) => entries.has(name));
    requireFormat(kinds.length === 1 && entries.has(TYPES_FILE) && entries.has(RELS_FILE));
    const [[main, mime, root, ns]] = kinds;
    locateZipMembers(bytes, entries, start);
    const inflateBudget = { blocks: 4096, work: 12 * MAX_BYTES };
    const xmlBudget = { tokens: 120000, namespaces: 4096 };
    const types = readZipMember(bytes, entries.get(TYPES_FILE), inflateBudget, MAX_OPC_XML);
    const { overrides, defaults } = inspectContentTypes(types, xmlBudget);
    for (const [name, member] of entries) {
      if (name === TYPES_FILE) continue; // No es una parte OPC y ya se verificó.
      if (member.directory) {
        readZipMember(bytes, member, inflateBudget); // Verifica también stream y CRC de directorios vacíos.
        continue;
      }
      const extension = /\.([^.\/]+)$/.exec(name)?.[1].toLowerCase();
      const type = overrides.get(`/${name.toLowerCase()}`) ?? defaults.get(extension);
      requireFormat(type && (name !== main || type === `${mime}.main+xml`));
      const relationshipName = /\.rels$/i.test(name);
      // Las relaciones OPC requieren tanto nombre de parte .rels como el MIME canónico.
      requireFormat(relationshipName === (type === RELS_MIME));
      const content = readZipMember(bytes, member, inflateBudget, relationshipName ? MAX_OPC_XML : MAX_BYTES);
      if (relationshipName) {
        inspectRelationships(content, xmlBudget, name, main, entries);
      } else if (type.endsWith('+xml') || XML_MIMES.has(type) || /\.(?:xml|vml)$/i.test(name)) {
        // Las extensiones .xml y .vml también exigen XML por política.
        inspectXml(content, xmlBudget, ({ depth, local, namespace }) => {
          if (name === main && depth === 0) requireFormat(local === root &&
            (namespace === `${TRANSITIONAL}${ns}/2006/main` || namespace === `${STRICT}${ns}/main`));
        });
      }
    }
    return mime;
  }

  function inspectContentTypes(content, xmlBudget) {
    const overrides = new Map(), defaults = new Map();
    inspectXml(content, xmlBudget, ({ depth, local, namespace, attributes }) => {
      requireFormat(namespace === TYPES_NS && depth <= 1);
      if (depth === 0) return requireFormat(local === 'Types');
      const type = attributes.get('ContentType')?.toLowerCase();
      requireFormat(type && /^[\w.+-]+\/[\w.+-]+$/.test(type) && !unsafeOfficeFeature.test(type));
      if (local === 'Override') {
        const part = attributes.get('PartName'), key = part?.toLowerCase();
        requireFormat(part?.startsWith('/') && !part.endsWith('/') && safeZipName(part.slice(1)) && !overrides.has(key));
        overrides.set(key, type);
      } else {
        const extension = attributes.get('Extension')?.toLowerCase();
        requireFormat(local === 'Default' && /^[a-z0-9]+$/.test(extension ?? '') && !defaults.has(extension));
        defaults.set(extension, type);
      }
    }, true);
    return { overrides, defaults };
  }

  function inspectRelationships(content, xmlBudget, name, main, entries) {
    let mainRelations = 0;
    const ids = new Set(), packageRoot = name === RELS_FILE;
    let parent = '';
    if (!packageRoot) {
      const path = /^(.*\/)?_rels\/([^/]+)\.rels$/.exec(name);
      requireFormat(path && entries.has(`${path[1] ?? ''}${path[2]}`));
      parent = path[1] ?? '';
    }
    inspectXml(content, xmlBudget, ({ depth, local, namespace, attributes }) => {
      requireFormat(namespace === RELS_NS && depth <= 1);
      if (depth === 0) return requireFormat(local === 'Relationships');
      const id = attributes.get('Id'), type = attributes.get('Type'), target = attributes.get('Target');
      const mode = attributes.get('TargetMode');
      requireFormat(local === 'Relationship' && id && /^[A-Za-z_][\w.-]*$/.test(id) && !ids.has(id) &&
        type && /^[\x21-\x7e]+$/.test(type) && !/[&%]|\/package$/i.test(type) && !unsafeOfficeFeature.test(type) &&
        target && target.length <= 240 && (mode === undefined || mode === 'Internal'));
      ids.add(id);
      const resolved = resolvePart(parent, target);
      requireFormat(entries.has(resolved) && !entries.get(resolved).directory);
      if (OFFICE_RELS.has(type)) requireFormat(packageRoot && ++mainRelations === 1 && resolved === main);
    }, true);
    if (packageRoot) requireFormat(mainRelations === 1);
  }

  function resolvePart(parent, target) {
    const absolute = target.startsWith('/');
    const parts = target.replace(/^\//, '').split('/');
    const resolved = absolute || !parent ? [] : parent.slice(0, -1).split('/');
    for (const part of parts) {
      if (part === '..') {
        requireFormat(resolved.length > 0);
        resolved.pop();
      } else {
        requireFormat(safeZipName(part));
        resolved.push(part);
      }
    }
    return resolved.join('/');
  }

  function xmlChar(code) {
    return code === 9 || code === 10 || code === 13 ||
      code >= 32 && (code <= 0xd7ff || code >= 0xe000 && code <= 0xfffd || code >= 0x10000 && code <= 0x10ffff);
  }

  // Apps Script no garantiza TextDecoder. UTF-8 estricto, sin normalización
  // ni sustitución de bytes inválidos, en bloques pequeños de code units.
  function decodeXml(bytes) {
    requireFormat(bytes.length > 0);
    let text = '', i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    const units = [];
    while (i < bytes.length) {
      let code = bytes[i++];
      if (code >= 128) {
        let rest, minimum;
        if (code >= 0xc2 && code <= 0xdf) {
          rest = 1; minimum = 0x80; code &= 31;
        } else if (code >= 0xe0 && code <= 0xef) {
          rest = 2; minimum = 0x800; code &= 15;
        } else {
          requireFormat(code >= 0xf0 && code <= 0xf4);
          rest = 3; minimum = 0x10000; code &= 7;
        }
        requireFormat(i + rest <= bytes.length);
        while (rest-- > 0) {
          const value = bytes[i++];
          requireFormat(value >= 0x80 && value < 0xc0);
          code = (code << 6) | (value & 63);
        }
        requireFormat(code >= minimum);
      }
      requireFormat(xmlChar(code));
      if (code <= 0xffff) units.push(code);
      else {
        code -= 0x10000;
        units.push(0xd800 | (code >>> 10), 0xdc00 | (code & 1023));
      }
      if (units.length >= 4096) {
        text += String.fromCharCode(...units);
        units.length = 0;
      }
    }
    return text + String.fromCharCode(...units);
  }

  function xmlText(value) {
    if (/&(?!(?:amp|lt|gt|apos|quot|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});)/.test(value)) return false;
    for (const [, code] of value.matchAll(/&#(x[0-9a-fA-F]+|[0-9]+);/g)) {
      if (!xmlChar(code.startsWith('x') ? parseInt(code.slice(1), 16) : Number(code))) return false;
    }
    return true;
  }

  // Reconocedor XML de SIAC3 con presupuesto total de tokens y namespaces
  // para el paquete. Sin DTD, entidades definidas por el documento ni I/O.
  function inspectXml(bytes, budget, onElement, metadata = false) {
    const xml = decodeXml(bytes);
    const declaration = /^<\?xml[ \r\n\t]+version[ \r\n\t]*=[ \r\n\t]*(['"])1\.0\1(?:[ \r\n\t]+encoding[ \r\n\t]*=[ \r\n\t]*(['"])[Uu][Tt][Ff]-8\2)?(?:[ \r\n\t]+standalone[ \r\n\t]*=[ \r\n\t]*(['"])(?:yes|no)\3)?[ \r\n\t]*\?>/;
    const tags = /<\/?([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)/y;
    const attr = /([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
    const spaces = /[ \r\n\t]*/y;
    const stack = [], reserved = 'http://www.w3.org/XML/1998/namespace';
    const prefixes = new Map([['xml', reserved], ['', '']]);
    function restore(undo) {
      for (const [prefix, previous] of undo) {
        if (previous === undefined) prefixes.delete(prefix);
        else prefixes.set(prefix, previous);
      }
    }
    let cursor = declaration.exec(xml)?.[0].length ?? 0, sawRoot = false;
    while (cursor < xml.length) {
      requireFormat(--budget.tokens >= 0);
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
      const tag = at(tags, xml, cursor);
      requireFormat(tag && tag[1].length <= 240);
      const name = tag[1], closing = xml[cursor + 1] === '/';
      cursor = tags.lastIndex;
      const attributes = new Map(), undo = [];
      while (true) {
        at(spaces, xml, cursor);
        const separated = spaces.lastIndex > cursor;
        cursor = spaces.lastIndex;
        if (xml[cursor] === '>' || xml.startsWith('/>', cursor)) break;
        const pair = at(attr, xml, cursor);
        requireFormat(!closing && separated && pair && pair[1].length <= 240 && attributes.size < 128 &&
          --budget.tokens >= 0 && !attributes.has(pair[1]));
        const value = pair[2] ?? pair[3];
        requireFormat(xmlText(value));
        attributes.set(pair[1], value);
        if (pair[1] === 'xmlns' || pair[1].startsWith('xmlns:')) {
          const prefix = pair[1] === 'xmlns' ? '' : pair[1].slice(6);
          requireFormat(--budget.namespaces >= 0 && prefix !== 'xmlns' && (!prefix || value) &&
            value.length <= 2048 && !/[& \t\r\n]/.test(value) &&
            (prefix === 'xml') === (value === reserved) && value !== 'http://www.w3.org/2000/xmlns/');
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
      requireFormat((stack.length || !sawRoot) && stack.length < 64 && prefixes.has(prefix));
      const expanded = new Map();
      for (const key of attributes.keys()) {
        if (key.startsWith('xmlns:') || !key.includes(':')) continue;
        const [attrPrefix, attrName] = key.split(':');
        const ns = prefixes.get(attrPrefix);
        requireFormat(ns);
        if (!expanded.has(ns)) expanded.set(ns, new Set());
        const names = expanded.get(ns);
        requireFormat(!names.has(attrName));
        names.add(attrName);
      }
      onElement({ depth: stack.length, local, namespace: prefixes.get(prefix), attributes });
      sawRoot = true;
      if (selfClosing) restore(undo);
      else stack.push({ name, undo });
    }
    requireFormat(sawRoot && stack.length === 0);
  }

  return validate;
})();
