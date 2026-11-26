const SIAC_GOOGLE_EXPORT_FORMATS_ = new Map([
  ['docx', {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    signature: [0x50, 0x4b, 0x03, 0x04]
  }],
  ['pdf', { mimeType: 'application/pdf', signature: [0x25, 0x50, 0x44, 0x46, 0x2d] }]
]);
const SIAC_GOOGLE_DRIVE_FILES_ = 'https://www.googleapis.com/drive/v3/files/';
const SIAC_GOOGLE_EXPORT_NAVY_ = '#002642';
const SIAC_GOOGLE_EXPORT_GRAY_ = '#5F5E5E';
const SIAC_GOOGLE_EDITION_NOTICE_ = 'SOLO PILOTO — NO INSTITUCIONAL';
const SIAC_GOOGLE_EDITION_STATES_ = new Set(['Borrador', 'Devuelto', 'Enviado', 'Validado', 'Aprobado', 'Consolidado']);
const SIAC_GOOGLE_EDITION_LIMITS_ = { sections: 400, work: 12000, chars: 400000, bytes: 2 * 1024 * 1024 };
const SIAC_GOOGLE_EDITION_CUSTODY_URL_ = /(^|[^a-z0-9_.@/-])(?:https?:\/\/|\/\/)?(?:(?:drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com)\.?(?::\d+)?[/?#]|(?:www|drive)\.googleapis\.com\/(?:upload\/|download\/)?drive\/|docs\.googleapis\.com\/v1\/documents\/)[^\s<>"'`]*/gi;

// El caller autoriza a coordinación y entrega el modelo ya construido fuera del lock.
// Scopes adicionales: documents para DocumentApp.create y edición nativa (currentonly no
// sirve en la web app); drive.file para files.export del archivo creado por la app;
// script.external_request para UrlFetchApp. Activar solo tras validar OAuth y la API de
// Drive del proyecto. El flag no elimina scopes del consentimiento del manifiesto.
// Ruta SIAC 2: se conserva DocumentApp.create. El original queda en la cuenta
// ejecutora aun si falla el armado o la descarga; no se mueve, comparte ni borra.
function siacGoogleExport_(model, format) {
  const output = siacGoogleExportOutput_(format);
  return siacGoogleExportDocument_(output, format, 'borrador-siac',
    () => DocumentApp.create('borrador-siac'),
    (document, logo) => siacGoogleExportBuild_(document.getBody(), model, logo),
    'el borrador');
}

// Solo recibe el modelo exacto de workflowDocumentModel construido por el servidor.
// El caller verifica modo V4 y coordinación y libera el lock antes de llamar.
// createPrivateDocument() verifica propiedad y ACL antes de devolver el Document;
// no recibe valores del modelo, no tiene fallback y no se invoca antes del preflight.
// privateIdentifiers?: string[] solo de servidor: identificadores o URLs de custodia conocidos.
function siacGoogleEditionExport_(model, format, options) {
  const output = siacGoogleExportOutput_(format);
  if (typeof options?.createPrivateDocument !== 'function') {
    siacFail_('EXPORT_UNAVAILABLE', 'La custodia privada de Google no está configurada para la edición.');
  }
  const edition = siacGoogleEditionView_(model, options.privateIdentifiers);
  return siacGoogleExportDocument_(output, format, 'edicion-siac', () => options.createPrivateDocument(), (document, logo) => {
    siacGoogleExportBuild_(document.getBody(), edition, logo, true);
    siacGoogleExportParagraph_(document.addFooter(), SIAC_GOOGLE_EDITION_NOTICE_,
      siacGoogleExportStyle_(10, SIAC_GOOGLE_EXPORT_NAVY_, true));
  }, 'la edición', SIAC_GOOGLE_EDITION_LIMITS_.bytes, options.verifyPrivateDocument);
}

function siacGoogleWorkspaceDraftExport_(model, format, options) {
  const output = siacGoogleExportOutput_(format);
  if (typeof options?.createPrivateDocument !== 'function' || typeof options.verifyPrivateDocument !== 'function') {
    siacFail_('EXPORT_UNAVAILABLE', 'La custodia privada de Google no está configurada para el borrador.');
  }
  const draft = siacGoogleEditionView_(model, options.privateIdentifiers, true);
  return siacGoogleExportDocument_(output, format, 'borrador-siac', options.createPrivateDocument,
    (document, logo) => {
      siacGoogleExportBuild_(document.getBody(), draft, logo);
      siacGoogleExportParagraph_(document.addFooter(), SIAC_GOOGLE_EDITION_NOTICE_,
        siacGoogleExportStyle_(10, SIAC_GOOGLE_EXPORT_NAVY_, true));
    }, 'el borrador', SIAC_GOOGLE_EDITION_LIMITS_.bytes, options.verifyPrivateDocument);
}

function siacGoogleExportOutput_(format) {
  if (PropertiesService.getScriptProperties().getProperty('SIAC_GOOGLE_EXPORT_ENABLED') !== 'true') {
    siacFail_('EXPORT_UNAVAILABLE', 'La exportación de Google está deshabilitada en el piloto.');
  }
  const output = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
  if (!output) siacFail_('INVALID_INPUT', 'El formato de exportación debe ser docx o pdf.');
  return output;
}

function siacGoogleExportDocument_(output, format, basename, create, build, subject, maxBytes = Infinity, verifyPrivateDocument) {
  const logo = siacGoogleExportLogo_();
  try {
    const document = create();
    const id = document.getId();
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error('Identificador de documento inesperado.');
    }
    build(document, logo);
    document.saveAndClose();
    verifyPrivateDocument?.(id);
    const response = UrlFetchApp.fetch(
      `${SIAC_GOOGLE_DRIVE_FILES_}${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(output.mimeType)}`,
      {
        method: 'get',
        headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` },
        followRedirects: false,
        validateHttpsCertificates: true,
        muteHttpExceptions: true
      }
    );
    if (response.getResponseCode() !== 200) throw new Error('Respuesta de exportación no exitosa.');
    const bytes = response.getContent();
    if (bytes.length <= output.signature.length || !siacGoogleExportHasPrefix_(bytes, output.signature)) {
      throw new Error('Bytes de exportación no válidos.');
    }
    // Drive limita files.export a 10 MB; el puente V4 admite menos y no codifica el exceso.
    if (bytes.length <= maxBytes) {
      verifyPrivateDocument?.(id);
      return { mimeType: output.mimeType, base64: Utilities.base64Encode(bytes), filename: `${basename}.${format}` };
    }
  } catch (_) {
    // No se hace otro acceso a Drive ni se intenta limpiar el original tras fallar.
    siacFail_('EXPORT_UNAVAILABLE', `No se pudo exportar ${subject} en Google. Si se creó, puede haber quedado un documento privado en la cuenta ejecutora.`);
  }
  siacFail_('EXPORT_UNAVAILABLE', 'La descarga supera el límite del puente de exportación. El documento privado se conserva en la cuenta ejecutora.');
}

function siacGoogleExportHasPrefix_(bytes, prefix) {
  return bytes.length >= prefix.length && prefix.every((byte, index) => (bytes[index] & 0xff) === byte);
}

function siacGoogleExportLogo_() {
  try {
    const bytes = Utilities.base64Decode(siacDocumentLogoBase64_());
    // Firma PNG, longitud y tipo de IHDR y dimensiones fijas 2322 × 246.
    const pngHeader = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13,
      73, 72, 68, 82, 0, 0, 9, 18, 0, 0, 0, 246];
    if (siacGoogleExportHasPrefix_(bytes, pngHeader)) return Utilities.newBlob(bytes, 'image/png', 'logo-ucc.png');
  } catch (_) {
    // El recurso local es fijo; no se usa una imagen alternativa ni una URL.
  }
  siacFail_('EXPORT_UNAVAILABLE', 'El logo institucional de exportación no está disponible o no es válido.');
}

function siacGoogleExportText_(value) {
  return String(value ?? '').replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
}

function siacGoogleExportStyle_(size, color, bold = false, italic = false) {
  const attribute = DocumentApp.Attribute;
  return {
    [attribute.FONT_FAMILY]: 'Arial',
    [attribute.FONT_SIZE]: size,
    [attribute.FOREGROUND_COLOR]: color,
    [attribute.BOLD]: bold,
    [attribute.ITALIC]: italic
  };
}

function siacGoogleExportParagraph_(body, value, styles, heading) {
  const paragraph = body.appendParagraph(value);
  if (heading) paragraph.setHeading(heading);
  if (value && styles) paragraph.editAsText().setAttributes(styles);
}

function siacGoogleExportBuild_(body, model, logo, isEdition = false) {
  const heading = DocumentApp.ParagraphHeading;
  const sectionHeadings = [heading.HEADING1, heading.HEADING2, heading.HEADING3, heading.HEADING4];
  if (isEdition) sectionHeadings.push(heading.HEADING5, heading.HEADING6);
  const normal = siacGoogleExportStyle_(11, '#163347');
  const detail = siacGoogleExportStyle_(10, SIAC_GOOGLE_EXPORT_GRAY_);
  const notice = siacGoogleExportStyle_(10, SIAC_GOOGLE_EXPORT_NAVY_, true, true);
  const tableTitle = siacGoogleExportStyle_(11, SIAC_GOOGLE_EXPORT_NAVY_, true);
  const tableHeader = siacGoogleExportStyle_(11, '#FFFFFF', true);
  body.setHeadingAttributes(heading.NORMAL, normal);
  body.setHeadingAttributes(heading.TITLE, siacGoogleExportStyle_(24, SIAC_GOOGLE_EXPORT_NAVY_, true));
  sectionHeadings.forEach((style, index) => {
    body.setHeadingAttributes(style, siacGoogleExportStyle_(18 - (index * 2), SIAC_GOOGLE_EXPORT_NAVY_, true));
  });

  // DocumentApp.create usa página blanca. El PNG transparente se inserta sin tintes ni fondos de color.
  body.appendImage(logo).setWidth(387).setHeight(41); // 2322 / 6 × 246 / 6.
  siacGoogleExportParagraph_(body, siacGoogleExportText_(model.title), null, heading.TITLE);
  if (isEdition) {
    siacGoogleExportParagraph_(body, SIAC_GOOGLE_EDITION_NOTICE_, notice);
    siacGoogleExportParagraph_(body, model.pending ? 'BORRADOR PRELIMINAR' : 'INFORME COMPLETO (SEGÚN CONTENIDO)', notice);
  } else {
    siacGoogleExportParagraph_(body, 'BORRADOR — NO APROBADO', notice);
  }
  for (const [label, value] of [
    ['Programa', model.program], ['Macroestructura', model.macrostructure],
    ['Versión documental', model.documentYear], ['Año del informe', model.reportYear],
    ['Periodo', model.period], ['Fuente', model.source],
    ...(isEdition ? [
      ['Edición', model.editionId], ['Estado de la edición de prueba', model.editionState],
      ['Pendientes', `${model.pending} sección(es) con contenido o tablas incompletos`]
    ] : [])
  ]) {
    siacGoogleExportParagraph_(body, `${label}: ${siacGoogleExportText_(value).trim() || '—'}`, detail);
  }

  for (const section of model.sections) {
    const level = Number.isInteger(section.depth) ? Math.max(0, Math.min(section.depth, sectionHeadings.length - 1)) : 0;
    siacGoogleExportParagraph_(body, siacGoogleExportText_(section.heading), null, sectionHeadings[level]);
    for (const [label, value] of [['Responsable', section.responsible], ['Fecha límite', section.dueDate]]) {
      const text = siacGoogleExportText_(value).trim();
      if (text) siacGoogleExportParagraph_(body, `${label}: ${text}`, detail);
    }
    if (section.incomplete) siacGoogleExportParagraph_(body, '[Sección incompleta]', notice);
    const content = siacGoogleExportText_(section.content);
    if (content.trim()) {
      for (const line of content.split(/\r\n?|\n/)) siacGoogleExportParagraph_(body, line, normal);
    } else {
      siacGoogleExportParagraph_(body, '[Sin diligenciar]', notice);
    }

    for (const descriptor of section.tables) {
      siacGoogleExportParagraph_(body, siacGoogleExportText_(descriptor.title), tableTitle);
      if (isEdition && descriptor.headingNotice) siacGoogleExportParagraph_(body, descriptor.headingNotice, detail);
      siacGoogleExportTable_(body, descriptor, normal, tableHeader);
      if (!descriptor.rows.length) siacGoogleExportParagraph_(body, '[Sin filas diligenciadas]', notice);
      if (descriptor.incomplete) siacGoogleExportParagraph_(body, '[Tabla incompleta]', notice);
    }
    if (section.references.length) siacGoogleExportParagraph_(body, 'Referencias', tableTitle);
    for (const reference of section.references) {
      // Texto únicamente, sin crear vínculos ni cargar contenido de referencias.
      const text = [reference.title, reference.url].map(siacGoogleExportText_).filter(value => value.trim()).join(' — ');
      if (text) siacGoogleExportParagraph_(body, text, detail);
    }
  }
  if (isEdition) {
    siacGoogleExportParagraph_(body, 'Índice de anexos', null, heading.HEADING1);
    if (!model.annexIndex.length) siacGoogleExportParagraph_(body, '[Sin anexos vinculados]', notice);
    for (const label of model.annexIndex) siacGoogleExportParagraph_(body, label, detail);
  }
}

function siacGoogleExportTable_(body, descriptor, normal, header) {
  // El modelo de informe ya valida el ancho de los encabezados y de cada fila.
  const cells = [descriptor.headers, ...descriptor.rows].map(row => row.map(siacGoogleExportText_));
  const table = body.appendTable(cells);
  cells.forEach((row, rowIndex) => {
    row.forEach((value, columnIndex) => {
      const cell = table.getCell(rowIndex, columnIndex);
      if (rowIndex === 0) cell.setBackgroundColor(SIAC_GOOGLE_EXPORT_NAVY_);
      if (value) cell.editAsText().setAttributes(rowIndex === 0 ? header : normal);
    });
  });
}

function siacGoogleEditionInvalid_() {
  siacFail_('INVALID_INPUT', 'Se requiere un modelo documental válido de una edición SIAC.');
}

function siacGoogleEditionOverLimit_() {
  siacFail_('EXPORT_UNAVAILABLE', 'La edición supera el límite de tamaño o trabajo de la exportación en Google.');
}

function siacGoogleEditionBudget_() {
  let work = 0;
  let chars = 0;
  return {
    work(units) {
      work += units;
      if (work > SIAC_GOOGLE_EDITION_LIMITS_.work) siacGoogleEditionOverLimit_();
    },
    text(value) {
      if (typeof value !== 'string') siacGoogleEditionInvalid_();
      chars += value.length;
      if (chars > SIAC_GOOGLE_EDITION_LIMITS_.chars) siacGoogleEditionOverLimit_();
    }
  };
}

function siacGoogleEditionView_(model, privateIdentifiers, isDraft = false) {
  if (!siacObject_(model) || (!isDraft && !SIAC_GOOGLE_EDITION_STATES_.has(model.editionState)) ||
      !Array.isArray(model.sections) || !model.sections.length || (!isDraft && !Array.isArray(model.evidenceIndex))) {
    siacGoogleEditionInvalid_();
  }
  if (model.sections.length > SIAC_GOOGLE_EDITION_LIMITS_.sections) siacGoogleEditionOverLimit_();
  const budget = siacGoogleEditionBudget_();
  const { title, program, macrostructure, documentYear, reportYear, period, source, editionId, editionState } = model;
  if (!isDraft) siacGoogleEditionLogicalId_(editionId, budget);
  if ([documentYear, reportYear].some(year => year != null && !siacFourDigitYear_(year))) {
    siacGoogleEditionInvalid_();
  }
  const evidenceIndex = isDraft ? [] : model.evidenceIndex;
  budget.work(model.sections.length * 8 + evidenceIndex.length * 2);
  const redact = siacGoogleEditionRedactor_(model, privateIdentifiers, evidenceIndex);
  const visible = value => {
    budget.text(value);
    const projected = redact(siacGoogleExportText_(value));
    if (projected.length > value.length) budget.text(projected);
    return projected;
  };
  const cover = { title: visible(title), program: visible(program), macrostructure: visible(macrostructure),
    period: visible(period), source: visible(source ?? '') };
  const headings = new Map();
  for (const section of model.sections) {
    if (!siacObject_(section) || !section.id || headings.has(section.id) ||
        !Number.isInteger(section.depth) || section.depth < 0 ||
        typeof section.incomplete !== 'boolean' || !Array.isArray(section.tables) ||
        section.tables.length > SIAC_MAX_SECTION_TABLES_ ||
        !Array.isArray(section.references) || (!isDraft && !Array.isArray(section.evidenceReferences))) siacGoogleEditionInvalid_();
    budget.text(section.id);
    headings.set(section.id, visible(section.heading));
  }
  const annexes = siacGoogleEditionAnnexes_(evidenceIndex, headings, budget, visible);
  const sections = model.sections.map(section => {
    const { id, depth } = section;
    const heading = headings.get(id); // Includes the source numbering. Do not renumber with Docs lists.
    const responsible = visible(section.responsible ?? '');
    const dueDate = visible(section.dueDate ?? '');
    const content = visible(section.content);
    const breaks = /\r\n?|\n/g;
    while (breaks.test(content)) budget.work(2);
    const evidenceReferences = isDraft ? [] : section.evidenceReferences;
    budget.work(section.tables.length * 6 + (section.references.length + evidenceReferences.length) * 2);
    const tables = Array.from(section.tables, table => siacGoogleEditionTable_(table, heading, budget, visible));
    // The structured URL is still omitted. Allowed links in free text are text only.
    const references = Array.from(section.references, reference => ({ title: visible(reference?.title).trim() }));
    for (const reference of evidenceReferences) {
      const annex = annexes.get(siacGoogleEditionAnnexKey_(reference, budget));
      if (!annex || !annex.unprinted.delete(id)) siacGoogleEditionInvalid_();
      budget.text(annex.label);
      references.push({ title: annex.label });
    }
    const incomplete = section.incomplete === true || !content.trim() ||
      tables.some(table => table.incomplete);
    return { heading, depth, responsible, dueDate, content, incomplete, tables, references };
  });
  const annexIndex = Array.from(annexes.values(), annex => {
    if (annex.unprinted.size) siacGoogleEditionInvalid_();
    return annex.entry;
  });
  return { ...cover, documentYear, reportYear, ...(isDraft ? {} : { editionId, editionState }),
    pending: sections.filter(section => section.incomplete).length, sections, annexIndex };
}

function siacGoogleEditionRedactor_(model, privateIdentifiers, evidenceIndex) {
  const tokens = new Set();
  let chars = 0;
  const maxTokens = 1024;
  function add(value) {
    if (value == null || value === '') return;
    if (typeof value !== 'string') siacGoogleEditionInvalid_();
    if (value.length > 2048) siacGoogleEditionOverLimit_();
    const token = siacGoogleExportText_(value).trim();
    if (!token || tokens.has(token)) return;
    chars += token.length;
    if (tokens.size >= maxTokens || chars > 65536) siacGoogleEditionOverLimit_();
    tokens.add(token);
    // A structured Google access URL also declares its file ID in the standard path or query.
    if (token.match(SIAC_GOOGLE_EDITION_CUSTODY_URL_)?.[0] === token) {
      const fileId = token.match(/(?:\/(?:d|folders|files|documents)\/|[?&]id=)([A-Za-z0-9_-]{10,})(?=[/:?&#]|$)/)?.[1];
      if (fileId) add(fileId);
    }
  }
  if (privateIdentifiers !== undefined) {
    if (!Array.isArray(privateIdentifiers)) siacGoogleEditionInvalid_();
    if (privateIdentifiers.length > maxTokens) siacGoogleEditionOverLimit_();
    for (const token of privateIdentifiers) add(token);
  }
  // Only these known custody fields, never the journal, claims, or arbitrary IDs.
  for (const item of [model, ...evidenceIndex]) {
    for (const key of ['storageId', 'driveId', 'driveFileId', 'accessUrl', 'privateUrl', 'url']) {
      if (item && siacOwn_(item, key)) add(item[key]);
    }
  }
  const known = [...tokens].sort((a, b) => b.length - a.length)
    .map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const tokenPattern = known ? new RegExp(`(^|[^\\p{L}\\p{N}_-])(?:${known})(?![\\p{L}\\p{N}_-])`, 'gu') : null;
  return text => {
    const withoutLinks = text.replace(SIAC_GOOGLE_EDITION_CUSTODY_URL_, (match, before) =>
      `${before}[…]${match.match(/[),.;!?\]}]+$/)?.[0] ?? ''}`);
    return tokenPattern ? withoutLinks.replace(tokenPattern, '$1[…]') : withoutLinks;
  };
}

function siacGoogleEditionLogicalId_(value, budget) {
  budget.text(value);
  // Typed logical IDs are not custody tokens and must remain stable in the output.
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(value)) siacGoogleEditionInvalid_();
}

function siacGoogleEditionAnnexKey_(item, budget) {
  siacGoogleEditionLogicalId_(item?.evidenceId, budget);
  siacGoogleEditionLogicalId_(item?.versionId, budget);
  return JSON.stringify([item.evidenceId, item.versionId]);
}

function siacGoogleEditionAnnexes_(items, headings, budget, visible) {
  const annexes = new Map();
  for (const item of items) {
    const key = siacGoogleEditionAnnexKey_(item, budget);
    if (annexes.has(key) || !Array.isArray(item.sectionIds) || !item.sectionIds.length) siacGoogleEditionInvalid_();
    budget.work(item.sectionIds.length);
    const unprinted = new Set(item.sectionIds);
    if (unprinted.size !== item.sectionIds.length) siacGoogleEditionInvalid_();
    const links = item.sectionIds.map(id => {
      if (!headings.has(id)) siacGoogleEditionInvalid_();
      const heading = headings.get(id);
      budget.text(heading);
      return heading;
    });
    const title = visible(item.title).trim() || 'Anexo sin título visible';
    const label = `${title} (versión ${item.versionId})`;
    annexes.set(key, { label, unprinted, entry: `${label} — ${links.join(' · ')}` });
  }
  return annexes;
}

function siacGoogleEditionTable_(table, heading, budget, visible) {
  if (!siacObject_(table) || typeof table.incomplete !== 'boolean' ||
      !Array.isArray(table.headers) || !table.headers.length || table.headers.length > SIAC_MAX_TABLE_COLUMNS_ ||
      !Array.isArray(table.rows) || table.rows.length > SIAC_MAX_TABLE_ROWS_) siacGoogleEditionInvalid_();
  const title = visible(table.title);
  budget.work((1 + table.rows.length) * table.headers.length * 2);
  let hasPlaceholder = false;
  const headers = Array.from(table.headers, (value, index) => {
    const projected = visible(value);
    const cleaned = projected.trim();
    if (cleaned && !/^Columna \d+$/i.test(cleaned)) return projected;
    hasPlaceholder = true;
    return `Columna ${index + 1} — no identificada`;
  });
  let incomplete = table.incomplete === true || !table.rows.length;
  const rows = Array.from(table.rows, row => {
    if (!Array.isArray(row) || row.length !== headers.length) siacGoogleEditionInvalid_();
    return Array.from(row, cell => {
      const projected = visible(cell);
      if (!projected.trim()) incomplete = true;
      return projected;
    });
  });
  const headingNotice = hasPlaceholder ? `Contexto de la tabla: ${heading} · ${title}. ` +
    'Limitación: las celdas combinadas de la fuente se presentan aplanadas; se conserva la posición sin cabecera verificable.' : '';
  budget.text(headingNotice);
  return { title, headers, rows, incomplete, headingNotice };
}
