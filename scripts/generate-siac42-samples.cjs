'use strict';

// Offline, deterministic examples. These show the formats and placement rules;
// they are not captures of a live Google Apps Script export.
const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { crc32, deflateSync } = require('node:zlib');
const { zipStore } = require('./export-local-zip.cjs');

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const OO = 'http://schemas.openxmlformats.org/';
const REL = `${OO}officeDocument/2006/relationships`;
const PKG = `${OO}package/2006`;
const MIME = 'application/vnd.openxmlformats-officedocument.';
const caption = value => ({ style: 'caption', value });
const title = value => ({ style: 'title', value });
const heading = value => ({ style: 'heading', value });
const text = value => ({ style: 'text', value });
const escapeXml = value => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]);

function relationships(items) {
  return `${XML}<Relationships xmlns="${PKG}/relationships">${items.map(([id, kind, target]) =>
    `<Relationship Id="${id}" Type="${REL}/${kind}" Target="${target}"/>`).join('')}</Relationships>`;
}

function contentTypes(parts, hasPng = false) {
  return `${XML}<Types xmlns="${PKG}/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    (hasPng ? '<Default Extension="png" ContentType="image/png"/>' : '') +
    parts.map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`).join('') + '</Types>';
}

function pngChunk(type, data) {
  const name = Buffer.from(type), header = Buffer.alloc(4), checksum = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([header, name, data, checksum]);
}

const WIDTH = 480, HEIGHT = 150;
const PALETTE = [[0, 93, 128], [185, 81, 12], [82, 114, 44], [126, 62, 108]];
const PAPER = [241, 246, 248], GRID = [202, 216, 223], AXIS = [80, 106, 121];

function raster(paint) {
  const pixels = Buffer.alloc(3 * WIDTH * HEIGHT);
  const rect = (x, y, width, height, color) => {
    for (let row = y; row < y + height; row++) {
      pixels.fill(Buffer.from(color), (row * WIDTH + x) * 3, (row * WIDTH + x + width) * 3);
    }
  };
  const circle = (x, y, radius, color) => {
    for (let dy = -radius; dy <= radius; dy++) {
      const dx = Math.floor(Math.sqrt(radius * radius - dy * dy));
      rect(x - dx, y + dy, 2 * dx + 1, 1, color);
    }
  };
  const line = (x0, y0, x1, y1, color) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    for (let step = 0; step <= steps; step++) {
      const t = step / steps;
      rect(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), 3, 3, color);
    }
  };
  rect(0, 0, WIDTH, HEIGHT, PAPER);
  paint({ rect, circle, line });
  const scanlines = Buffer.alloc((3 * WIDTH + 1) * HEIGHT); // filter 0 in each scanline
  for (let y = 0; y < HEIGHT; y++) pixels.copy(scanlines, y * (3 * WIDTH + 1) + 1, y * 3 * WIDTH, (y + 1) * 3 * WIDTH);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header[8] = 8; header[9] = 2; // 8-bit RGB
  return {
    pixels,
    png: Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(scanlines)), pngChunk('IEND', Buffer.alloc(0)),
    ]),
  };
}

function charts() {
  const axes = rect => {
    for (let y = 24; y < 126; y += 25) rect(44, y, 391, 1, GRID);
    rect(43, 24, 2, 102, AXIS);
    rect(44, 125, 391, 2, AXIS);
  };
  const bars = raster(({ rect }) => {
    axes(rect);
    [6, 9, 4].forEach((value, index) => rect(84 + index * 122, 125 - value * 10, 68, value * 10, PALETTE[index]));
  });
  const lines = raster(({ rect, circle, line }) => {
    axes(rect);
    const points = [3, 5, 4, 8].map((value, i) => [84 + i * 100, 125 - value * 10]);
    points.slice(1).forEach(([x, y], i) => line(...points[i], x, y, PALETTE[0]));
    points.forEach(([x, y]) => circle(x, y, 5, PALETTE[0]));
  });
  const pie = raster(({ rect }) => {
    const radius = 60;
    for (let y = -radius; y <= radius; y++) for (let x = -radius; x <= radius; x++) {
      if (x * x + y * y > radius * radius) continue;
      const angle = (Math.atan2(y, x) + Math.PI * 2.5) % (Math.PI * 2) / (Math.PI * 2);
      rect(212 + x, 75 + y, 1, 1, PALETTE[angle < 0.5 ? 0 : angle < 0.8 ? 1 : 2]);
    }
    [50, 30, 20].forEach((value, index) => rect(304, 46 + index * 26, value * 2, 12, PALETTE[index]));
  });
  const plate = raster(({ rect, circle }) => {
    rect(34, 22, 412, 106, GRID);
    rect(36, 24, 408, 102, [255, 255, 255]);
    rect(56, 41, 130, 68, PALETTE[0]);
    circle(121, 75, 20, [255, 255, 255]);
    [196, 156, 176].forEach((width, index) => rect(212, 49 + index * 20, width, 8, PALETTE[index + 1]));
  });
  return [bars, lines, pie, plate];
}

const STYLE = {
  title: { size: 25, color: '002642', bold: true, step: 37 },
  heading: { size: 18, color: '002642', bold: true, step: 29 },
  caption: { size: 11, color: '005D80', bold: true, step: 19 },
  text: { size: 11, color: '163347', step: 21 },
};
const IMAGE_WIDTH = 440, IMAGE_HEIGHT = IMAGE_WIDTH * HEIGHT / WIDTH;

function docx(pages, images) {
  const path = 'word/document.xml';
  const picture = ({ image, alt }) => {
    const id = image + 1, name = escapeXml(alt);
    const cx = IMAGE_WIDTH * 12700, cy = Math.round(IMAGE_HEIGHT * 12700);
    return `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${name}" descr="${name}"/>` +
      '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
      `<a:graphic><a:graphicData uri="${OO}drawingml/2006/picture"><pic:pic>` +
      `<pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="rIdImage${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  };
  const body = pages.map((page, pageIndex) => page.map((block, index) => {
    if (block.image !== undefined) return `<w:p>${picture(block)}</w:p>`;
    const style = STYLE[block.style];
    const props = (style.bold ? '<w:keepNext/>' : '') + (pageIndex && index === 0 ? '<w:pageBreakBefore/>' : '') +
      `<w:spacing w:after="${(style.step - style.size) * 10}"/>`;
    return `<w:p><w:pPr>${props}</w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>` +
      `${style.bold ? '<w:b/>' : ''}<w:color w:val="${style.color}"/><w:sz w:val="${style.size * 2}"/></w:rPr>` +
      `<w:t>${escapeXml(block.value)}</w:t></w:r></w:p>`;
  }).join('')).join('');
  const document = `${XML}<w:document xmlns:w="${OO}wordprocessingml/2006/main" xmlns:r="${REL}" ` +
    `xmlns:wp="${OO}drawingml/2006/wordprocessingDrawing" xmlns:a="${OO}drawingml/2006/main" xmlns:pic="${OO}drawingml/2006/picture">` +
    `<w:body>${body}<w:sectPr><w:pgSz w:w="11907" w:h="16839"/><w:pgMar w:top="1000" w:right="1000" ` +
    'w:bottom="1000" w:left="1000" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>';
  const imageParts = images.map((image, i) => [`media/imagen-${i + 1}.png`, image.png]);
  return zipStore([
    ['[Content_Types].xml', contentTypes([[path, `${MIME}wordprocessingml.document.main+xml`]], true)],
    ['_rels/.rels', relationships([['rIdDocument', 'officeDocument', path]])],
    [path, document],
    ['word/_rels/document.xml.rels', relationships(imageParts.map(([name], i) => [`rIdImage${i + 1}`, 'image', name]))],
    ...imageParts.map(([name, bytes]) => [`word/${name}`, bytes]),
  ]);
}

// PDF 1.4 with ordinary text operators, embedded RGB image XObjects and a
// classic xref. All fixture labels fit WinAnsi and the fixed A4 page width.
function pdf(pages, images = []) {
  const latin = value => Buffer.from(value, 'latin1');
  const stream = (dictionary, bytes) => Buffer.concat([
    latin(`<<${dictionary ? ` ${dictionary}` : ''} /Length ${bytes.length} >>\nstream\n`), bytes, latin('\nendstream'),
  ]);
  const objects = [null, null, null,
    latin('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    latin('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
  ];
  const add = bytes => objects.push(bytes) - 1;
  const imageIds = images.map(({ pixels }) => add(stream(
    `/Type /XObject /Subtype /Image /Width ${WIDTH} /Height ${HEIGHT} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
    deflateSync(pixels))));
  const pagesIds = pages.map(page => {
    let y = 782;
    const commands = [], resources = [];
    for (const block of page) {
      if (block.image !== undefined) {
        const name = `/Im${block.image + 1}`;
        const imageId = imageIds[block.image];
        if (!imageId) throw new Error(`Imagen sintética no disponible: ${name}`);
        resources.push(`${name} ${imageId} 0 R`);
        y -= IMAGE_HEIGHT;
        commands.push(`q ${IMAGE_WIDTH} 0 0 ${IMAGE_HEIGHT.toFixed(2)} 50 ${y.toFixed(2)} cm ${name} Do Q`);
        y -= 20;
        continue;
      }
      const style = STYLE[block.style], rgb = style.color.match(/../g).map(c => (parseInt(c, 16) / 255).toFixed(4)).join(' ');
      const label = block.value.replace(/[\\()]/g, '\\$&');
      commands.push(`BT /F${style.bold ? 2 : 1} ${style.size} Tf ${rgb} rg 50 ${y.toFixed(2)} Td (${label}) Tj ET`);
      y -= style.step;
    }
    const content = add(stream('', latin(commands.join('\n'))));
    return add(latin('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] ' +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << ${resources.join(' ')} >> >> /Contents ${content} 0 R >>`));
  });
  objects[1] = latin('<< /Type /Catalog /Pages 2 0 R >>');
  objects[2] = latin(`<< /Type /Pages /Count ${pagesIds.length} /Kids [${pagesIds.map(id => `${id} 0 R`).join(' ')}] >>`);
  const file = [latin('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')], xref = ['0000000000 65535 f '];
  let offset = file[0].length;
  objects.slice(1).forEach((body, index) => {
    xref.push(`${String(offset).padStart(10, '0')} 00000 n `);
    const object = Buffer.concat([latin(`${index + 1} 0 obj\n`), body, latin('\nendobj\n')]);
    file.push(object);
    offset += object.length;
  });
  file.push(latin(`xref\n0 ${objects.length}\n${xref.join('\n')}\ntrailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
  return Buffer.concat(file);
}

function xlsx(rows = []) {
  const book = 'xl/workbook.xml', grid = 'xl/worksheets/sheet1.xml';
  const columns = ['Nombre', 'Correo', 'Roles', 'Programa (ID)', 'Informe (ID)', 'Sección (ID)'];
  const sheetRows = [columns, ...rows].map((items, index) => `<row r="${index + 1}">${items.map((item, column) =>
    item === '' ? '' : `<c r="${'ABCDEF'[column]}${index + 1}" t="inlineStr"><is><t>${escapeXml(item)}</t></is></c>`).join('')}</row>`).join('');
  const ns = `${OO}spreadsheetml/2006/main`;
  return zipStore([
    ['[Content_Types].xml', contentTypes([[book, `${MIME}spreadsheetml.sheet.main+xml`], [grid, `${MIME}spreadsheetml.worksheet+xml`]])],
    ['_rels/.rels', relationships([['rId1', 'officeDocument', book]])],
    [book, `${XML}<workbook xmlns="${ns}" xmlns:r="${REL}"><sheets><sheet name="Usuarios" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', relationships([['rId1', 'worksheet', 'worksheets/sheet1.xml']])],
    [grid, `${XML}<worksheet xmlns="${ns}"><sheetData>${sheetRows}</sheetData></worksheet>`],
  ]);
}

function buildSampleFiles() {
  const images = charts();
  const figure = (image, alt, summary) => [caption(alt), { image, alt }, text(summary)];
  const notice = 'MUESTRA SINTÉTICA · NO INSTITUCIONAL';
  const pages = [
    [title('Edición SIAC 4.2'), caption(notice), text('Programa ficticio · Edición sintética v1 · Sin datos institucionales'),
      heading('1. Evolución de resultados'),
      ...figure(0, 'Gráfico · Barras', 'Grupos ficticios A, B y C: 6, 9 y 4 unidades.'),
      ...figure(1, 'Gráfico · Línea', 'Cuatro periodos ficticios: 3, 5, 4 y 8 unidades.')],
    [heading('2. Distribución'),
      ...figure(2, 'Gráfico · Circular', 'Distribución ficticia: azul 50 %, naranja 30 %, verde 20 %.'),
      ...figure(3, 'Anexo 001 · Lámina sintética (versión v1)', 'La imagen es visible en la sección; no se duplica en el ZIP.'),
      heading('Índice de anexos'), text('001 · Lámina sintética · Visible en la sección 2.'),
      text('002 · PDF de prueba · Original: anexos/anexo-002.pdf.')],
  ];
  const document = pdf(pages, images);
  const original = pdf([[title('Original sintético'), caption(notice), text('Anexo de prueba sin información institucional.')]]);
  const index = {
    schemaVersion: 1, editionId: 'edicion-sintetica-v1', annexes: [
      { number: '001', evidenceId: 'lamina-sintetica', versionId: 'v1', title: 'Lámina sintética',
        sectionIds: ['sec-2'], disposition: 'embedded', mimeType: 'image/png', byteLength: images[3].png.length },
      { number: '002', evidenceId: 'pdf-sintetico', versionId: 'v1', title: 'PDF de prueba', sectionIds: ['sec-2'],
        disposition: 'packaged', mimeType: 'application/pdf', byteLength: original.length, filename: 'anexos/anexo-002.pdf' },
    ],
  };
  return {
    'edicion-siac42.docx': docx(pages, images),
    'edicion-siac42.pdf': document,
    'edicion-siac42.zip': zipStore([
      ['edicion-siac.pdf', document], ['indice-anexos.json', JSON.stringify(index, null, 2)], [index.annexes[1].filename, original],
    ]),
    'original-sintetico.pdf': original,
    'plantilla-usuarios-siac42.xlsx': xlsx(),
    'usuarios-siac42.xlsx': xlsx([['Lectura ficticia', 'lectura@example.test', 'reader', 'programa-sintetico', '', '']]),
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !args[0].trim() || args[0].startsWith('-')) {
    console.error('Uso: node scripts/generate-siac42-samples.cjs <directorio-nuevo>');
    process.exitCode = 1;
  } else {
    try {
      const files = buildSampleFiles(), output = resolve(args[0]);
      mkdirSync(dirname(output), { recursive: true });
      mkdirSync(output); // An existing directory is never overwritten.
      for (const [name, bytes] of Object.entries(files)) {
        const filename = join(output, name);
        writeFileSync(filename, bytes, { flag: 'wx' });
        console.log(filename);
      }
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

module.exports = { buildSampleFiles };
