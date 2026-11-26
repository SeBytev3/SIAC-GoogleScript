/**
 * Importación Word 4.2, sólo servidor GAS V8.
 *
 * inspect(byte[]) / preview(ports, actor, {reportId, sectionId, stageId})
 * retornan sólo datos para renderizar como texto, nunca HTML/URLs/bytes de imágenes.
 * confirm(ports, actor, {reportId, sectionId, stageId, digest, expectedRevision,
 * operationId, mode:'append'}) sólo incorpora bloques nuevos y retorna un recibo.
 *
 * El integrador provee readTarget -> {revision}, readStage -> {reportId, sectionId,
 * stageId, bytes} | null, y withAppendTransaction(actor, targetConOperationId, work).
 * Los puertos autentican/autorizan actor derivado en servidor, sección, fase y acceso
 * al staging. readTarget/readStage sólo leen (no crean staging); readStage es usable
 * dentro de la transacción. La transacción vuelve a autorizar incluso para reintentos,
 * protege revisión/ACL y reserva operationId por destino (sin revelar recibos de
 * otro actor). Ejecuta work({revision, receipt?, appendBlocks(plan)}) bajo exclusión.
 * appendBlocks aplica un único cambio atómico: agrega, nunca reemplaza; persiste
 * imágenes privadas, bloques, binding, nueva revisión y recibo
 * {binding, revision, blockCount, imageCount} juntos. No publica ni retorna el plan.
 * Los IDs de imágenes, listas y marcadores son locales al documento: resolverlos
 * dentro de operationId (no contra otros imports del mismo destino).
 */
const Siac42Word_ = (() => {
  const KiB = 1024;
  // Los techos reducen memoria/tiempo de GAS sin depender de la razón de compresión:
  // ZIP se comprueba de antemano; DEFLATE tiene salida, bloques y trabajo acotados.
  const limits = Object.freeze({
    archiveBytes: 1024 * KiB, expandedBytes: 4096 * KiB, memberBytes: 1024 * KiB,
    members: 128, documentXmlBytes: 512 * KiB, otherXmlBytes: 256 * KiB,
    zipBlocks: 4096, zipWork: 12 * 1024 * KiB, xmlTokens: 60000, xmlDepth: 48,
    textUnits: 180000, textRunUnits: 4000, blocks: 3000, tableCells: 1000, tableDepth: 4,
    images: 16, imageUses: 100, imageBytes: 256 * KiB, imageTotalBytes: 1024 * KiB,
    imageSide: 4096, imagePixels: 8000000
  });
  const MAX_BYTES = limits.memberBytes, MAX_ZIP_EXPANDED = limits.expandedBytes;
  const base = 'http://schemas.openxmlformats.org/';
  const W = `${base}wordprocessingml/2006/main`, R = `${base}officeDocument/2006/relationships`;
  const A = `${base}drawingml/2006/main`, WP = `${base}drawingml/2006/wordprocessingDrawing`;
  const PIC = `${base}drawingml/2006/picture`;
  const TYPES = `${base}package/2006/content-types`, RELS = `${base}package/2006/relationships`;
  const XML = 'http://www.w3.org/XML/1998/namespace';
  const MC = `${base}markup-compatibility/2006`;
  const MAIN = 'word/document.xml', ROOT_RELS = '_rels/.rels', MAIN_RELS = 'word/_rels/document.xml.rels';
  const TYPE_FILE = '[Content_Types].xml', RELS_MIME = 'application/vnd.openxmlformats-package.relationships+xml';
  const WORD_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  const PNG = 'image/png', JPEG = 'image/jpeg';
  const PARTS = new Map([
    [MAIN, [`${WORD_MIME}.document.main+xml`, W, 'document', 'officeDocument', ROOT_RELS]],
    ['word/styles.xml', [`${WORD_MIME}.styles+xml`, W, 'styles', 'styles', MAIN_RELS]],
    ['word/numbering.xml', [`${WORD_MIME}.numbering+xml`, W, 'numbering', 'numbering', MAIN_RELS]],
    ['word/settings.xml', [`${WORD_MIME}.settings+xml`, W, 'settings', 'settings', MAIN_RELS]],
    ['word/webSettings.xml', [`${WORD_MIME}.webSettings+xml`, W, 'webSettings', 'webSettings', MAIN_RELS]],
    ['word/fontTable.xml', [`${WORD_MIME}.fontTable+xml`, W, 'fonts', 'fontTable', MAIN_RELS]],
    ['word/theme/theme1.xml', ['application/vnd.openxmlformats-officedocument.theme+xml', A, 'theme', 'theme', MAIN_RELS]],
    ['docProps/core.xml', ['application/vnd.openxmlformats-package.core-properties+xml',
      `${base}package/2006/metadata/core-properties`, 'coreProperties', `${RELS}/metadata/core-properties`, ROOT_RELS]],
    ['docProps/app.xml', ['application/vnd.openxmlformats-officedocument.extended-properties+xml',
      `${base}officeDocument/2006/extended-properties`, 'Properties', 'extended-properties', ROOT_RELS]]
  ]);
  const safeId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
  const localId = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
  const bookmarkId = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
  const forbiddenXml = /^(?:altchunk|object|oleobject|control|controlpr|script|pict|fldchar|fldsimple|instrtext|delinstrtext|subdoc|attachedtemplate|mailmerge|dataSource|externalData|hlinkClick|hlinkHover|customXml|databinding|ins|del|movefrom|moveto|.*PrChange)$/i;
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const attrKey = (ns, name) => `${ns}|${name}`;
  const at = (pattern, text, index) => { pattern.lastIndex = index; return pattern.exec(text); };
  const readAttr = (node, ns, name) => node.attrs.get(attrKey(ns, name));
  const val = node => node && readAttr(node, W, 'val');
  const is = (node, ns, name) => node && node.ns === ns && node.name === name;
  const signed = bytes => Array.from(bytes, byte => byte << 24 >> 24);
  function need(condition, code = 'WORD_FORMAT') {
    if (condition) return;
    const messages = {
      WORD_FORMAT: 'DOCX inválido, ambiguo o fuera del perfil de Word admitido.',
      WORD_LIMIT: 'El DOCX excede un límite de importación.',
      WORD_INPUT: 'Solicitud de importación Word inválida.',
      WORD_STAGE: 'Staging no disponible para el destino solicitado.',
      WORD_DIGEST: 'El DOCX no corresponde al digest confirmado.',
      WORD_REVISION: 'La revisión de la sección cambió.',
      WORD_OPERATION_CONFLICT: 'El identificador de operación ya está vinculado a otra confirmación.',
      WORD_PORT: 'El adaptador Word no cumple el contrato de almacenamiento.'
    };
    throw Object.assign(new Error(messages[code]), { code });
  }
  const requireFormat = condition => need(condition);
  const bounded = condition => need(condition, 'WORD_LIMIT');
  const u16be = (b, p) => b[p] * 256 + b[p + 1];
  const u32be = (b, p) => u16be(b, p) * 65536 + u16be(b, p + 2);
  const u16le = (b, p) => b[p] + b[p + 1] * 256;
  const u32le = (b, p) => u16le(b, p) + u16le(b, p + 2) * 65536;
  const latin1 = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));
  function sha(bytes) {
    return Array.from(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, signed(bytes)),
      byte => (byte & 255).toString(16).padStart(2, '0')).join('');
  }
  function snapshot(bytes) {
    need(Array.isArray(bytes) && bytes.length > 0, 'WORD_INPUT');
    bounded(bytes.length <= limits.archiveBytes);
    const copy = new Uint8Array(bytes.length);
    for (let i = 0; i < copy.length; i++) {
      const value = bytes[i];
      need(own(bytes, i) && Number.isInteger(value) && value >= -128 && value <= 255, 'WORD_INPUT');
      copy[i] = value;
    }
    return copy;
  }

  // Lector portado del helper privado de WorkspaceEvidenceValidation.gs (V4).
  // No se usa Utilities.unzip ni se escriben entradas en un filesystem.
  const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
  });
  function crc32(bytes, start = 0, end = bytes.length) {
    let crc = 0xffffffff;
    for (let i = start; i < end; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 255];
    return (crc ^ 0xffffffff) >>> 0;
  }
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
      count > 0 && start + u32le(bytes, end + 12) === end);
    bounded(count <= limits.members);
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
         method === 8 && packed > 0 && (flags & ~0x080e) === 0));
      bounded(size <= MAX_BYTES && (expanded += size) <= MAX_ZIP_EXPANDED);
      const name = latin1(bytes, nameStart, nameEnd);
      const directory = name.endsWith('/'), key = name.replace(/\/$/, '').toLowerCase();
      requireFormat(safeZipName(name) && !lowerNames.has(key) &&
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
  function readZipMember(bytes, member, budget) {
    const { dataStart, method, packed, size, checksum } = member;
    const end = dataStart + packed;
    const content = method === 8 ? inflateRaw(bytes, dataStart, end, size, budget) : bytes.subarray(dataStart, end);
    requireFormat(crc32(content) === checksum);
    return content;
  }
  const DEFLATE_LENGTH = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const DEFLATE_DISTANCE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DEFLATE_CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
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
    const spend = units => bounded((budget.work -= units) >= 0);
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
      const codes = huffman(header, 'code-length'), lengths = new Uint8Array(literals + distances);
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
      bounded(--budget.blocks >= 0);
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

  function xmlChar(code) {
    return code === 9 || code === 10 || code === 13 ||
      code >= 32 && (code <= 0xd7ff || code >= 0xe000 && code <= 0xfffd || code >= 0x10000 && code <= 0x10ffff);
  }
  function decodeXml(bytes) {
    requireFormat(bytes.length);
    const units = [], output = [];
    let i = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 3 : 0;
    while (i < bytes.length) {
      let code = bytes[i++];
      if (code >= 128) {
        let rest, minimum;
        if (code >= 0xc2 && code <= 0xdf) { rest = 1; minimum = 0x80; code &= 31; }
        else if (code >= 0xe0 && code <= 0xef) { rest = 2; minimum = 0x800; code &= 15; }
        else { requireFormat(code >= 0xf0 && code <= 0xf4); rest = 3; minimum = 0x10000; code &= 7; }
        requireFormat(i + rest <= bytes.length);
        while (rest-- > 0) {
          const next = bytes[i++];
          requireFormat(next >= 0x80 && next < 0xc0);
          code = code << 6 | (next & 63);
        }
        requireFormat(code >= minimum);
      }
      requireFormat(xmlChar(code));
      if (code <= 0xffff) units.push(code);
      else units.push(0xd800 + ((code - 0x10000) >>> 10), 0xdc00 + ((code - 0x10000) & 1023));
      if (units.length >= 4096) { output.push(String.fromCharCode(...units)); units.length = 0; }
    }
    output.push(String.fromCharCode(...units));
    return output.join('').replace(/\r\n?/g, '\n');
  }
  const literalEntities = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
  function xmlEntities(value) {
    requireFormat(!/&(?!(?:amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[A-Fa-f0-9]{1,6});)/.test(value));
    return value.replace(/&(amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[A-Fa-f0-9]{1,6});/g, (_, name) => {
      if (literalEntities.has(name)) return literalEntities.get(name);
      const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      requireFormat(xmlChar(code));
      return String.fromCodePoint(code);
    });
  }
  // XML 1.0 UTF-8 acotado (derivado del reconocedor V4); no DTD, PI ni
  // entidades externas. Se preserva orden de elementos/texto y nombres expandidos.
  function xmlTree(bytes, budget) {
    const xml = decodeXml(bytes);
    const declaration = /^<\?xml[ \n\t]+version\s*=\s*(['"])1\.0\1(?:[ \n\t]+encoding\s*=\s*(['"])[Uu][Tt][Ff]-8\2)?(?:[ \n\t]+standalone\s*=\s*(['"])(?:yes|no)\3)?[ \n\t]*\?>/;
    const tag = /<\/?([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)/y;
    const attr = /([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)[ \t\n]*=[ \t\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
    const space = /[ \t\n]*/y;
    const stack = [], ns = new Map([['', ''], ['xml', XML]]);
    const split = name => name.includes(':') ? name.split(':') : ['', name];
    let root, cursor = declaration.exec(xml)?.[0].length ?? 0;
    while (cursor < xml.length) {
      bounded(--budget.tokens >= 0);
      const parent = stack[stack.length - 1]?.node;
      if (xml[cursor] !== '<') {
        const next = xml.indexOf('<', cursor), end = next === -1 ? xml.length : next;
        const raw = xml.slice(cursor, end);
        requireFormat(!raw.includes(']]>') && (parent || /^[ \t\n]*$/.test(raw)));
        if (parent) parent.content.push(xmlEntities(raw));
        cursor = end;
        continue;
      }
      if (xml.startsWith('<!--', cursor)) {
        const end = xml.indexOf('--', cursor + 4);
        requireFormat(end !== -1 && xml[end + 2] === '>');
        cursor = end + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', cursor)) {
        const end = xml.indexOf(']]>', cursor + 9);
        requireFormat(parent && end !== -1);
        parent.content.push(xml.slice(cursor + 9, end));
        cursor = end + 3;
        continue;
      }
      const match = at(tag, xml, cursor), closing = xml[cursor + 1] === '/';
      requireFormat(match && match[1].length <= 240);
      const qName = match[1], rawAttrs = new Map(), undo = [];
      cursor = tag.lastIndex;
      while (true) {
        at(space, xml, cursor);
        const separated = space.lastIndex > cursor;
        cursor = space.lastIndex;
        if (xml[cursor] === '>' || xml.startsWith('/>', cursor)) break;
        const pair = at(attr, xml, cursor);
        requireFormat(!closing && separated && pair && pair[1].length <= 240 && !rawAttrs.has(pair[1]));
        bounded(rawAttrs.size < 128 && --budget.tokens >= 0);
        rawAttrs.set(pair[1], (pair[2] ?? pair[3]).replace(/[\n\t]/g, ' '));
        cursor = attr.lastIndex;
      }
      const empty = xml[cursor] === '/';
      cursor += empty ? 2 : 1;
      if (closing) {
        const open = stack.pop();
        requireFormat(!empty && open?.qName === qName);
        restore(open.undo);
        continue;
      }
      requireFormat(parent || !root);
      bounded(stack.length < limits.xmlDepth);
      for (const [name, value] of rawAttrs) {
        if (name !== 'xmlns' && !name.startsWith('xmlns:')) continue;
        const prefix = name === 'xmlns' ? '' : name.slice(6);
        requireFormat(prefix !== 'xmlns' && (!prefix || value) && (prefix === 'xml') === (value === XML) &&
          value !== 'http://www.w3.org/2000/xmlns/' && value.length <= 1024 && !/[&\s|]/.test(value));
        undo.push([prefix, ns.get(prefix)]);
        ns.set(prefix, value);
      }
      const [prefix, name] = split(qName), uri = ns.get(prefix);
      requireFormat(uri !== undefined && uri !== MC && !forbiddenXml.test(name));
      const attrs = new Map();
      for (const [attrName, rawValue] of rawAttrs) {
        if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) continue;
        const [attrPrefix, local] = split(attrName), attrNS = attrPrefix ? ns.get(attrPrefix) : '';
        const key = attrKey(attrNS, local);
        requireFormat(attrNS !== undefined && !attrs.has(key) && (attrNS !== R || uri === A && name === 'blip' && local === 'embed') &&
          (attrNS !== MC || local === 'Ignorable'));
        attrs.set(key, xmlEntities(rawValue));
      }
      const node = { ns: uri, name, attrs, content: [] };
      if (parent) parent.content.push(node);
      else root = node;
      if (empty) restore(undo);
      else stack.push({ qName, node, undo });
    }
    requireFormat(root && !stack.length);
    return root;
    function restore(undo) {
      for (const [prefix, previous] of undo) {
        if (previous === undefined) ns.delete(prefix);
        else ns.set(prefix, previous);
      }
    }
  }

  function elements(node) {
    const result = [];
    for (const value of node.content) {
      if (typeof value === 'string') requireFormat(/^[ \t\n]*$/.test(value));
      else result.push(value);
    }
    return result;
  }
  function one(nodes, ns, name) {
    const found = nodes.filter(node => is(node, ns, name));
    requireFormat(found.length <= 1);
    return found[0];
  }
  function known(nodes, ns, names) {
    for (const node of nodes) requireFormat(node.ns === ns && names.includes(node.name));
  }
  function leaf(node) {
    requireFormat(node && !elements(node).length);
    return node;
  }
  function integer(raw, min, max) {
    requireFormat(typeof raw === 'string' && /^(0|[1-9][0-9]{0,9})$/.test(raw));
    const number = Number(raw);
    requireFormat(number >= min && number <= max);
    return number;
  }
  function imageMime(name) {
    const match = /^word\/media\/[A-Za-z0-9_.-]+\.(png|jpe?g)$/i.exec(name);
    return match && name.startsWith('word/media/') ? (match[1].toLowerCase() === 'png' ? PNG : JPEG) : null;
  }
  function beforeInflate(entries) {
    requireFormat(entries.has(TYPE_FILE) && entries.has(ROOT_RELS) && entries.has(MAIN));
    let media = 0, mediaBytes = 0;
    for (const [name, entry] of entries) {
      if (entry.directory) {
        requireFormat(['_rels/', 'word/', 'word/_rels/', 'word/media/', 'word/theme/', 'docProps/'].includes(name) &&
          Array.from(entries.keys()).some(other => other !== name && other.startsWith(name)));
      } else if (imageMime(name)) {
        bounded(++media <= limits.images && entry.size <= limits.imageBytes &&
          (mediaBytes += entry.size) <= limits.imageTotalBytes);
      } else {
        requireFormat([TYPE_FILE, ROOT_RELS, MAIN_RELS].includes(name) || PARTS.has(name));
        bounded(entry.size <= (name === MAIN ? limits.documentXmlBytes : limits.otherXmlBytes));
      }
    }
  }
  function metadata(node, ns, names, attrs) {
    requireFormat(node.ns === ns && names.includes(node.name) &&
      Array.from(node.attrs.keys()).every(key => attrs.some(name => key === attrKey('', name))));
    return name => readAttr(node, '', name);
  }
  function checkContentTypes(root, entries) {
    metadata(root, TYPES, ['Types'], []);
    const defaults = new Map(), overrides = new Map();
    const supported = new Set([PNG, JPEG, RELS_MIME, 'application/xml', ...Array.from(PARTS.values(), part => part[0])]);
    for (const node of elements(root)) {
      const get = metadata(leaf(node), TYPES, ['Default', 'Override'],
        node.name === 'Default' ? ['Extension', 'ContentType'] : ['PartName', 'ContentType']);
      const type = get('ContentType');
      requireFormat(supported.has(type));
      if (node.name === 'Default') {
        const key = get('Extension')?.toLowerCase();
        requireFormat(['rels', 'xml', 'jpg', 'jpeg', 'png'].includes(key) && !defaults.has(key));
        defaults.set(key, type);
      } else {
        const part = get('PartName'), name = part?.slice(1);
        requireFormat(part?.startsWith('/') && name !== TYPE_FILE && entries.has(name) && !entries.get(name).directory &&
          !overrides.has(name));
        overrides.set(name, type);
      }
    }
    for (const [name, entry] of entries) {
      if (name === TYPE_FILE || entry.directory) continue;
      const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
      const expected = name === ROOT_RELS || name === MAIN_RELS ? RELS_MIME : (PARTS.get(name)?.[0] ?? imageMime(name));
      requireFormat((overrides.get(name) ?? defaults.get(ext)) === expected);
    }
  }
  function relations(root, relationName, entries, reached) {
    if (!root) return new Map();
    metadata(root, RELS, ['Relationships'], []);
    const map = new Map();
    for (const node of elements(root)) {
      const get = metadata(leaf(node), RELS, ['Relationship'], ['Id', 'Type', 'Target', 'TargetMode']);
      const id = get('Id'), type = get('Type'), target = get('Target'), mode = get('TargetMode');
      requireFormat(localId.test(id ?? '') && !map.has(id) && (mode === undefined || mode === 'Internal') &&
        target && safeZipName(target.replace(/^\//, '')) && !target.endsWith('/'));
      const name = target[0] === '/' ? target.slice(1) : `${relationName === MAIN_RELS ? 'word/' : ''}${target}`;
      requireFormat(entries.has(name) && !entries.get(name).directory && !reached.has(name));
      const part = PARTS.get(name);
      if (part) {
        requireFormat(part[4] === relationName && type === (part[3].startsWith('http') ? part[3] : `${R}/${part[3]}`));
      } else requireFormat(relationName === MAIN_RELS && type === `${R}/image` && imageMime(name));
      map.set(id, name);
      reached.add(name);
    }
    return map;
  }

  // Perfil estructural raster derivado de V4: no renderiza ni decodifica píxeles.
  function dimensions(widthPx, heightPx) {
    requireFormat(widthPx > 0 && heightPx > 0);
    bounded(widthPx <= limits.imageSide && heightPx <= limits.imageSide && widthPx * heightPx <= limits.imagePixels);
    return { widthPx, heightPx };
  }
  const pngDepths = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
  function checkPng(bytes) {
    requireFormat(u32be(bytes, 0) === 0x89504e47 && u32be(bytes, 4) === 0x0d0a1a0a);
    let offset = 8, info, color, depth, palette = false, input = 0, zlib = 0, ended = false;
    for (let chunks = 0; chunks < 4096 && offset + 12 <= bytes.length; chunks++) {
      const data = offset + 8, size = u32be(bytes, offset), end = data + size;
      requireFormat(end + 4 <= bytes.length && crc32(bytes, offset + 4, end) === u32be(bytes, end));
      const name = latin1(bytes, offset + 4, data);
      requireFormat(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name));
      if (!chunks) {
        requireFormat(name === 'IHDR' && size === 13);
        info = dimensions(u32be(bytes, data), u32be(bytes, data + 4));
        depth = bytes[data + 8];
        color = bytes[data + 9];
        requireFormat(pngDepths.get(color)?.includes(depth) && bytes[data + 10] === 0 &&
          bytes[data + 11] === 0 && bytes[data + 12] <= 1);
      } else if (name === 'PLTE') {
        requireFormat(!palette && !input && size > 0 && size % 3 === 0 && size <= 768 &&
          color !== 0 && color !== 4 && (color !== 3 || size / 3 <= 2 ** depth));
        palette = true;
      } else if (name === 'IDAT') {
        requireFormat(!ended && size > 0 && (color !== 3 || palette));
        for (let i = 0; i < Math.min(size, 2 - input); i++) zlib = zlib * 256 + bytes[data + i];
        input += size;
      } else if (name === 'IEND') {
        requireFormat(size === 0 && input >= 8 && end + 4 === bytes.length && zlib >>> 12 <= 7 &&
          (zlib >>> 8 & 15) === 8 && (zlib & 32) === 0 && zlib % 31 === 0);
        return info;
      } else {
        requireFormat(/[a-z]/.test(name[0]) && !['acTL', 'fcTL', 'fdAT'].includes(name));
        if (input) ended = true;
      }
      offset = end + 4;
    }
    requireFormat(false);
  }
  function checkJpeg(bytes) {
    requireFormat(u16be(bytes, 0) === 0xffd8);
    let cursor = 2, info, frame, components, scans = 0;
    const quant = new Map(), huffmanIds = new Set(), scanned = new Set();
    for (let segments = 0; segments < 4096 && cursor < bytes.length; segments++) {
      requireFormat(bytes[cursor++] === 255);
      while (bytes[cursor] === 255) cursor++;
      const marker = bytes[cursor++];
      if (marker === 0xd9) {
        requireFormat(scans && cursor === bytes.length && scanned.size === components.size);
        return info;
      }
      const length = u16be(bytes, cursor), end = cursor + length;
      requireFormat(length >= 2 && end <= bytes.length);
      let data = cursor + 2;
      if (marker === 0xdb) {
        while (data < end) {
          const selector = bytes[data++], precision = selector >>> 4, count = precision ? 128 : 64;
          requireFormat(precision <= 1 && (selector & 15) <= 3 && data + count <= end);
          for (let i = data; i < data + count; i += precision + 1) {
            requireFormat(precision ? u16be(bytes, i) : bytes[i]);
          }
          quant.set(selector & 15, precision);
          data += count;
        }
        requireFormat(length > 2);
      } else if (marker === 0xc4) {
        while (data < end) {
          const selector = bytes[data++];
          requireFormat((selector & 0xec) === 0 && data + 16 <= end);
          let slots = 1, count = 0;
          for (let i = 0; i < 16; i++) {
            count += bytes[data + i];
            slots = slots * 2 - bytes[data + i];
            requireFormat(slots > 0);
          }
          data += 16;
          requireFormat(count > 0 && count <= 256 && data + count <= end);
          huffmanIds.add(selector);
          data += count;
        }
        requireFormat(length > 2);
      } else if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        requireFormat(!components && length >= 11 && bytes[data] === 8);
        frame = marker;
        info = dimensions(u16be(bytes, data + 3), u16be(bytes, data + 1));
        const count = bytes[data + 5];
        requireFormat([1, 3, 4].includes(count) && length === 8 + 3 * count);
        components = new Map();
        for (let i = data + 6; i < end; i += 3) {
          const id = bytes[i], h = bytes[i + 1] >>> 4, v = bytes[i + 1] & 15;
          requireFormat(!components.has(id) && h >= 1 && h <= 4 && v >= 1 && v <= 4 && bytes[i + 2] <= 3);
          components.set(id, bytes[i + 2]);
        }
      } else if (marker === 0xda) {
        const count = bytes[data], first = bytes[end - 3], last = bytes[end - 2], successive = bytes[end - 1];
        const high = successive >>> 4, low = successive & 15, progressive = frame === 0xc2;
        requireFormat(components && count >= 1 && count <= components.size && length === 6 + 2 * count &&
          (progressive ? (first === 0 ? last === 0 : count === 1 && first <= last && last <= 63) &&
            low <= 13 && high <= 13 && (high === 0 || high === low + 1) : first === 0 && last === 63 && successive === 0));
        const seen = new Set();
        for (let i = data + 1; i < end - 3; i += 2) {
          const id = bytes[i], tables = bytes[i + 1], precision = quant.get(components.get(id));
          requireFormat(components.has(id) && !seen.has(id) && (tables & 0xcc) === 0 &&
            precision !== undefined && (frame !== 0xc0 || precision === 0) &&
            (progressive && (first > 0 || high > 0) || huffmanIds.has(tables >>> 4)) &&
            (progressive && first === 0 || huffmanIds.has(0x10 | (tables & 15))));
          if (!progressive || first === 0 && high === 0) scanned.add(id);
          seen.add(id);
        }
        cursor = end;
        let entropy = false;
        while (cursor < bytes.length) {
          if (bytes[cursor] !== 255) { entropy = true; cursor++; continue; }
          const head = cursor++;
          while (bytes[cursor] === 255) cursor++;
          const next = bytes[cursor];
          if (next === 0 && cursor === head + 1) { entropy = true; cursor++; continue; }
          if (next >= 0xd0 && next <= 0xd7) { cursor++; continue; }
          cursor = head;
          break;
        }
        requireFormat(entropy && cursor < bytes.length);
        scans++;
        continue;
      } else requireFormat(marker >= 0xe0 && marker <= 0xef || marker === 0xfe || marker === 0xdd && length === 4);
      cursor = end;
    }
    requireFormat(false);
  }

  const wordOne = (nodes, name) => one(nodes, W, name);
  const wordKnown = (nodes, names) => known(nodes, W, names);
  const styleId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\x00-\x20]/.test(value);
  const idAttr = (node, name) => readAttr(node, W, name);
  function numberAttr(node, name, low, high) {
    return integer(idAttr(leaf(node), name), low, high);
  }
  function listProperties(node) {
    if (!node) return null;
    const children = elements(node);
    wordKnown(children, ['ilvl', 'numId']);
    const level = wordOne(children, 'ilvl'), id = wordOne(children, 'numId');
    requireFormat(id || level);
    return { id: id ? String(numberAttr(id, 'val', 0, 2147483647)) : undefined,
      level: level ? numberAttr(level, 'val', 0, 8) : undefined };
  }
  function paragraphProperties(node) {
    if (!node) return {};
    const children = elements(node);
    const styleNode = wordOne(children, 'pStyle'), outlineNode = wordOne(children, 'outlineLvl');
    const style = styleNode ? val(leaf(styleNode)) : undefined;
    requireFormat(!styleNode || styleId(style));
    const outline = outlineNode ? numberAttr(outlineNode, 'val', 0, 9) : undefined;
    return { style, outline, list: listProperties(wordOne(children, 'numPr')) };
  }
  function styles(root) {
    const all = new Map(), effective = new Map();
    if (!root) return effective;
    const children = elements(root);
    wordKnown(children, ['docDefaults', 'latentStyles', 'style']);
    wordOne(children, 'docDefaults');
    wordOne(children, 'latentStyles');
    for (const node of children.filter(node => is(node, W, 'style'))) {
      const id = idAttr(node, 'styleId'), type = idAttr(node, 'type');
      requireFormat(styleId(id) && !all.has(id) && ['paragraph', 'character', 'table', 'numbering'].includes(type));
      const properties = elements(node), baseNode = wordOne(properties, 'basedOn');
      const parent = baseNode ? val(leaf(baseNode)) : undefined;
      requireFormat(!baseNode || styleId(parent));
      const info = type === 'paragraph' ? paragraphProperties(wordOne(properties, 'pPr')) : {};
      all.set(id, { ...info, type, parent });
    }
    const inProgress = new Set();
    function resolve(id, depth) {
      if (effective.has(id)) return effective.get(id);
      const row = all.get(id);
      requireFormat(row?.type === 'paragraph' && !inProgress.has(id));
      bounded(depth <= limits.xmlDepth);
      inProgress.add(id);
      const inherited = row.parent ? resolve(row.parent, depth + 1) : {};
      const match = /^heading([1-9])$/i.exec(id);
      const outline = row.outline ?? (match ? Number(match[1]) - 1 : inherited.outline);
      const list = { ...inherited.list, ...definedList(row.list) };
      const value = { outline, list };
      inProgress.delete(id);
      effective.set(id, value);
      return value;
    }
    for (const [id, row] of all) if (row.type === 'paragraph') resolve(id, 1);
    return effective;
  }
  function definedList(list) {
    if (!list) return {};
    const { id, level } = list;
    return { ...(id !== undefined ? { id } : {}), ...(level !== undefined ? { level } : {}) };
  }
  function numbering(root) {
    const definitions = new Map(), instances = new Map();
    if (!root) return instances;
    const children = elements(root);
    wordKnown(children, ['abstractNum', 'num', 'numIdMacAtCleanup']);
    wordOne(children, 'numIdMacAtCleanup');
    for (const node of children.filter(node => is(node, W, 'abstractNum'))) {
      const id = integer(idAttr(node, 'abstractNumId'), 0, 2147483647), levelMap = new Map();
      requireFormat(!definitions.has(id));
      const entries = elements(node);
      wordKnown(entries, ['nsid', 'multiLevelType', 'tmpl', 'name', 'lvl']);
      for (const levelNode of entries.filter(node => is(node, W, 'lvl'))) {
        const level = integer(idAttr(levelNode, 'ilvl'), 0, 8);
        requireFormat(!levelMap.has(level));
        levelMap.set(level, listLevel(levelNode));
      }
      requireFormat(levelMap.size);
      definitions.set(id, levelMap);
    }
    for (const node of children.filter(node => is(node, W, 'num'))) {
      const id = String(integer(idAttr(node, 'numId'), 1, 2147483647)), entries = elements(node);
      wordKnown(entries, ['abstractNumId', 'lvlOverride']);
      const key = numberAttr(wordOne(entries, 'abstractNumId'), 'val', 0, 2147483647);
      requireFormat(!instances.has(id) && definitions.has(key));
      const levels = new Map(definitions.get(key)), modified = new Set();
      for (const override of entries.filter(node => is(node, W, 'lvlOverride'))) {
        const level = integer(idAttr(override, 'ilvl'), 0, 8);
        const parts = elements(override);
        wordKnown(parts, ['startOverride', 'lvl']);
        const custom = wordOne(parts, 'lvl'), start = wordOne(parts, 'startOverride');
        requireFormat((custom || start) && !modified.has(level) && (custom || levels.has(level)));
        if (custom) {
          requireFormat(integer(idAttr(custom, 'ilvl'), 0, 8) === level);
          levels.set(level, listLevel(custom));
        }
        if (start) levels.set(level, { ...levels.get(level), start: numberAttr(start, 'val', 0, 2147483647) });
        modified.add(level);
      }
      instances.set(id, levels);
    }
    return instances;
  }
  function listLevel(node) {
    const children = elements(node);
    wordKnown(children, ['start', 'numFmt', 'lvlText', 'lvlJc', 'suff', 'pPr', 'rPr', 'pStyle', 'isLgl', 'lvlRestart']);
    const formatNode = wordOne(children, 'numFmt'), format = formatNode && val(leaf(formatNode));
    const textNode = wordOne(children, 'lvlText'), label = textNode && val(leaf(textNode)), start = wordOne(children, 'start');
    requireFormat(/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(format ?? '') && typeof label === 'string' && label.length <= 128 &&
      !/[\x00-\x1f]/.test(label));
    const suffix = wordOne(children, 'suff'), restart = wordOne(children, 'lvlRestart'), legal = wordOne(children, 'isLgl');
    const suffixValue = suffix ? val(leaf(suffix)) : undefined, legalValue = legal ? val(leaf(legal)) : undefined;
    requireFormat(!suffix || ['tab', 'space', 'nothing'].includes(suffixValue));
    requireFormat(legalValue === undefined || ['true', 'false', '1', '0', 'on', 'off'].includes(legalValue));
    return { format, label, start: start ? numberAttr(start, 'val', 0, 2147483647) : 0,
      ...(suffix ? { suffix: suffixValue } : {}), ...(restart ? { restart: numberAttr(restart, 'val', 0, 9) } : {}),
      ...(legal ? { legal: legalValue === undefined || ['true', '1', 'on'].includes(legalValue) } : {}) };
  }

  function paragraph(node, state) {
    const children = elements(node);
    wordKnown(children, ['pPr', 'r', 'hyperlink', 'bookmarkStart', 'bookmarkEnd', 'proofErr']);
    const props = wordOne(children, 'pPr');
    requireFormat(!props || props === children[0]);
    const direct = paragraphProperties(props);
    const inherited = state.styles.get(direct.style);
    const builtin = direct.style && /^heading([1-9])$/i.exec(direct.style);
    const outline = direct.outline ?? inherited?.outline ?? (builtin ? Number(builtin[1]) - 1 : undefined);
    const list = { ...inherited?.list, ...definedList(direct.list) };
    const inlines = [];
    for (const item of children) {
      if (item.name === 'r') run(item, inlines, state);
      else if (item.name === 'bookmarkStart' || item.name === 'bookmarkEnd') bookmark(item, inlines, state);
      else if (item.name === 'hyperlink') {
        const anchor = idAttr(item, 'anchor'), lines = elements(item), content = [];
        requireFormat(bookmarkId.test(anchor ?? '') && Array.from(item.attrs.keys()).every(key =>
          ['anchor', 'history'].some(name => key === attrKey(W, name))));
        wordKnown(lines, ['r', 'proofErr']);
        for (const line of lines) {
          if (line.name === 'r') run(line, content, state);
          else leaf(line);
        }
        state.references.add(anchor);
        inlines.push({ kind: 'reference', anchor, inlines: content });
      } else if (item.name === 'proofErr') leaf(item);
    }
    if (list.id !== undefined && list.id !== '0') {
      const level = list.level ?? 0;
      const spec = state.numbering.get(list.id)?.get(level);
      requireFormat(spec);
      return { kind: 'listItem', list: { id: list.id, level, ...spec },
        ...(outline !== undefined && outline < 9 ? { level: outline + 1 } : {}), inlines };
    }
    requireFormat(list.id !== undefined || list.level === undefined);
    if (outline !== undefined && outline < 9) return { kind: 'heading', level: outline + 1, inlines };
    return { kind: 'paragraph', inlines };
  }
  function bookmark(node, inlines, state) {
    const id = String(numberAttr(node, 'id', 0, 2147483647));
    if (node.name === 'bookmarkStart') {
      const name = idAttr(node, 'name');
      requireFormat(bookmarkId.test(name ?? '') && !state.bookmarks.has(name) && !state.openMarks.has(id) &&
        !state.closedMarks.has(id) && !idAttr(node, 'colFirst') && !idAttr(node, 'colLast'));
      state.bookmarks.add(name);
      state.openMarks.add(id);
      inlines.push({ kind: 'bookmark', name });
    } else {
      requireFormat(state.openMarks.delete(id));
      state.closedMarks.add(id);
    }
  }
  function textInline(text, inlines, state) {
    bounded((state.text += text.length) <= limits.textUnits);
    let offset = 0;
    while (offset < text.length) {
      let last = inlines[inlines.length - 1];
      if (last?.kind !== 'text' || last.text.length === limits.textRunUnits) last = null;
      let stop = Math.min(text.length, offset + limits.textRunUnits - (last?.text.length ?? 0));
      if (stop < text.length && /[\uD800-\uDBFF]/.test(text[stop - 1])) stop--;
      if (stop === offset) {
        last = null;
        stop = Math.min(text.length, offset + limits.textRunUnits);
        if (stop < text.length && /[\uD800-\uDBFF]/.test(text[stop - 1])) stop--;
      }
      const fragment = text.slice(offset, stop);
      if (last) last.text += fragment;
      else inlines.push({ kind: 'text', text: fragment });
      offset = stop;
    }
  }
  function run(node, inlines, state) {
    const children = elements(node);
    wordKnown(children, ['rPr', 't', 'tab', 'br', 'cr', 'noBreakHyphen', 'softHyphen', 'lastRenderedPageBreak', 'drawing']);
    const props = wordOne(children, 'rPr');
    requireFormat(!props || props === children[0]);
    for (const part of children) {
      if (part.name === 't') {
        const preserve = readAttr(part, XML, 'space');
        requireFormat(part.content.every(piece => typeof piece === 'string') &&
          (preserve === undefined || ['preserve', 'default'].includes(preserve)));
        // Mantiene también los espacios explícitos de procesadores que no emiten xml:space.
        textInline(part.content.join(''), inlines, state);
      } else if (part.name === 'drawing') inlines.push(drawing(part, state));
      else if (part.name !== 'rPr') {
        leaf(part);
        const type = idAttr(part, 'type');
        if (part.name === 'br' && type !== undefined && type !== 'textWrapping') {
          requireFormat(['page', 'column'].includes(type));
          inlines.push({ kind: 'break', breakType: type });
        } else {
          const text = { tab: '\t', br: '\n', cr: '\n', noBreakHyphen: '\u2011', softHyphen: '\u00ad' }[part.name];
          if (text) textInline(text, inlines, state);
        }
      }
    }
  }
  function required(nodes, ns, name) {
    const node = one(nodes, ns, name);
    requireFormat(node);
    return node;
  }
  const unqualified = (node, name) => readAttr(node, '', name);
  function drawing(node, state) {
    const drawings = elements(node);
    known(drawings, WP, ['inline']);
    const inline = elements(required(drawings, WP, 'inline'));
    requireFormat(inline.every(child => child.ns === WP && ['extent', 'effectExtent', 'docPr', 'cNvGraphicFramePr'].includes(child.name) ||
      is(child, A, 'graphic')));
    const extent = leaf(required(inline, WP, 'extent')), docPr = leaf(required(inline, WP, 'docPr'));
    const docId = integer(unqualified(docPr, 'id'), 0, 2147483647);
    requireFormat(!state.drawingIds.has(docId));
    state.drawingIds.add(docId);
    const alt = unqualified(docPr, 'descr') ?? unqualified(docPr, 'title') ?? '';
    bounded(alt.length <= 1000 && (state.text += alt.length) <= limits.textUnits && ++state.imageUses <= limits.imageUses);
    const graphic = elements(required(inline, A, 'graphic'));
    known(graphic, A, ['graphicData']);
    const data = required(graphic, A, 'graphicData');
    requireFormat(unqualified(data, 'uri') === PIC);
    const pictures = elements(data);
    known(pictures, PIC, ['pic']);
    const picture = elements(required(pictures, PIC, 'pic'));
    known(picture, PIC, ['nvPicPr', 'blipFill', 'spPr']);
    one(picture, PIC, 'nvPicPr');
    one(picture, PIC, 'spPr');
    const fill = elements(required(picture, PIC, 'blipFill'));
    known(fill, A, ['blip', 'srcRect', 'stretch']);
    const rect = one(fill, A, 'srcRect');
    // Sólo la imagen completa; no se simula una transformación de recorte.
    requireFormat(!rect || Array.from(leaf(rect).attrs.values()).every(value => value === '0'));
    const stretch = one(fill, A, 'stretch');
    if (stretch) {
      const fillRect = elements(stretch);
      known(fillRect, A, ['fillRect']);
      const innerRect = one(fillRect, A, 'fillRect');
      requireFormat(!innerRect || Array.from(leaf(innerRect).attrs.values()).every(value => value === '0'));
    }
    const blip = required(fill, A, 'blip');
    // Algunas versiones escriben a:extLst con metadatos auxiliares.
    const extras = elements(blip);
    known(extras, A, ['extLst']);
    one(extras, A, 'extLst');
    const imageId = readAttr(blip, R, 'embed');
    requireFormat(state.images.has(imageId));
    state.usedImages.add(imageId);
    return { kind: 'image', imageId, alt,
      widthEmu: integer(unqualified(extent, 'cx'), 1, 100000000),
      heightEmu: integer(unqualified(extent, 'cy'), 1, 100000000) };
  }
  function table(node, state, depth) {
    bounded(depth <= limits.tableDepth);
    const children = elements(node);
    wordKnown(children, ['tblPr', 'tblGrid', 'tr']);
    wordOne(children, 'tblPr');
    const grid = wordOne(children, 'tblGrid'), rows = [];
    const gridCols = grid ? elements(grid) : null;
    if (gridCols) wordKnown(gridCols, ['gridCol']);
    const columnCount = gridCols?.length;
    requireFormat(columnCount === undefined || columnCount > 0);
    let priorMerges = new Map(), actualCols = columnCount;
    for (const row of children.filter(node => is(node, W, 'tr'))) {
      const parts = elements(row), cells = [], merges = new Map();
      wordKnown(parts, ['trPr', 'tblPrEx', 'tc']);
      const rowProps = wordOne(parts, 'trPr');
      if (rowProps) requireFormat(!elements(rowProps).some(child => child.ns === W && ['gridBefore', 'gridAfter'].includes(child.name)));
      wordOne(parts, 'tblPrEx');
      let offset = 0;
      for (const cell of parts.filter(node => is(node, W, 'tc'))) {
        bounded(++state.cells <= limits.tableCells);
        const inside = elements(cell), props = wordOne(inside, 'tcPr');
        wordKnown(inside, ['tcPr', 'p', 'tbl']);
        const values = props ? elements(props) : [];
        requireFormat(!wordOne(values, 'hMerge')); // w:gridSpan sí; codificación hMerge no.
        const span = wordOne(values, 'gridSpan'), merge = wordOne(values, 'vMerge');
        const colSpan = span ? numberAttr(span, 'val', 1, limits.tableCells) : 1;
        const verticalMerge = merge ? val(leaf(merge)) ?? 'continue' : undefined;
        requireFormat(!merge || verticalMerge === 'restart' ||
          verticalMerge === 'continue' && priorMerges.get(offset) === colSpan);
        if (merge) merges.set(offset, colSpan);
        offset += colSpan;
        bounded(offset <= limits.tableCells);
        const blocks = inside.filter(child => child !== props).map(child => bodyBlock(child, state, depth));
        requireFormat(blocks.length);
        cells.push({ colSpan, ...(verticalMerge ? { verticalMerge } : {}), blocks });
      }
      if (actualCols == null) actualCols = offset;
      requireFormat(cells.length && offset === actualCols);
      rows.push({ cells });
      priorMerges = merges;
    }
    requireFormat(rows.length);
    return { kind: 'table', columns: actualCols, rows };
  }
  function bodyBlock(node, state, depth) {
    bounded(++state.blocks <= limits.blocks);
    return node.name === 'p' ? paragraph(node, state) : table(node, state, depth + 1);
  }

  function parse(bytes) {
    const bag = snapshot(bytes), { entries, start } = zipDirectory(bag);
    locateZipMembers(bag, entries, start);
    beforeInflate(entries); // Todos los límites declarados por parte antes de leer una sola.
    const zipBudget = { blocks: limits.zipBlocks, work: limits.zipWork }, xmlBudget = { tokens: limits.xmlTokens };
    const read = name => readZipMember(bag, entries.get(name), zipBudget);
    const tree = name => xmlTree(read(name), xmlBudget);
    checkContentTypes(tree(TYPE_FILE), entries);
    const reached = new Set([TYPE_FILE, ROOT_RELS, MAIN_RELS]);
    relations(tree(ROOT_RELS), ROOT_RELS, entries, reached);
    const rels = relations(entries.has(MAIN_RELS) ? tree(MAIN_RELS) : null, MAIN_RELS, entries, reached);
    const parts = new Map(), byNameAssets = new Map();
    for (const [name, entry] of entries) {
      if (entry.directory) { read(name); continue; }
      requireFormat(reached.has(name));
      if (name === TYPE_FILE || name === ROOT_RELS || name === MAIN_RELS) continue;
      const part = PARTS.get(name);
      if (part) {
        const root = tree(name);
        requireFormat(is(root, part[1], part[2]));
        if ([MAIN, 'word/styles.xml', 'word/numbering.xml'].includes(name)) parts.set(name, root);
      } else {
        const mimeType = imageMime(name), bytes = read(name);
        byNameAssets.set(name, { mimeType, bytes, ...(mimeType === PNG ? checkPng(bytes) : checkJpeg(bytes)) });
      }
    }
    const images = new Map();
    for (const [id, name] of rels) if (byNameAssets.has(name)) images.set(id, byNameAssets.get(name));
    const children = elements(parts.get(MAIN));
    wordKnown(children, ['body']);
    const body = elements(required(children, W, 'body')), section = wordOne(body, 'sectPr');
    wordKnown(body, ['p', 'tbl', 'sectPr']);
    if (section) {
      requireFormat(body[body.length - 1] === section);
      wordKnown(elements(section), ['type', 'pgSz', 'pgMar', 'paperSrc', 'pgBorders', 'lnNumType', 'pgNumType',
        'cols', 'vAlign', 'titlePg', 'textDirection', 'bidi', 'rtlGutter', 'docGrid']);
    }
    const state = { styles: styles(parts.get('word/styles.xml')), numbering: numbering(parts.get('word/numbering.xml')),
      images, usedImages: new Set(), drawingIds: new Set(), bookmarks: new Set(), references: new Set(),
      openMarks: new Set(), closedMarks: new Set(), blocks: 0, cells: 0, text: 0, imageUses: 0 };
    const blocks = body.filter(node => node !== section).map(node => bodyBlock(node, state, 0));
    requireFormat(blocks.length && !state.openMarks.size && state.usedImages.size === images.size &&
      Array.from(state.references).every(anchor => state.bookmarks.has(anchor)));
    const assets = Array.from(images, ([id, image]) => ({ id, ...image, byteLength: image.bytes.length, digest: sha(image.bytes) }));
    return { bag, view: { schemaVersion: 1, digest: sha(bag), byteLength: bag.length, blocks,
      images: assets.map(({ bytes, ...metadata }) => metadata) }, assets };
  }
  function inspect(bytes) {
    return parse(bytes).view;
  }
  const targetKeys = ['reportId', 'sectionId', 'stageId'];
  const confirmationKeys = [...targetKeys, 'mode', 'digest', 'expectedRevision', 'operationId'];
  const revisionOk = value => Number.isSafeInteger(value) && value >= 0;
  function asRequest(value, confirm) {
    const keys = confirm ? confirmationKeys : targetKeys;
    need(value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).length === keys.length && keys.every(key => own(value, key)), 'WORD_INPUT');
    const request = {};
    for (const key of keys) request[key] = value[key];
    const identifiers = confirm ? [...targetKeys, 'operationId'] : targetKeys;
    need(identifiers.every(key => typeof request[key] === 'string' && safeId.test(request[key])), 'WORD_INPUT');
    if (confirm) need(request.mode === 'append' && typeof request.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(request.digest) && revisionOk(request.expectedRevision), 'WORD_INPUT');
    return Object.freeze(request);
  }
  function bindTarget(req) {
    return { reportId: req.reportId, sectionId: req.sectionId };
  }
  function staged(ports, actor, req) {
    const target = { ...bindTarget(req), stageId: req.stageId };
    const stage = ports.readStage(actor, target);
    need(stage && targetKeys.every(key => stage[key] === req[key]), 'WORD_STAGE');
    return stage.bytes;
  }
  function preview(ports, actor, request) {
    const req = asRequest(request, false);
    need(ports && typeof ports.readTarget === 'function' && typeof ports.readStage === 'function', 'WORD_PORT');
    const target = ports.readTarget(actor, bindTarget(req));
    const revision = target?.revision;
    need(revisionOk(revision), 'WORD_PORT');
    return { ...req, mode: 'append', expectedRevision: revision, ...inspect(staged(ports, actor, req)) };
  }
  function receiptFor(receipt, req) {
    need(receipt && receipt.binding && revisionOk(receipt.revision) && receipt.revision > req.expectedRevision &&
      Number.isInteger(receipt.blockCount) && receipt.blockCount >= 1 && receipt.blockCount <= limits.blocks &&
      Number.isInteger(receipt.imageCount) && receipt.imageCount >= 0 && receipt.imageCount <= limits.images, 'WORD_PORT');
    return { ...req, revision: receipt.revision, blockCount: receipt.blockCount, imageCount: receipt.imageCount };
  }
  function confirm(ports, actor, request) {
    const req = asRequest(request, true);
    need(ports && typeof ports.withAppendTransaction === 'function' && typeof ports.readStage === 'function', 'WORD_PORT');
    const agrees = binding => binding && confirmationKeys.every(key => binding[key] === req[key]);
    return ports.withAppendTransaction(actor, { ...bindTarget(req), operationId: req.operationId }, tx => {
      need(tx && revisionOk(tx.revision), 'WORD_PORT');
      if (tx.receipt != null) {
        need(agrees(tx.receipt.binding), 'WORD_OPERATION_CONFLICT');
        return receiptFor(tx.receipt, req);
      }
      need(tx.revision === req.expectedRevision, 'WORD_REVISION');
      need(typeof tx.appendBlocks === 'function', 'WORD_PORT');
      const parsed = parse(staged(ports, actor, req));
      need(parsed.view.digest === req.digest, 'WORD_DIGEST');
      const blocks = parsed.view.blocks.map((block, index) => ({ id: `${req.operationId}:${index}`,
        sourceOperationId: req.operationId, block }));
      const images = parsed.assets.map(asset => ({ ...asset, storageId: `${req.operationId}:image:${asset.id}`,
        bytes: signed(asset.bytes) }));
      const receipt = tx.appendBlocks({ schemaVersion: parsed.view.schemaVersion, binding: req, blocks, images });
      need(agrees(receipt?.binding) && receipt.blockCount === blocks.length && receipt.imageCount === images.length, 'WORD_PORT');
      return receiptFor(receipt, req);
    });
  }
  return Object.freeze({ limits, inspect, preview, confirm });
})();
