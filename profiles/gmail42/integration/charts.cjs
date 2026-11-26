'use strict';

// Build-time patch limited to Workflow.gs so frozen snapshots and author
// provenance track inserted charts without altering 4.1 sources.
function replaceUnique(source, before, after, label) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + 1) !== -1) {
    throw new Error(`Ancla de gráficos ausente o ambigua: ${label}.`);
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

function integrateCharts(files) {
  if (!Array.isArray(files)) throw new Error('Se requiere la lista de archivos para gráficos.');
  let patched = false;
  const result = files.map(file => {
    if (file?.name !== 'Workflow.gs') return file;
    patched = true;
    const raw = Buffer.isBuffer(file.bytes) ? file.bytes.toString('utf8') : String(file.bytes);
    const crlf = raw.includes('\r\n');
    let content = raw.replace(/\r\n/g, '\n');
    if (crlf && raw.replace(/\r\n/g, '').includes('\n')) {
      throw new Error('Finales de línea mixtos en Workflow.gs.');
    }
    content = replaceUnique(content,
      '  for (const { heads } of entry.workflow.evidence.values()) {\n    for (const version of heads.values()) authors.add(version.author);\n  }',
      '  for (const { heads } of entry.workflow.evidence.values()) {\n    for (const version of heads.values()) authors.add(version.author);\n  }\n' +
        '  for (const item of entry.workflow.charts?.values() ?? []) if (item.author) authors.add(item.author);',
      'siacWorkflowAuthors_');
    content = replaceUnique(content,
      '      evidence: siacEvidenceHeads_(entry.workflow)\n    };',
      '      evidence: siacEvidenceHeads_(entry.workflow),\n' +
        '      charts: [...(entry.workflow.charts?.values() ?? [])].map(item => JSON.parse(JSON.stringify(item.chart)))\n    };',
      'siacWorkflowProjectTransition_');
    return { ...file, bytes: Buffer.from(crlf ? content.replace(/\n/g, '\r\n') : content) };
  });
  if (!patched) throw new Error('Falta Workflow.gs para integrar gráficos.');
  return result;
}

module.exports = { integrateCharts };
