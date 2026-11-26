// Build-time only; the files emitted by the stage script do not load Node.
const { transformDeadlineClient } = require('./deadline-client.cjs');
const { transformRegistry } = require('./registry.cjs');

const REGISTRY_FILES = new Set(['GmailRegistry.gs', 'GmailProjection.gs', 'GmailWorkflow.gs', 'GmailRuntime.gs']);
const FACTOR9_TITLE = 'Factor 9 — Bienestar Institucional';

function replaceUnique(source, before, after, label) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + 1) !== -1) throw new Error(`Ancla ausente o ambigua: ${label}.`);
  return source.slice(0, start) + after + source.slice(start + before.length);
}

function changes(factor9Title) {
  // Only selection/creation reads this alias; replay uses the pinned nodes.
  // The unmodified synthetic catalog has no real Factor 9 to rename.
  const catalog = [
    ['catalog-new', 'function siacCatalog_() {', `function siacCatalog_() {
  return siac42CatalogRenameFactor9_(siac42CatalogBase_(), ${JSON.stringify(factor9Title.trim())});
}

function siac42CatalogBase_() {`],
  ];
  return new Map([
    ['Catalog.gs', catalog],
    ['Journal.gs', [
      ['event-version', '![1, 2].includes(event.v)', '![1, 2, 3].includes(event.v)'],
      ['replay-dispatch', '      else siacProjectWorkflowEvent_(state, event);',
        '      else if (event.v === 2) siacProjectWorkflowEvent_(state, event);\n      else siac42ProjectEvent_(state, event);'],
    ]],
    ['Domain.gs', [
      ['effective-assignments', `function siacAssignedSections_(entry, email) {
  return [...entry.sections.values()].filter(section => section.assignees
    ? section.assignees.includes(email) : section.assignee === email);
}`, `function siacAssignedSections_(entry, email, hierarchy = false) {
  return [...entry.sections.values()].filter(section => hierarchy
    ? siac42HierarchyAssigned_(entry, email, section.id)
    : section.assignees ? section.assignees.includes(email) : section.assignee === email);
}`],
    ]],
    ['Workflow.gs', [
      ['scope-mode', 'function siacWorkflowScope_(entry, actor) {', 'function siacWorkflowScope_(entry, actor, hierarchy = true) {'],
      ['scope-assignments', '    siacAssignedSections_(entry, actor.email)).map(section => section.id));',
        '    siacAssignedSections_(entry, actor.email, hierarchy)).map(section => section.id));'],
      ['workflow-command', 'input: siacWorkflowInput_(entry, action, payload) };',
        'input: siacWorkflowInput_(entry, action, payload, true) };'],
      ['workflow-input-mode', 'function siacWorkflowInput_(entry, action, raw) {',
        'function siacWorkflowInput_(entry, action, raw, extended = false) {'],
      ['workflow-content', "if (action === 'saveContent') return { sectionId, revision, content: siacContent_(raw.content) };",
        "if (action === 'saveContent') return { sectionId, revision, content: (extended ? siac42Content_ : siacContent_)(raw.content) };"],
      ['workflow-authorize', `function siacWorkflowAuthorize_(entry, action, input, actor, repeatAttach = false) {
  if (['workflowActivate', 'workflowAssign', 'assignSection'].includes(action)) {
    siacRequireCoordinator_(actor);
    return;
  }
  const scope = siacWorkflowScope_(entry, actor);
  if (SIAC_EVIDENCE_ACTIONS_.includes(action) || action === 'evidenceAttach') {
    siacEvidenceAuthorizeWrite_(entry, action, input, actor, scope, repeatAttach);`,
      `function siacWorkflowAuthorize_(entry, action, input, actor, repeatAttach = false, hierarchy = true) {
  if (['workflowActivate', 'workflowAssign', 'assignSection'].includes(action)) {
    siacRequireCoordinator_(actor);
    return;
  }
  const scope = siacWorkflowScope_(entry, actor, hierarchy);
  if (SIAC_EVIDENCE_ACTIONS_.includes(action) || action === 'evidenceAttach') {
    siacEvidenceAuthorizeWrite_(entry, action, input, actor, scope, repeatAttach, hierarchy);`],
      ['workflow-author-edit', '    if (!siacWorkflowAssignees_(entry.sections.get(input.sectionId)).includes(actor.email)) {',
        `    if (!(hierarchy ? siac42HierarchyAssigned_(entry, actor.email, input.sectionId) :
        siacWorkflowAssignees_(entry.sections.get(input.sectionId)).includes(actor.email))) {`],
      ['transition-mode', 'function siacWorkflowCheckTransition_(entry, edition, input, actor, { roster, getLayout } = {}) {',
        'function siacWorkflowCheckTransition_(entry, edition, input, actor, { roster, getLayout, hierarchy = false } = {}) {'],
      ['transition-complete', '    siacWorkflowRequireComplete_(entry, snapshot, getLayout);',
        '    siacWorkflowRequireComplete_(entry, snapshot, getLayout, hierarchy);'],
      ['completeness-mode', 'function siacWorkflowRequireComplete_(entry, snapshot, getLayout) {',
        'function siacWorkflowRequireComplete_(entry, snapshot, getLayout, hierarchy) {'],
      ['completeness', '    return !siacWorkflowAssignees_(section).length || !section.content.trim();',
        `    const assigned = hierarchy ? siacAssignedSectionsForRequirement_(entry, sections, id) :
      siacWorkflowAssignees_(section).length > 0;
    return !assigned || !section.content.trim();`],
      ['required-assignee-helper', 'function siacWorkflowPrevious_(entry, action, command, actor) {', `function siacAssignedSectionsForRequirement_(entry, sections, id) {
  const report = { report: entry.report, sections };
  // Use only historical assignment keys, not the current registry.
  const assigned = new Set([...sections.values()].flatMap(siacWorkflowAssignees_));
  return [...assigned].some(email => siac42HierarchyAssigned_(report, email, id));
}

function siacWorkflowPrevious_(entry, action, command, actor) {`],
      ['strict-new-input', '  const roster = context.actors;\n  if (action === \'workflowActivate\') {',
        '  siac42StrictCoreInput_(action, command.input);\n  const roster = context.actors;\n  if (action === \'workflowActivate\') {'],
      ['write-transition', '    { roster, getLayout: () => siacReportLayout_(entry, layouts) });',
        '    { roster, getLayout: () => siacReportLayout_(entry, layouts), hierarchy: true });'],
      ['write-version', '    v: 2, id: context.id(), at: context.now(), actor, action,',
        "    v: action === 'workflowActivate' ? 2 : 3, id: context.id(), at: context.now(), actor, action,"],
      ['validate-version', `  const isEvidence = SIAC_EVIDENCE_ACTIONS_.includes(action);
  if (!siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      event.v !== 2 || siacUuid_(event.id) !== event.id || siacEmail_(actor.email) !== actor.email ||`,
        `  const isEvidence = SIAC_EVIDENCE_ACTIONS_.includes(action);
  if (!siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      (event.v !== 2 && !(event.v === 3 && SIAC42_CORE_EVENT_ACTIONS_.has(action))) ||
      siacUuid_(event.id) !== event.id || siacEmail_(actor.email) !== actor.email ||`],
      ['replay-workflow-input', `  const input = siacWorkflowInput_(entry, action, action === 'assignSection' ? { ...raw, assignee: raw.assignees?.[0] } : raw);
  siacWorkflowAuthorize_(entry, action, input, actor);`, `  const hierarchy = event.v === 3;
  const input = siacWorkflowInput_(entry, action, action === 'assignSection' ? { ...raw, assignee: raw.assignees?.[0] } : raw, hierarchy);
  if (hierarchy) siac42StrictCoreInput_(action, input);
  siacWorkflowAuthorize_(entry, action, input, actor, false, hierarchy);`],
      ['replay-transition', 'siacWorkflowCheckTransition_(entry, edition, input, actor, { getLayout: () => layout });',
        'siacWorkflowCheckTransition_(entry, edition, input, actor, { getLayout: () => layout, hierarchy });'],
      ['domain-transition-dto', '        roster: context.actors, getLayout: () => siacReportLayout_(entry, () => context.documentLayouts ?? {})',
        '        roster: context.actors, hierarchy: true, getLayout: () => siacReportLayout_(entry, () => context.documentLayouts ?? {})'],
      ['evidence-authorize', `function siacEvidenceAuthorizeWrite_(entry, action, input, actor, scope, repeatAttach) {
  const mayWrite = sectionIds => actor.role === 'coordinator' ||
    sectionIds.every(id => scope.sectionIds.has(id) && siacWorkflowAssignees_(entry.sections.get(id)).includes(actor.email));`,
      `function siacEvidenceAuthorizeWrite_(entry, action, input, actor, scope, repeatAttach, hierarchy) {
  const mayWrite = sectionIds => actor.role === 'coordinator' ||
    sectionIds.every(id => scope.sectionIds.has(id) && (hierarchy ? siac42HierarchyAssigned_(entry, actor.email, id) :
      siacWorkflowAssignees_(entry.sections.get(id)).includes(actor.email)));`],
    ]],
    ['WorkspaceDrive.gs', [
      ['owner-inherited-permission-detail',
        `          (permission.permissionDetails !== undefined && (!Array.isArray(permission.permissionDetails) ||
            permission.permissionDetails.some(detail => detail?.inherited !== false))) ||`,
        `          (permission.permissionDetails !== undefined && (!Array.isArray(permission.permissionDetails) ||
            permission.permissionDetails.some(detail => detail?.inherited !== false &&
              !(file.driveId === undefined && file.ownedByMe === true && file.shared === false &&
                permission.type === 'user' && permission.role === 'owner' && detail?.inherited === true)))) ||`],
    ]],
    ['GmailRegistrySheets.gs', [
      ['developer-metadata-location-type',
        "          !siacGmailFields_(item.location, ['spreadsheet']) || item.location.spreadsheet !== true ||",
        `          item.location?.spreadsheet !== true ||
          (siacGmailOwn_(item.location, 'locationType') && item.location.locationType !== 'SPREADSHEET') ||
          Object.keys(item.location).some(key => !['spreadsheet', 'locationType'].includes(key)) ||`],
    ]],
    ['GmailCode.gs', [
      ['callback-input-pli', String.raw`function siacGmailCallbackInput_(e) {
  if (e?.pathInfo) siacGmailDeny_();
  const all = e?.parameters ?? {};
  const first = e?.parameter;
  if (!siacObject_(all) || (first !== undefined && !siacObject_(first))) siacGmailDeny_();
  const keys = Object.keys(all);
  if (first !== undefined && (!siacGmailFields_(first, keys) || keys.some(key => first[key] !== all[key]?.[0]))) {
    siacGmailDeny_();
  }
  if (!keys.length && !e?.queryString) return null;
  // Google can include these single-valued metadata parameters. They
  // never select an identity and are not used or rendered.
  const allowed = ['code', 'state', 'scope', 'authuser', 'prompt', 'hd', 'iss'];
  if (keys.some(key => !allowed.includes(key) || !Array.isArray(all[key]) || all[key].length !== 1 ||
      typeof all[key][0] !== 'string' || all[key][0].length > 2048 || /[\x00-\x1f\x7f]/.test(all[key][0]))) siacGmailDeny_();
  const state = siacOwn_(all, 'state') && all.state[0], code = siacOwn_(all, 'code') && all.code[0];
  if (!siacGmailValue32_(state) || !siacGmailAscii_(code, 2048)) siacGmailDeny_();
  return { code, state };
}`, String.raw`function siacGmailCallbackInput_(e) {
  if (e?.pathInfo) siacGmailDeny_();
  const all = e?.parameters ?? {};
  const first = e?.parameter;
  if (!siacObject_(all) || (first !== undefined && !siacObject_(first))) siacGmailDeny_();
  const keys = Object.keys(all);
  if (first !== undefined && (!siacGmailFields_(first, keys) || keys.some(key => first[key] !== all[key]?.[0]))) {
    siacGmailDeny_();
  }
  if (e?.queryString !== undefined && (typeof e.queryString !== 'string' || /[\x00-\x1f\x7f]/.test(e.queryString))) {
    siacGmailDeny_();
  }
  if (!keys.length && !e?.queryString) return null;
  if (keys.some(key => !Array.isArray(all[key]) || all[key].length !== 1 ||
      typeof all[key][0] !== 'string' || all[key][0].length > 2048 || /[\x00-\x1f\x7f]/.test(all[key][0]))) siacGmailDeny_();
  const isPlatformDigit = value => /^(?:0|[1-9][0-9]?)$/.test(value);
  if (siacOwn_(all, 'pli') && keys.every(key => key === 'pli' || key === 'authuser') &&
      isPlatformDigit(all.pli[0]) && (!siacOwn_(all, 'authuser') || isPlatformDigit(all.authuser[0]))) {
    if (e?.queryString !== undefined) {
      const parts = e.queryString.split('&');
      const seen = new Set();
      if (parts.length !== keys.length || parts.some(part => {
        const eq = part.indexOf('=');
        if (eq <= 0) return true;
        const k = part.slice(0, eq), v = part.slice(eq + 1);
        if (seen.has(k) || !siacOwn_(all, k) || v !== all[k][0]) return true;
        seen.add(k);
        return false;
      })) siacGmailDeny_();
    }
    return null;
  }
  // Google can include these single-valued metadata parameters. They
  // never select an identity and are not used or rendered.
  const allowed = ['code', 'state', 'scope', 'authuser', 'prompt', 'hd', 'iss'];
  if (keys.some(key => !allowed.includes(key))) siacGmailDeny_();
  const state = siacOwn_(all, 'state') && all.state[0], code = siacOwn_(all, 'code') && all.code[0];
  if (!siacGmailValue32_(state) || !siacGmailAscii_(code, 2048)) siacGmailDeny_();
  return { code, state };
}`],
    ]],
    ['GmailPolicy.gs', [
      ['author', `  return Boolean(section && siacGmailForReport_(entry, p, 'author', section.id) &&
    siacWorkflowAssignees_(section).includes(p.journalActorKey));`,
      '  return Boolean(section && siac42HierarchyAuthor_(entry, p, section.id));'],
      ['scope-source', '  const source = frozen ? edition.snapshot : entry;\n  const fullRole',
        '  const fullRole'],
      ['scope', `  const sectionIds = new Set(), binarySectionIds = new Set();
  const liveAuthor = !frozen && edition && siacWorkflowEditable_(edition);
  for (const section of source.sections.values()) {
    const author = (frozen || liveAuthor) && siacGmailAuthor_(entry, p, entry.sections.get(section.id)) &&
      (!frozen || siacGmailAuthor_(entry, p, section));
    const reader = frozen && siacGmailApproved_(edition) && siacGmailForReport_(entry, p, 'reader', section.id);
    if (fullRole || author || reader) sectionIds.add(section.id);
    if (fullRole || author) binarySectionIds.add(section.id);
  }
  return fullRole || sectionIds.size ? { entry, edition, source, frozen, fullRole, sectionIds, binarySectionIds } : null;`,
      '  return siac42HierarchyScope_(entry, p, edition, { frozen, fullRole });'],
      ['candidate-author-grant', "  return [...registry.principals.values()].filter(p => siacGmailForReport_(entry, p, 'author', section.id) &&",
        '  return [...registry.principals.values()].filter(p => siac42HierarchyAuthorGrant_(entry, p, section.id) &&'],
      ['roster-author-grant', "        (section && siacGmailForReport_(entry, p, 'author', section.id)) ||",
        '        (section && siac42HierarchyAuthorGrant_(entry, p, section.id)) ||'],
    ]],
    ['GmailProjection.gs', [
      ['transition-projection', '          roster: siacGmailRoster_(entry, registry, actor, options),',
        '          roster: siacGmailRoster_(entry, registry, actor, options), hierarchy: true,'],
      ['direct-edit-dto',
        '      canEdit: mayEdit, canEditMaterials, ...(mayEdit || capabilities.canAssign ? { revision } : {}),',
        '      canEdit: mayEdit, canDirectEdit: Boolean(mayEdit && siacGmailForReport_(entry, principal, \'author\', id) && siacWorkflowAssignees_(entry.sections.get(id)).includes(principal.journalActorKey)), canEditMaterials, ...(mayEdit || capabilities.canAssign ? { revision } : {}),'],
      ['table-chart-dto',
        '      tableTemplates: templates.map(({ table }) => ({ ...table, canEdit: canEditMaterials && writers.has(table.anchorId) })),',
        '      tableTemplates: templates.map(({ table }) => ({ ...table, canEdit: canEditMaterials && writers.has(table.anchorId), canChart: Boolean(canEditMaterials && writers.has(table.anchorId) && siacGmailForReport_(entry, principal, \'author\', id) && siacWorkflowAssignees_(entry.sections.get(id)).includes(principal.journalActorKey) && siacGmailForReport_(entry, principal, \'author\', table.anchorId) && siacWorkflowAssignees_(entry.sections.get(table.anchorId)).includes(principal.journalActorKey)) })),'],
    ]],
    ['GmailWorkflow.gs', [
      ['materials-receipt', "    const index = request.events.findIndex(event => event.v === 2 && event.id === eventId && event.action === 'saveMaterials' &&",
        "    const index = request.events.findIndex(event => [2, 3].includes(event.v) && event.id === eventId && event.action === 'saveMaterials' &&"],
      ['gateway-before-legacy', "  if (action === 'evidenceBlob') siacFail_('INVALID_ACTION', 'Operación no reconocida.');",
        `  if (typeof action === 'string' && /^siac42[A-Z]/.test(action)) return siac42Gateway_(runtime, action, payload, token);
  if (action === 'evidenceBlob') siacFail_('INVALID_ACTION', 'Operación no reconocida.');`],
    ]],
    ['GmailClient.html', [
      ['registry-no-display-sub', '      if (person.pendingSub) para(row, `Identificador observado: ${person.pendingSub}`);\n', ''],
      ['registry-can-bind', "      if (person.status === 'pending' && person.pendingSub) options.push(['bind', 'Vincular identidad observada']);",
        "      if (person.canBind === true) options.push(['bind', 'Vincular identidad observada']);"],
      ['registry-no-browser-sub', "          if (action.value === 'bind') values.sub = person.pendingSub;\n", ''],
      ['content-maxlength', "rows: 6, value: section.content, maxLength: 6000", "rows: 6, value: section.content, maxLength: 60000"],
      ['date-required-for-people', `      const date = field(f.fields, 'Vencimiento', 'dueDate', { type: 'date', value: section.dueDate ?? '' });
      submit(f, 'Guardar asignación', () => mutateReport(ctx, 'workflowAssign', command(ctx, flow, {
        sectionId: section.id, assignees: Array.from(list.selectedOptions, option => option.value), dueDate: date.value || null,
      })), ctx);`, `      const date = field(f.fields, 'Vencimiento (obligatorio si hay responsables)', 'dueDate',
        { type: 'date', value: section.dueDate ?? '' });
      const syncRequired = () => { date.required = list.selectedOptions.length > 0; };
      syncRequired();
      list.addEventListener('change', syncRequired);
      submit(f, 'Guardar asignación', () => {
        const assignees = Array.from(list.selectedOptions, option => option.value);
        if (assignees.length && !date.value) throw 'INVALID_INPUT';
        return mutateReport(ctx, 'workflowAssign', command(ctx, flow, {
          sectionId: section.id, assignees, dueDate: assignees.length ? date.value : null,
        }));
      }, ctx);`],
    ]],
  ]);
}

function transform(base, { factor9Title = FACTOR9_TITLE } = {}) {
  const pending = changes(factor9Title);
  const decoded = new Map();
  for (const file of base) {
    if (!pending.get(file.name)?.length && !REGISTRY_FILES.has(file.name)) continue;
    const raw = file.bytes.toString('utf8');
    if (!Buffer.from(raw).equals(file.bytes)) throw new Error(`UTF-8 inválido: ${file.name}.`);
    const crlf = raw.includes('\r\n');
    if (crlf && raw.replace(/\r\n/g, '').includes('\n')) throw new Error(`Finales de línea mixtos: ${file.name}.`);
    decoded.set(file.name, { text: raw.replace(/\r\n/g, '\n'), crlf });
  }
  const registry = transformRegistry(new Map([...decoded].filter(([name]) => REGISTRY_FILES.has(name))
    .map(([name, { text }]) => [name, text])));
  const files = base.map(file => {
    const patches = pending.get(file.name) ?? [];
    pending.delete(file.name);
    if (!decoded.has(file.name)) return file;
    const { text, crlf } = decoded.get(file.name);
    let content = registry.get(file.name) ?? text;
    for (const [label, before, after] of patches) {
      content = replaceUnique(content, before, after, `${file.name}:${label}`);
    }
    if (file.name === 'GmailClient.html') content = transformDeadlineClient(content);
    if (content === text) return file;
    return { ...file, bytes: Buffer.from(crlf ? content.replace(/\n/g, '\r\n') : content) };
  });
  if (pending.size) throw new Error(`Fuentes requeridas ausentes: ${[...pending.keys()].join(', ')}.`);
  return files;
}

module.exports = { transform };
