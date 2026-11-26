'use strict';

const {
  MISSING_CONTENT, MISSING_ROWS, INCOMPLETE_TABLE,
  cleanText, escapeText, metadata, headingLevel, sectionDetails, documentStatus, editionReferences, editionTable, tableData,
} = require('./export-local-content.cjs');
const { zipStore } = require('./export-local-zip.cjs');

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const PACKAGE_NS = 'http://schemas.openxmlformats.org/package/2006';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DOCUMENT_CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
const COLORS = { navy: '002642', cyan: '00ACC9', green: '80BA27', gray: '5F5E5E' };
const CONTENT_WIDTH = 9467; // A4 width minus two 2.22 cm margins, in twips.

function paragraph(text, { style, bold, color, pageBreak } = {}) {
  const properties = (style ? `<w:pStyle w:val="${style}"/>` : '') + (pageBreak ? '<w:pageBreakBefore/>' : '');
  const runProperties = (bold ? '<w:b/>' : '') + (color ? `<w:color w:val="${color}"/>` : '');
  const runs = cleanText(text).split(/(\r\n|\r|\n|\t)/).map(part => {
    if (part === '\t') return '<w:tab/>';
    if (/^\r?\n$|^\r$/.test(part)) return '<w:br/>';
    return `<w:t xml:space="preserve">${escapeText(part)}</w:t>`;
  }).join('');
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}<w:r>${runProperties ? `<w:rPr>${runProperties}</w:rPr>` : ''}${runs}</w:r></w:p>`;
}

function stylesXml() {
  const sizes = [32, 28, 24, 22]; // Half points.
  const headings = sizes.map((size, index) => `
    <w:style w:type="paragraph" w:styleId="Heading${index + 1}">
      <w:name w:val="heading ${index + 1}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
      <w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="${index}"/></w:pPr>
      <w:rPr><w:b/><w:color w:val="${COLORS.navy}"/><w:sz w:val="${size}"/></w:rPr>
    </w:style>`).join('');
  return `${XML}<w:styles xmlns:w="${WORD_NS}">
    <w:docDefaults>
      <w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="Arial" w:cs="Arial"/><w:sz w:val="22"/><w:lang w:val="es-CO"/></w:rPr></w:rPrDefault>
      <w:pPrDefault><w:pPr><w:spacing w:after="120"/></w:pPr></w:pPrDefault>
    </w:docDefaults>
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
    <w:style w:type="paragraph" w:styleId="DraftStatus">
      <w:name w:val="Estado del borrador"/><w:basedOn w:val="Normal"/>
      <w:pPr><w:keepNext/><w:pBdr><w:left w:val="single" w:sz="24" w:space="6" w:color="${COLORS.green}"/></w:pBdr></w:pPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="Title">
      <w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
      <w:pPr>
        <w:keepNext/><w:keepLines/><w:pBdr><w:bottom w:val="single" w:sz="16" w:space="8" w:color="${COLORS.cyan}"/></w:pBdr>
        <w:spacing w:before="240" w:after="320"/>
      </w:pPr>
      <w:rPr><w:b/><w:color w:val="${COLORS.navy}"/><w:sz w:val="52"/></w:rPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="Caption">
      <w:name w:val="Caption"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/></w:pPr>
      <w:rPr><w:b/><w:color w:val="${COLORS.navy}"/></w:rPr>
    </w:style>${headings}
  </w:styles>`;
}

function logoDrawing() {
  const cx = 2322 * 2100;
  const cy = 246 * 2100;
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">
    <wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="Logo UCC" descr="Universidad Cooperativa de Colombia"/>
    <wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>
    <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
      <pic:pic>
        <pic:nvPicPr><pic:cNvPr id="0" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="rIdLogo"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
        <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
      </pic:pic>
    </a:graphicData></a:graphic>
  </wp:inline></w:drawing></w:r></w:p>`;
}

function wordTable(table) {
  const { columns, headers, rows } = tableData(table);
  const caption = cleanText(table.title).trim() ? paragraph(table.title, { style: 'Caption' }) : '';
  const limitations = table.headingNotice ? paragraph(table.headingNotice, { color: COLORS.gray }) : '';
  const notice = paragraph(!rows.length ? MISSING_ROWS : INCOMPLETE_TABLE, { color: COLORS.gray });
  if (!columns) return caption + notice;
  const width = Math.floor(CONTENT_WIDTH / columns);
  const grid = `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>`;
  const edge = tag => `<w:${tag} w:val="single" w:sz="4" w:color="${COLORS.gray}"/>`;
  const borders = `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(edge).join('')}</w:tblBorders>`;
  const rowXml = (row, header) => {
    const cells = row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${
      header ? `<w:shd w:val="clear" w:color="auto" w:fill="${COLORS.navy}"/>` : ''
    }</w:tcPr>${paragraph(cell, header ? { bold: true, color: 'FFFFFF' } : {})}</w:tc>`).join('');
    return `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells}</w:tr>`;
  };
  const body = (headers.length ? rowXml(headers, true) : '') + rows.map(row => rowXml(row, false)).join('');
  return `${caption}${limitations}<w:tbl><w:tblPr><w:tblW w:w="${width * columns}" w:type="dxa"/>${borders}</w:tblPr>${grid}${body}</w:tbl>${
    !rows.length || table.incomplete ? notice : ''
  }`;
}

function sectionXml(section, pageBreak, model, refs) {
  const heading = paragraph(section.heading, { style: `Heading${headingLevel(section.depth)}`, pageBreak });
  const details = sectionDetails(section).map(([label, value]) =>
    paragraph(`${label}: ${value}`, { color: COLORS.gray })).join('');
  const hasContent = cleanText(section.content).trim();
  const content = hasContent ? paragraph(section.content) : paragraph(MISSING_CONTENT, { color: COLORS.gray });
  const tables = (section.tables ?? []).map(table => wordTable(editionTable(table, section, model))).join('');
  return heading + details + content + tables + (refs.length
    ? paragraph('Referencias', { style: 'Caption' }) + refs.map(text => paragraph(text)).join('')
    : '');
}

function documentXml(model, logo) {
  const cover = (logo ? logoDrawing() : '') +
    paragraph(documentStatus(model), { style: 'DraftStatus', bold: true, color: COLORS.navy }) +
    paragraph(model.title, { style: 'Title' }) +
    metadata(model).map(([label, value]) => paragraph(`${label}: ${value ?? ''}`)).join('');
  const refs = editionReferences(model);
  const body = model.sections.map((section, index) => sectionXml(section, index === 0, model, refs.section(section))).join('');
  const annexes = model.notice
    ? paragraph('Índice de anexos', { style: 'Heading1' }) + (refs.index.length
      ? refs.index.map(text => paragraph(text)).join('') : paragraph('[Sin anexos vinculados]'))
    : '';
  return `${XML}<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}"
    xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
    xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
    <w:body>${cover}${body}${annexes}
      <w:sectPr><w:pgSz w:w="11907" w:h="16839"/><w:pgMar w:top="1220" w:right="1220" w:bottom="1220" w:left="1220" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>
    </w:body>
  </w:document>`;
}

function contentTypes(logo) {
  return `${XML}<Types xmlns="${PACKAGE_NS}/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    ${logo ? '<Default Extension="png" ContentType="image/png"/>' : ''}
    <Override PartName="/word/document.xml" ContentType="${DOCUMENT_CT}.document.main+xml"/>
    <Override PartName="/word/styles.xml" ContentType="${DOCUMENT_CT}.styles+xml"/>
  </Types>`;
}

function relationships(items) {
  return `${XML}<Relationships xmlns="${PACKAGE_NS}/relationships">${items.map(([id, type, target]) =>
    `<Relationship Id="${id}" Type="${REL_NS}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
}

function renderDocx(model, logo) {
  const relationshipsFromDocument = [['rIdStyles', 'styles', 'styles.xml']];
  if (logo) relationshipsFromDocument.push(['rIdLogo', 'image', 'media/logo.png']);
  const parts = [
    ['[Content_Types].xml', contentTypes(logo)],
    ['_rels/.rels', relationships([['rIdDocument', 'officeDocument', 'word/document.xml']])],
    ['word/document.xml', documentXml(model, logo)],
    ['word/styles.xml', stylesXml()],
    ['word/_rels/document.xml.rels', relationships(relationshipsFromDocument)],
  ];
  if (logo) parts.push(['word/media/logo.png', logo]);
  return zipStore(parts);
}

module.exports = { renderDocx };
