'use strict';

// Build-time wiring so Gmail exports render inserted charts and embedded
// images and package non-embeddable originals, while projecting section charts.
function patchFile(raw, name, replacements) {
  const crlf = raw.includes('\r\n');
  let content = raw.replace(/\r\n/g, '\n');
  if (crlf && raw.replace(/\r\n/g, '').includes('\n')) {
    throw new Error(`Finales de línea mixtos en ${name}.`);
  }
  for (const [label, before, after] of replacements) {
    const at = content.indexOf(before);
    if (at < 0 || content.indexOf(before, at + 1) !== -1) {
      throw new Error(`Ancla media-export ausente o ambigua en ${name}: ${label}.`);
    }
    content = content.slice(0, at) + after + content.slice(at + before.length);
  }
  return Buffer.from(crlf ? content.replace(/\n/g, '\r\n') : content);
}

function transformMediaExport(files) {
  if (!Array.isArray(files)) throw new Error('Se requiere la lista de archivos.');
  let sawWorkflow = false, sawProjection = false;
  const result = files.map(file => {
    if (file?.name === 'GmailWorkflow.gs') {
      sawWorkflow = true;
      return {
        ...file,
        bytes: patchFile(file.bytes.toString('utf8'), file.name, [[
          'export-media',
          `  const read = work => siacGmailInJournal_(runtime, token, 'exportDocument', payload, ({ state, access }) => {
    if (runtime.config.docsExport !== true || !access.source.documentLayout) siacNotFound_();
    if ([...access.source.sections.values()].some(section => section.wordImports?.length)) {
      siacFail_('EXPORT_UNAVAILABLE', 'La exportación privada aún no admite secciones con contenido Word importado.');
    }
    const model = siacWorkflowDocumentModel_(state, access.entry, access.edition, () => ({}));
    return work(model);
  });
  const model = read(value => value), digest = siacGmailDigest_(model);
  const reauthorize = () => read(value => { if (siacGmailDigest_(value) !== digest) siacNotFound_(); });
  const renderingModel = { ...model, sections: model.sections.map(section => ({ ...section, responsible: null })) };
  const edition = siacGoogleEditionView_(renderingModel, siacGmailPrivateIdentifiers_(config));
  const { format } = payload, output = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
  // Use the private shared rendering primitives. The DOMAIN HTTP/RPC feature
  // flag is deliberately not read; the Gmail runtime owns the export flag.
  let result;
  try {
    result = siacGmailRenderPrivateEdition_(runtime, format, edition, reauthorize);
  } catch (_) {
    reauthorize(); // A changed scope wins over any provider failure.
    siacFail_('EXPORT_UNAVAILABLE', 'No se pudo exportar la edición. Si se creó, puede haber quedado un documento privado.');
  }
  reauthorize();
  const byteLength = siacWorkspaceBase64Length_(result?.base64, SIAC_WORKSPACE_MAX_EXPORT_BYTES_);
  if (result?.mimeType !== output.mimeType || byteLength < 1 || byteLength > SIAC_WORKSPACE_MAX_EXPORT_BYTES_) {
    siacFail_('EXPORT_UNAVAILABLE', 'No se pudo verificar la exportación privada.');
  }
  const response = { filename: \`edicion-siac.\${format}\`, mimeType: output.mimeType, base64: result.base64 };
  reauthorize();
  return response;`,
          `  const read = work => siacGmailInJournal_(runtime, token, 'exportDocument', payload, ({ state, access }) => {
    if (runtime.config.docsExport !== true || !access.source.documentLayout) siacNotFound_();
    if ([...access.source.sections.values()].some(section => section.wordImports?.length)) {
      siacFail_('EXPORT_UNAVAILABLE', 'La exportación privada aún no admite secciones con contenido Word importado.');
    }
    const model = siacWorkflowDocumentModel_(state, access.entry, access.edition, () => ({}));
    return work(model, access.edition);
  });
  const initial = read((model, editionObj) => ({ model, editionObj }));
  const { model, editionObj } = initial, digest = siacGmailDigest_(model);
  const reauthorize = () => read(value => { if (siacGmailDigest_(value) !== digest) siacNotFound_(); });
  const renderingModel = { ...model, sections: model.sections.map(section => ({ ...section, responsible: null })) };
  const hasMedia = Boolean(editionObj?.snapshot?.charts?.length) ||
    model.evidenceIndex.some(item => item.kind === 'blob');
  if (hasMedia && typeof siac42ExportEditionMedia_ === 'function') {
    let packaged;
    try {
      packaged = siac42ExportEditionMedia_(runtime, token, payload, renderingModel, editionObj, reauthorize);
    } catch (_) {
      reauthorize();
      siacFail_('EXPORT_UNAVAILABLE', 'No se pudo exportar la edición con sus medios privados.');
    }
    reauthorize();
    const zipAllowed = packaged?.mimeType === 'application/zip' && packaged?.filename === 'edicion-siac.zip';
    const maxBytes = zipAllowed ? SIAC42_MEDIA_LIMITS_.package : SIAC_WORKSPACE_MAX_EXPORT_BYTES_;
    const expectedMime = zipAllowed ? 'application/zip' : SIAC_GOOGLE_EXPORT_FORMATS_.get(payload.format)?.mimeType;
    const len = siacWorkspaceBase64Length_(packaged?.base64, maxBytes);
    if (packaged?.mimeType !== expectedMime || len < 1 || len > maxBytes) {
      siacFail_('EXPORT_UNAVAILABLE', 'No se pudo verificar la exportación privada.');
    }
    reauthorize();
    return packaged;
  }
  const edition = siacGoogleEditionView_(renderingModel, siacGmailPrivateIdentifiers_(config));
  const { format } = payload, output = SIAC_GOOGLE_EXPORT_FORMATS_.get(format);
  let result;
  try {
    result = siacGmailRenderPrivateEdition_(runtime, format, edition, reauthorize);
  } catch (_) {
    reauthorize();
    siacFail_('EXPORT_UNAVAILABLE', 'No se pudo exportar la edición. Si se creó, puede haber quedado un documento privado.');
  }
  reauthorize();
  const byteLength = siacWorkspaceBase64Length_(result?.base64, SIAC_WORKSPACE_MAX_EXPORT_BYTES_);
  if (result?.mimeType !== output.mimeType || byteLength < 1 || byteLength > SIAC_WORKSPACE_MAX_EXPORT_BYTES_) {
    siacFail_('EXPORT_UNAVAILABLE', 'No se pudo verificar la exportación privada.');
  }
  const response = { filename: \`edicion-siac.\${format}\`, mimeType: output.mimeType, base64: result.base64 };
  reauthorize();
  return response;`,
        ]]),
      };
    }
    if (file?.name === 'GmailProjection.gs') {
      sawProjection = true;
      return {
        ...file,
        bytes: patchFile(file.bytes.toString('utf8'), file.name, [[
          'charts-dto',
          '      ...(section.wordImports?.length ? { wordImports: section.wordImports.map(({ author, ...item }) => JSON.parse(JSON.stringify(item))) } : {}) };',
          '      ...(section.wordImports?.length ? { wordImports: section.wordImports.map(({ author, ...item }) => JSON.parse(JSON.stringify(item))) } : {}),\n' +
            '      charts: (frozen ? (scope.edition?.snapshot?.charts ?? []) : [...(entry.workflow?.charts?.values() ?? [])].map(item => item.chart))\n' +
            '        .filter(chart => chart.sectionId === id)\n' +
            '        .map(chart => ({ chartId: chart.chartId, kind: chart.kind, title: text(chart.options?.title ?? \'\') })) };',
        ]]),
      };
    }
    return file;
  });
  if (!sawWorkflow || !sawProjection) throw new Error('Faltan fuentes GmailWorkflow/GmailProjection para media-export.');
  return result;
}

module.exports = { transformMediaExport };
