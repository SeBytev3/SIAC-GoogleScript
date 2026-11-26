'use strict';

const { deflateRawSync } = require('node:zlib');
const { zipStore } = require('../../scripts/export-local-zip.cjs');

const base = 'http://schemas.openxmlformats.org/';
const w = `${base}wordprocessingml/2006/main`;
const r = `${base}officeDocument/2006/relationships`;
const a = `${base}drawingml/2006/main`;
const wp = `${base}drawingml/2006/wordprocessingDrawing`;
const pic = `${base}drawingml/2006/picture`;
const wordMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
function segment(marker, data) {
  return Buffer.from([255, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data]);
}
const huff = id => [id, 1, ...Array(16).fill(0)];
const jpeg = Buffer.concat([
  Buffer.from([255, 216]), segment(219, [0, ...Array(64).fill(1)]),
  segment(192, [8, 0, 1, 0, 1, 1, 1, 17, 0]), segment(196, [...huff(0), ...huff(16)]),
  segment(218, [1, 1, 0, 0, 63, 0]), Buffer.from([63, 255, 217])
]);
const p = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const image = id => `<w:r><w:drawing><wp:inline><wp:extent cx="1000" cy="2000"/>` +
  `<wp:docPr id="${id.slice(1)}" name="Picture" descr="Gráfica"/>` +
  `<a:graphic><a:graphicData uri="${pic}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Imagen"/>` +
  `<pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch>` +
  `</pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
const rel = (id, type, target, mode = '') =>
  `<Relationship Id="${id}" Type="${r}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`;
const relationships = inner => `<Relationships xmlns="${base}package/2006/relationships">${inner}</Relationships>`;

function deflatedZip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const raw = Buffer.from(value), nameBytes = Buffer.from(name), packed = deflateRawSync(raw);
    const baseZip = zipStore([[name, raw]]);
    const local = Buffer.from(baseZip.subarray(0, 30));
    const record = Buffer.from(baseZip.subarray(30 + nameBytes.length + raw.length, -22 - nameBytes.length));
    local.writeUInt16LE(0x0808, 6);
    local.writeUInt16LE(8, 8);
    local.fill(0, 14, 26);
    record.writeUInt16LE(0x0808, 8);
    record.writeUInt16LE(8, 10);
    record.writeUInt32LE(packed.length, 20);
    record.writeUInt32LE(offset, 42);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    record.copy(descriptor, 4, 16, 28);
    locals.push(local, nameBytes, packed, descriptor);
    central.push(record, nameBytes);
    offset += local.length + nameBytes.length + packed.length + descriptor.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

function docx({
  body = p('Síntesis'), documentRels = '', extra = [], overrides = '', stored = false,
  mainRels = rel('r1', 'officeDocument', 'word/document.xml'), editMain = x => x
} = {}) {
  const entries = [
    ['[Content_Types].xml', `<Types xmlns="${base}package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>' +
      `<Override PartName="/word/document.xml" ContentType="${wordMime}.document.main+xml"/>${overrides}</Types>`],
    ['_rels/.rels', relationships(mainRels)],
    ['word/document.xml', editMain(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="${w}" xmlns:r="${r}" xmlns:a="${a}" xmlns:wp="${wp}" xmlns:pic="${pic}">` +
      `<w:body>${body}<w:sectPr/></w:body></w:document>`)],
    ...(documentRels ? [['word/_rels/document.xml.rels', relationships(documentRels)]] : []), ...extra
  ];
  return (stored ? zipStore : deflatedZip)(entries);
}

function rich() {
  return docx({
    body: `<w:p><w:pPr><w:pStyle w:val="Capitulo"/></w:pPr>` +
      '<w:bookmarkStart w:id="1" w:name="Inicio"/><w:r><w:t>Autoevaluación &amp; 𝄞</w:t></w:r>' +
      '<w:bookmarkEnd w:id="1"/></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr>' +
      '<w:r><w:t>Dato</w:t><w:tab/><w:t>final</w:t><w:br/></w:r></w:p>' +
      '<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr>' +
      `<w:tc>${p('A')}</w:tc><w:tc>${p('B')}</w:tc></w:tr></w:tbl>` +
      `<w:p><w:hyperlink w:anchor="Inicio"><w:r><w:t>Regresar</w:t></w:r></w:hyperlink>${image('i2')}${image('i3')}</w:p>`,
    documentRels: rel('s', 'styles', 'styles.xml') + rel('n', 'numbering', 'numbering.xml') +
      rel('i2', 'image', 'media/plot.png') + rel('i3', 'image', '/word/media/photo.jpeg'),
    overrides: `<Override PartName="/word/styles.xml" ContentType="${wordMime}.styles+xml"/>` +
      `<Override PartName="/word/numbering.xml" ContentType="${wordMime}.numbering+xml"/>`,
    extra: [
      ['word/styles.xml', `<w:styles xmlns:w="${w}"><w:style w:type="paragraph" w:styleId="Capitulo">` +
        '<w:name w:val="Capítulo"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style></w:styles>'],
      ['word/numbering.xml', `<w:numbering xmlns:w="${w}"><w:abstractNum w:abstractNumId="0">` +
        '<w:lvl w:ilvl="1"><w:start w:val="2"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/>' +
        '</w:lvl></w:abstractNum><w:num w:numId="2"><w:abstractNumId w:val="0"/></w:num></w:numbering>'],
      ['word/media/plot.png', png], ['word/media/photo.jpeg', jpeg]
    ]
  });
}

module.exports = { docx, rich, rel, p, w, wordMime, image, png, jpeg };
