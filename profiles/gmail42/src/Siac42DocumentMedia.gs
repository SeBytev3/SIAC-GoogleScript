const SIAC42_MEDIA_LIMITS_ = Object.freeze({
  charts: 16, annexes: 160, placements: 48, original: 1024 * 1024, originals: 6 * 1024 * 1024,
  imageEdge: 4096, imagePixels: 8000000, package: 8 * 1024 * 1024
});
function siac42MediaTypes_() {
  return new Map([
    ['image/png', ['png', SIAC42_PNG_SIGNATURE_]],
    ['image/jpeg', ['jpg', [255, 216, 255]]],
    ['application/pdf', ['pdf', [37, 80, 68, 70, 45]]],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', ['docx', [80, 75, 3, 4]]],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ['xlsx', [80, 75, 3, 4]]]
  ]);
}

function siac42MediaAuthorized_(reauthorize, work) {
  if (typeof reauthorize !== 'function') siacWorkspaceExportUnavailable_();
  reauthorize();
  try { return work(); } finally { reauthorize(); }
}

function siac42MediaEvidenceUnavailable_() {
  siacFail_('EVIDENCE_UNAVAILABLE', 'No se pudo verificar un original de esta edición.');
}

function siac42MediaRead_(model, item, signature, readEvidence, reauthorize) {
  const key = { editionId: model.editionId, evidenceId: item.evidenceId, versionId: item.versionId, sectionId: item.sectionIds[0] };
  return siac42MediaAuthorized_(reauthorize, () => {
    let resolved;
    try { resolved = readEvidence(key); } catch (_) { siac42MediaEvidenceUnavailable_(); }
    const { bytes, manifest } = resolved ?? {};
    if (manifest?.mimeType !== item.mimeType || manifest?.byteLength !== item.byteLength ||
        typeof manifest?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) siac42MediaEvidenceUnavailable_();
    const verified = siacWorkspaceDriveVerifiedBytes_(bytes, manifest, 'EVIDENCE_UNAVAILABLE');
    if (verified.length <= signature.length || !siacGoogleExportHasPrefix_(verified, signature)) siac42MediaEvidenceUnavailable_();
    return verified;
  });
}

// These are render limits, not the upload validator. The original was previously
// validated by the custody workflow and rechecked against its frozen manifest.
function siac42MediaImageSize_(bytes, mimeType) {
  const byte = i => bytes[i] & 255;
  const u16 = i => byte(i) * 256 + byte(i + 1);
  const u32 = i => u16(i) * 65536 + u16(i + 2);
  if (mimeType === 'image/png') {
    return bytes.length >= 24 && u32(8) === 13 && u32(12) === 0x49484452 ? [u32(16), u32(20)] : [];
  }
  if (mimeType !== 'image/jpeg') return [];
  for (let i = 2; i + 4 < bytes.length;) {
    if (byte(i++) !== 255) return [];
    while (i < bytes.length && byte(i) === 255) i++;
    const marker = byte(i++);
    if (marker === 0xda || marker === 0xd9 || i + 2 >= bytes.length) return [];
    const length = u16(i);
    if (length < 2 || i + length > bytes.length) return [];
    // Baseline and progressive JPEG; other JPEG variants go into the package.
    if (marker === 0xc0 || marker === 0xc2) return length >= 8 ? [u16(i + 5), u16(i + 3)] : [];
    i += length;
  }
  return [];
}

function siac42MediaEmbeddable_(bytes, mimeType) {
  const [width, height] = siac42MediaImageSize_(bytes, mimeType);
  return width > 0 && height > 0 && width <= SIAC42_MEDIA_LIMITS_.imageEdge && height <= SIAC42_MEDIA_LIMITS_.imageEdge &&
    width * height <= SIAC42_MEDIA_LIMITS_.imagePixels;
}

// Inputs: the frozen, server-resolved editorial model and chart snapshots for its
// sections; reauthorize() throws when that edition is no longer exportable.
// readEvidence({editionId,evidenceId,versionId,sectionId}) returns the exact
// frozen original {bytes,manifest:{mimeType,byteLength,sha256}} after checking scope.
// Returns an opaque, server-only plan. Do not serialize or accept it from a client.
function siac42PrepareDocumentMedia_(model, { charts = [], privateIdentifiers, readEvidence, reauthorize } = {}) {
  return siac42MediaAuthorized_(reauthorize, () => {
    const limits = SIAC42_MEDIA_LIMITS_, types = siac42MediaTypes_();
    if (!Array.isArray(charts) || charts.length > limits.charts) siacWorkspaceExportUnavailable_();
    if (Array.isArray(model?.evidenceIndex) && model.evidenceIndex.length > limits.annexes) siacWorkspaceExportUnavailable_();
    const view = siacGoogleEditionView_(model, privateIdentifiers);
    const redact = siacGoogleEditionRedactor_(model, privateIdentifiers, model.evidenceIndex);
    const positions = new Map(model.sections.map(({ id }) => [id, []]));
    const seenCharts = new Set();
    const draftCharts = Array.from(charts, chart => {
      const preview = siac42ChartPreview_(chart);
      if (!positions.has(chart.sectionId) || seenCharts.has(chart.chartId)) siac42ChartInvalid_();
      seenCharts.add(chart.chartId);
      return { chart, title: redact(preview.options.title) || 'Gráfico sin título' };
    });
    let totalOriginal = 0;
    for (const item of model.evidenceIndex) {
      if (item.kind === 'link') continue;
      if (item.kind !== 'blob' || typeof readEvidence !== 'function' || !types.has(item.mimeType) ||
          !Number.isSafeInteger(item.byteLength) || item.byteLength < 1 || item.byteLength > limits.original) siac42MediaEvidenceUnavailable_();
      totalOriginal += item.byteLength;
      if (totalOriginal > limits.originals) siacWorkspaceExportUnavailable_();
    }

    let placements = draftCharts.length;
    const originals = [];
    const annexes = model.evidenceIndex.map((item, index) => {
      const number = String(index + 1).padStart(3, '0');
      const title = redact(siacGoogleExportText_(item.title)).trim() || 'Anexo sin título visible';
      const entry = {
        number, evidenceId: item.evidenceId, versionId: item.versionId, title,
        sectionIds: item.sectionIds.slice(), disposition: 'reference'
      };
      let note = 'Solo referencia; no se descarga';
      if (item.kind === 'blob') {
        const [extension, signature] = types.get(item.mimeType);
        const bytes = siac42MediaRead_(model, item, signature, readEvidence, reauthorize);
        const basename = `anexo-${number}.${extension}`;
        const embed = siac42MediaEmbeddable_(bytes, item.mimeType);
        entry.mimeType = item.mimeType;
        entry.byteLength = item.byteLength;
        if (embed) {
          placements += item.sectionIds.length;
          if (placements > limits.placements) siacWorkspaceExportUnavailable_();
          const image = Utilities.newBlob(bytes, item.mimeType, basename);
          const caption = `Anexo ${number} · ${title} (versión ${item.versionId})`;
          item.sectionIds.forEach(id => positions.get(id).push({ image, caption }));
          entry.disposition = 'embedded';
          note = 'Imagen visible en las secciones indicadas';
        } else {
          entry.disposition = 'packaged';
          entry.filename = `anexos/${basename}`;
          originals.push(Utilities.newBlob(bytes, item.mimeType, entry.filename));
          note = `Original en el paquete: ${entry.filename}`;
        }
      }
      view.annexIndex[index] += ` — Anexo ${number}: ${note}`;
      return entry;
    });
    // Charts precede the evidence at the end of each exact section.
    for (const { chart, title } of draftCharts.slice().reverse()) {
      const image = siac42MediaAuthorized_(reauthorize, () => siac42ChartPng_(chart, redact));
      positions.get(chart.sectionId).unshift({ image, caption: `Gráfico · ${title}` });
    }
    return { view, bySection: Array.from(positions.values()), originals,
      index: { schemaVersion: 1, editionId: model.editionId, annexes } };
  });
}

// Semantic hook: observe real heading nodes emitted by 4.1, then insert in
// reverse order before the next heading. Matching is by model order, not text.
function siac42RenderEditionWithMedia_(body, plan, logo, reauthorize) {
  return siac42MediaAuthorized_(reauthorize, () => {
    const headings = [];
    const { ParagraphHeading } = DocumentApp;
    const sectionStyles = new Set(Array.from({ length: 6 }, (_, i) => ParagraphHeading[`HEADING${i + 1}`]));
    const tap = {
      setHeadingAttributes: (...args) => body.setHeadingAttributes(...args),
      appendImage: image => body.appendImage(image),
      appendTable: rows => body.appendTable(rows),
      appendParagraph(text) {
        const node = body.appendParagraph(text);
        return {
          setHeading(style) {
            node.setHeading(style);
            if (sectionStyles.has(style)) headings.push({ node, text });
          },
          editAsText: () => node.editAsText()
        };
      }
    };
    siacGoogleExportBuild_(tap, plan.view, logo, true);
    const { sections } = plan.view;
    if (headings.length !== sections.length + 1 || headings[sections.length].text !== 'Índice de anexos' ||
        sections.some(({ heading }, index) => headings[index].text !== siacGoogleExportText_(heading))) siacWorkspaceExportUnavailable_();
    reauthorize();
    for (let index = sections.length - 1; index >= 0; index--) {
      const placements = plan.bySection[index];
      if (!placements.length) continue;
      let cursor = body.getChildIndex(headings[index + 1].node);
      if (!Number.isInteger(cursor) || cursor < 0) siacWorkspaceExportUnavailable_();
      for (const { image, caption } of placements) {
        body.insertParagraph(cursor++, caption);
        const embedded = body.insertImage(cursor++, image);
        const width = embedded.getWidth(), height = embedded.getHeight();
        if (!(width > 0 && height > 0)) siacWorkspaceExportUnavailable_();
        const scale = Math.min(1, 550 / width, 380 / height);
        if (scale < 1) embedded.setWidth(Math.max(1, Math.round(width * scale))).setHeight(Math.max(1, Math.round(height * scale)));
        embedded.setAltTitle(caption).setAltDescription(caption);
      }
    }
  });
}

function siac42PackageEdition_(plan, format, documentBytes, reauthorize) {
  return siac42MediaAuthorized_(reauthorize, () => {
    const type = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
    if (!type || !Array.isArray(documentBytes) || documentBytes.length <= type.signature.length ||
        documentBytes.length > SIAC_GOOGLE_EDITION_LIMITS_.bytes ||
        !siacGoogleExportHasPrefix_(documentBytes, type.signature)) siacWorkspaceExportUnavailable_();
    const bytes = Array.from(documentBytes, byte => {
      if (!Number.isInteger(byte) || byte < -128 || byte > 255) siacWorkspaceExportUnavailable_();
      return (byte << 24) >> 24;
    });
    const members = [
      Utilities.newBlob(bytes, type.mimeType, `edicion-siac.${format}`),
      Utilities.newBlob(JSON.stringify(plan.index, null, 2), 'application/json', 'indice-anexos.json'),
      ...plan.originals,
    ];
    const limit = SIAC42_MEDIA_LIMITS_.package;
    if (members.reduce((total, member) => total + member.getBytes().length, 0) > limit) siacWorkspaceExportUnavailable_();
    const zip = Utilities.zip(members, 'edicion-siac.zip');
    const packed = zip.getBytes();
    if (zip.getContentType() !== 'application/zip' || packed.length <= 4 || packed.length > limit ||
        !siacGoogleExportHasPrefix_(packed, [80, 75, 3, 4])) siacWorkspaceExportUnavailable_();
    return zip;
  });
}
