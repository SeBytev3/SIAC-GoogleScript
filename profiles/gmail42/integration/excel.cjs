'use strict';

function patch(source, file, replacements) {
  if (typeof source !== 'string') throw new Error(`SIAC 4.2: fuente requerida ausente: ${file}.`);
  const normalized = source.replace(/\r\n/g, '\n');
  for (const [before] of replacements) {
    const at = normalized.indexOf(before);
    if (at < 0 || normalized.indexOf(before, at + 1) !== -1) {
      throw new Error(`SIAC 4.2: ancla ausente o ambigua en ${file}: ${before.split('\n')[0].trim()}.`);
    }
  }
  return replacements.reduce((result, [before, after]) => result.replace(before, () => after), normalized);
}

// Build-time extension over transformRegistry output. Adds durable batch user
// staging/updates in the Gmail registry without granting access before bind.
function transformExcel(files) {
  if (!(files instanceof Map)) throw new Error('SIAC 4.2: se requiere Map de archivos para Excel.');
  const registry = patch(files.get('GmailRegistry.gs'), 'GmailRegistry.gs', [
    ["  observe: ['principalId', 'sub'], updateProfile: ['principalId', 'name'],",
      "  observe: ['principalId', 'sub'], updateProfile: ['principalId', 'name'], excelRosterBatch: ['changes', 'receipt'],"],
    ['      } else if (field === \'grants\') {',
      `      } else if (field === 'changes' || field === 'receipt') {
        if (typeof siac42ExcelRegistryInput_ !== 'function') siacGmailDeny_();
        input[field] = siac42ExcelRegistryInput_(field, value);
      } else if (field === 'grants') {`],
    ['    const p = { id, email, journalActorKey: `${id.toLowerCase()}@actors.siac.invalid`,\n' +
      "      status: 'pending', active: false, epoch: 0, observation: null, identity: null, grants: [], admission: null };",
      '    const p = { id, email, journalActorKey: `${id.toLowerCase()}@actors.siac.invalid`,\n' +
      "      status: 'pending', active: false, epoch: 0, version: 0, name: '', observation: null, identity: null, grants: [], intendedGrants: [], admission: null };"],
    ['    const fields = [...(create ? [\'principalId\'] : []), ...(issue ? [\'hash\', \'expiresAt\'] : [])];\n' +
      '    if (!siacGmailFields_(data, fields)) siacGmailDeny_();',
      `    const fields = action === 'excelRosterBatch' ? ['createdIds', 'actorEpoch'] :
      [...(create ? ['principalId'] : []), ...(issue ? ['hash', 'expiresAt'] : [])];
    if (!siacGmailFields_(data, fields)) siacGmailDeny_();`],
    ['    if (!p) siacGmailDeny_();',
      `    if (action === 'excelRosterBatch') {
      if (typeof siac42ExcelRegistryApply_ !== 'function') siacGmailDeny_();
      siac42ExcelRegistryApply_(view, event, { newPrincipal, owner, isAdmin });
      view.lastAt = at;
      view.laneRows[lane]++;
      view.receipts.set(id, { id, at, actor, epoch, action, input, principalId: actor, ordinal: view.receipts.size + 1,
        data: { createdIds: data.createdIds.map(item => ({ ...item })) } });
      return view.receipts.get(id);
    }
    if (!p) siacGmailDeny_();`],
    ['      if (action === \'bootstrapBind\') {\n        p.grants = [{ role: \'admin\' }];\n        view.bootstrapped = true;\n      }',
      `      if (action === 'bootstrapBind') {
        p.grants = [{ role: 'admin' }];
        view.bootstrapped = true;
      } else if (p.intendedGrants?.length) {
        p.grants = p.intendedGrants.map(grant => ({ ...grant }));
        p.intendedGrants = [];
      }`],
    ['    view.lastAt = at;\n    view.laneRows[lane]++;',
      '    p.version = (p.version ?? 0) + 1;\n    view.lastAt = at;\n    view.laneRows[lane]++;'],
    ['  function state(store) {\n    const view = { principals: new Map(), mailboxes: new Map(), subjects: new Map(),\n' +
      '      admissionHashes: new Set(), receipts: new Map(), candidate: null, bootstrapped: false, lastAt: 0,',
      '  function state(store) {\n    const view = { principals: new Map(), mailboxes: new Map(), subjects: new Map(),\n' +
      '      admissionHashes: new Set(), receipts: new Map(), excelReceipts: new Map(), candidate: null, bootstrapped: false, lastAt: 0,'],
    ['    if (action === \'preregister\' || action === \'bootstrapInvite\') {',
      `    if (action === 'bind') {
      const target = view.principals.get(input.principalId);
      const verifier = typeof authority?.validateExcelBind === 'function' ? authority.validateExcelBind : deps.validateExcelBind;
      if (target?.intendedGrants?.length && (typeof verifier !== 'function' ||
          verifier(store, target.intendedGrants.map(grant => ({ ...grant }))) !== true)) {
        siacGmailDeny_();
      }
    }
    if (action === 'excelRosterBatch') {
      data.createdIds = input.changes.filter(change => change.id === null).map(change => ({
        email: change.email, principalId: deps.random('registry-principal'),
      }));
      data.actorEpoch = epoch;
    }
    if (action === 'preregister' || action === 'bootstrapInvite') {`],
  ]);

  const workflow = patch(files.get('GmailWorkflow.gs'), 'GmailWorkflow.gs', [[
    "  if (action === 'siac42PlanningHistory' || action === 'siac42PlanningReports') {",
    `  if (['siac42UsersTemplate', 'siac42UsersPreview', 'siac42UsersPreviewEdit', 'siac42UsersApply'].includes(action)) {
    return siac42ExcelGateway_(runtime, action, payload, token);
  }
  if (action === 'siac42PlanningHistory' || action === 'siac42PlanningReports') {`,
  ]]);

  const next = new Map(files);
  next.set('GmailRegistry.gs', registry);
  next.set('GmailWorkflow.gs', workflow);
  return next;
}

module.exports = { transformExcel };
