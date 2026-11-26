'use strict';

// Patch only staged 4.2 copies. Validate every anchor before updating the map.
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

function patchRegistry41(source) {
  return patch(source, 'GmailRegistry.gs', [
    ["  observe: ['principalId', 'sub'],", "  observe: ['principalId', 'sub'], updateProfile: ['principalId', 'name'],"],
    ["      } else if (field === 'grants') {", `      } else if (field === 'name') {
        input.name = siac42PlanningName_(value);
      } else if (field === 'grants') {`],
    ["    } else if (action === 'setGrants') {", `    } else if (action === 'updateProfile') {
      if (!['pending', 'bound'].includes(p.status)) siacGmailDeny_();
      p.name = input.name;
    } else if (action === 'setGrants') {`],
    ['view.receipts.set(id, { id, actor, epoch, action, input, principalId: p.id, ordinal: view.receipts.size + 1 });',
      'view.receipts.set(id, { id, at, actor, epoch, action, input, principalId: p.id, ordinal: view.receipts.size + 1 });'],
  ]);
}

function patchProjection(source) {
  return patch(source, 'GmailProjection.gs', [[
    `function siacGmailRegistryDto_(view) {
  return { principals: [...view.principals.values()].map(p => ({
    ...siacGmailPersonDto_(p), status: p.status, grants: p.grants.map(grant =>
      siacWorkspaceProjectKeys_(grant, ['role', 'programId', 'reportId', 'sectionId'])),
    ...(p.status === 'pending' && p.observation ? { pendingSub: p.observation.sub } : {}),
  })) };
}`,
    `function siacGmailRegistryDto_(view, text) {
  return { principals: [...view.principals.values()].map(p => ({
    id: p.id, name: text(p.name ?? ''), email: p.email, status: p.status,
    grants: p.grants.map(grant => siac42PlanningGrantDto_(grant, text)),
    canBind: p.status === 'pending' && Boolean(p.observation),
  })) };
}`,
  ]]);
}

function patchWorkflow(source) {
  const mutations = "const SIAC_GMAIL_REGISTRY_MUTATIONS_ = new Set(['preregister', 'issueAdmission', 'bind', 'setGrants', 'suspend', 'restore', 'revoke']);";
  const authenticated = "  if (!siacGmailValue32_(token)) siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');";
  return patch(source, 'GmailWorkflow.gs', [
    [mutations, mutations.replace("'revoke'", "'revoke', 'updateProfile'")],
    ["        allowed = required = ['action', 'requestId', ...SIAC_GMAIL_REGISTRY_ACTION_FIELDS_[payload.action]];",
      `        const fields = payload.action === 'bind' ? ['principalId'] : SIAC_GMAIL_REGISTRY_ACTION_FIELDS_[payload.action];
        allowed = required = ['action', 'requestId', ...fields];`],
    [`function siacGmailRegistryRpc_(action, payload, runtime, token) {
  return runtime.transaction(store => {
    const registry = runtime.registry.state(store);
    const principal = siacGmailSession_(runtime, token, store, registry);
    siacGmailAuthorize_(null, registry, principal, action, payload);
    if (action === 'registryList') {
      const result = siacGmailRegistryDto_(registry);
      siacGmailSession_(runtime, token, store, registry);
      return result;
    }
    const receipt = runtime.registry.mutate(store, { id: principal.id, epoch: principal.epoch }, payload);
    const fresh = runtime.registry.state(store);
    const administrator = siacGmailSession_(runtime, token, store, fresh);
    siacGmailAuthorize_(null, fresh, administrator, action, payload);
    const result = siacWorkspaceProjectKeys_(receipt, ['requestId', 'action', 'principalId', 'ordinal', 'replayed']);
    if (payload.action === 'issueAdmission' && receipt.replayed === false && siacGmailValue32_(receipt.admissionCode) &&
        siacGmailClock_(receipt.expiresAt)) {
      result.admissionCode = receipt.admissionCode;
      result.expiresAt = receipt.expiresAt;
    }
    return result;
  });
}`, `function siacGmailRegistryRpc_(action, payload, runtime, token) {
  return siac42PlanningRpc_(runtime, action, payload, token);
}`],
    [authenticated, `${authenticated}
  if (action === 'siac42PlanningHistory' || action === 'siac42PlanningReports') {
    return siac42PlanningRpc_(runtime, action, payload, token);
  }`],
  ]);
}

function transformRegistry(files) {
  const runtime = files.get('GmailRuntime.gs');
  const lockedTransaction = `  function transaction(work) {
    requireConfig();
    workbook(); // Drive ACL requests are always outside ScriptLock.
    return siacWorkspaceWithLock_(() => withStore(requireConfig, work));
  }`;
  // There must already be a locked, write-capable transaction, not a
  // journal-only transaction that cannot append to the registry.
  patch(runtime, 'GmailRuntime.gs', [[lockedTransaction, lockedTransaction]]);
  const entries = [
    ['GmailRegistry.gs', patchRegistry41(files.get('GmailRegistry.gs'))],
    ['GmailProjection.gs', patchProjection(files.get('GmailProjection.gs'))],
    ['GmailWorkflow.gs', patchWorkflow(files.get('GmailWorkflow.gs'))],
  ];
  for (const entry of entries) files.set(...entry);
  return files;
}

module.exports = { transformRegistry, patchRegistry41 };
