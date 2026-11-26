'use strict';

// Build-time Word import wiring for the 4.2 staging package.
function patch(source, file, replacements) {
  if (typeof source !== 'string') throw new Error(`Falta ${file} para integrar importación Word.`);
  const crlf = source.includes('\r\n');
  let content = source.replace(/\r\n/g, '\n');
  if (crlf && source.replace(/\r\n/g, '').includes('\n')) {
    throw new Error(`Finales de línea mixtos en ${file}.`);
  }
  for (const [label, before, after] of replacements) {
    const at = content.indexOf(before);
    if (at < 0 || content.indexOf(before, at + 1) !== -1) {
      throw new Error(`Ancla Word ausente o ambigua en ${file}: ${label}.`);
    }
    content = content.slice(0, at) + after + content.slice(at + before.length);
  }
  return Buffer.from(crlf ? content.replace(/\n/g, '\r\n') : content);
}

function transformWord(files) {
  if (!Array.isArray(files)) throw new Error('Se requiere la lista de archivos para Word.');
  const required = new Set(['Siac42Bridge.gs', 'Workflow.gs', 'GmailProjection.gs', 'GmailWorkflow.gs']);
  const seen = new Set();
  const next = files.map(file => {
    if (!required.has(file?.name)) return file;
    seen.add(file.name);
    const raw = Buffer.isBuffer(file.bytes) ? file.bytes.toString('utf8') : String(file.bytes);
    if (file.name === 'Siac42Bridge.gs') {
      return {
        ...file,
        bytes: patch(raw, file.name, [
          ['word-event', "  if (SIAC42_DEADLINE_RPC_.has(event.action)) return siac42ProjectDeadlineEvent_(state, event);",
            "  if (SIAC42_DEADLINE_RPC_.has(event.action)) return siac42ProjectDeadlineEvent_(state, event);\n" +
              "  if (event.action === 'siac42WordConfirm') return siac42ProjectWordEvent_(state, event);"],
          ['word-rpc', "  if (action === 'siac42DeadlineInbox') return siac42DeadlineInbox_(runtime, payload, token);",
            "  if (action === 'siac42DeadlineInbox') return siac42DeadlineInbox_(runtime, payload, token);\n" +
              "  if (action === 'siac42WordPreview' || action === 'siac42WordConfirm') {\n" +
              "    return siac42WordGateway_(runtime, action, payload, token);\n  }"],
        ]),
      };
    }
    if (file.name === 'Workflow.gs') {
      return {
        ...file,
        bytes: patch(raw, file.name, [
          ['word-completeness',
            '    return !assigned || !section.content.trim();',
            '    return !assigned || !(section.content.trim() || section.wordImports?.length);'],
          ['word-read-edition', "        return { ...section, savedTables: saved.tables ?? [], assignees: siacWorkflowAssignees_(saved),\n          ...(saved.guidance === undefined ? {} : { guidance: saved.guidance }) };",
            "        return { ...section, savedTables: saved.tables ?? [], assignees: siacWorkflowAssignees_(saved),\n" +
              "          ...(saved.guidance === undefined ? {} : { guidance: saved.guidance }),\n" +
              "          ...(saved.wordImports?.length ? { wordImports: JSON.parse(JSON.stringify(saved.wordImports.map(({ author, ...item }) => item))) } : {}) };"],
          ['word-authors', "  for (const { heads } of entry.workflow.evidence.values()) {\n    for (const version of heads.values()) authors.add(version.author);\n  }",
            "  for (const { heads } of entry.workflow.evidence.values()) {\n    for (const version of heads.values()) authors.add(version.author);\n  }\n" +
              "  for (const section of entry.sections.values()) {\n    for (const item of section.wordImports ?? []) if (item.author) authors.add(item.author);\n  }"],
        ]),
      };
    }
    if (file.name === 'GmailProjection.gs') {
      return {
        ...file,
        bytes: patch(raw, file.name, [[
          'word-dto',
          '      tables: tablesAt.get(id) ?? [], references, annexes: annexesAt.get(id) ?? [] };',
          '      tables: tablesAt.get(id) ?? [], references, annexes: annexesAt.get(id) ?? [],\n' +
            "      ...(section.wordImports?.length ? { wordImports: section.wordImports.map(({ author, ...item }) => JSON.parse(JSON.stringify(item))) } : {}) };",
        ]]),
      };
    }
    return {
      ...file,
      bytes: patch(raw, file.name, [[
        'word-export-guard',
        '  const read = work => siacGmailInJournal_(runtime, token, \'exportDocument\', payload, ({ state, access }) => {\n' +
          '    if (runtime.config.docsExport !== true || !access.source.documentLayout) siacNotFound_();',
        '  const read = work => siacGmailInJournal_(runtime, token, \'exportDocument\', payload, ({ state, access }) => {\n' +
          '    if (runtime.config.docsExport !== true || !access.source.documentLayout) siacNotFound_();\n' +
          '    if ([...access.source.sections.values()].some(section => section.wordImports?.length)) {\n' +
          "      siacFail_('EXPORT_UNAVAILABLE', 'La exportación privada aún no admite secciones con contenido Word importado.');\n    }",
      ]]),
    };
  });
  if (seen.size !== required.size) {
    const missing = [...required].filter(name => !seen.has(name));
    throw new Error(`Faltan archivos requeridos para integrar Word: ${missing.join(', ')}.`);
  }
  return next;
}

module.exports = { transformWord };
