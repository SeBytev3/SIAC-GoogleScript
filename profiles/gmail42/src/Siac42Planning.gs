// Server-only Planning port layered over the Gmail roster's existing lock.
function siac42PlanningName_(value) {
  if (typeof value !== 'string' || value.length > 512 || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value)) {
    siacGmailDeny_();
  }
  const name = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (!name || name.length > 150 || /^[=+\-@]/.test(name)) siacGmailDeny_();
  return name;
}

function siac42PlanningGrantDto_(grant, text) {
  const { role, programId, reportId, sectionId } = grant;
  return { role, ...(programId === undefined ? {} : { programId: text(programId) }),
    ...(reportId === undefined ? {} : { reportId: text(reportId) }),
    ...(sectionId === undefined ? {} : { sectionId: text(sectionId) }) };
}

function siac42PlanningAdmin_(runtime, token, store, view) {
  const principal = siacGmailSession_(runtime, token, store, view);
  if (!siacGmailGrant_(principal, 'admin')) siacNotFound_();
  return principal;
}

function siac42PlanningJournal_(runtime, store) {
  // The caller already owns ScriptLock. The Sheets loader verifies the
  // durable journal without acquiring another lock or granting report access.
  if (typeof runtime.planningJournal === 'function') return runtime.planningJournal(store);
  const { events } = siacWorkspaceLoadJournal_(siacWorkspaceJournalConfig_(runtime.config), false);
  return siacReplay_(events);
}

// The caller normalizes the grant with siacGmailRegistryGrants_ first.
function siac42PlanningGrantExists_(state, grant) {
  const { programId, reportId, sectionId } = grant;
  if (state.programs.get(programId)?.id !== programId) return false;
  if (reportId === undefined) return true;
  const entry = state.reports.get(reportId);
  const report = siac42HierarchyReport_(entry, programId, reportId);
  return Boolean(report && (sectionId === undefined || siac42HierarchyPath_(report, entry.sections, sectionId)));
}

function siac42PlanningReports_(state, text) {
  const programs = [...state.programs.values()].map(program => ({ id: program.id, name: text(program.name) }));
  const reports = [];
  for (const [reportId, entry] of state.reports) {
    const report = siac42HierarchyReport_(entry, undefined, reportId);
    if (!report || state.programs.get(report.programId)?.id !== report.programId) continue;
    const sections = [];
    for (const [sectionId, section] of entry.sections) {
      if (!siac42HierarchyPath_(report, entry.sections, sectionId)) continue;
      sections.push({ id: sectionId, parentId: section.parentId, title: text(section.title) });
    }
    reports.push({ id: reportId, programId: report.programId, title: text(report.title), sections });
  }
  return { programs, reports };
}

function siac42PlanningHistory_(view, payload, text) {
  const principalId = siacOwn_(payload, 'principalId') ? payload.principalId : undefined;
  if (principalId !== undefined && !view.principals.has(principalId)) siacNotFound_();
  const allowed = new Set(['bootstrapInvite', 'bootstrapBind', 'bootstrapCancel', 'recoverAdminAdmission',
    'preregister', 'issueAdmission', 'bind', 'updateProfile', 'setGrants', 'suspend', 'restore', 'revoke',
    'excelRosterBatch']);
  const items = [];
  for (const event of view.receipts.values()) {
    const { at, action, principalId: id, input, data } = event;
    if (!allowed.has(action)) continue;
    if (action === 'excelRosterBatch') {
      const createdMap = new Map((data?.createdIds ?? []).map(item => [item.email, item.principalId]));
      for (const change of input?.changes ?? []) {
        const targetId = change.id ?? createdMap.get(change.email) ?? view.mailboxes.get(siacGmailMailboxKey_(change.email));
        if (!targetId || (principalId !== undefined && targetId !== principalId)) continue;
        items.push({
          action, at, principalId: targetId, name: text(change.name),
          ...(siacOwn_(change, 'grants') ? { grants: change.grants.map(grant => siac42PlanningGrantDto_(grant, text)) } : {}),
        });
      }
      continue;
    }
    if (principalId !== undefined && id !== principalId) continue;
    items.push({ action, at, principalId: id,
      ...(action === 'updateProfile' ? { name: text(input.name) } : {}),
      ...(action === 'setGrants' ? { grants: input.grants.map(grant => siac42PlanningGrantDto_(grant, text)) } : {}) });
  }
  return { items };
}

// Shared transaction/authority/scope primitives for roster operations and a
// future Excel adapter. This is not a durable preview or bulk-write port.
function siac42PlanningRegistryTransaction_(runtime, token, work) {
  return runtime.transaction(store => {
    const view = runtime.registry.state(store);
    const admin = (current = view) => siac42PlanningAdmin_(runtime, token, store, current);
    const principal = admin();
    let state;
    const journal = () => { if (state == null) state = siac42PlanningJournal_(runtime, store); return state; };
    const validateGrant = grant => grant.role === 'admin' || siac42PlanningGrantExists_(journal(), grant);
    return work({ store, view, principal, admin, journal, validateGrant });
  });
}

function siac42PlanningRpc_(runtime, action, payload, token) {
  switch (action) {
    case 'registryList': case 'registryMutate':
      // Legacy RPC validates command fields before routing here.
      break;
    case 'siac42PlanningHistory':
      if (!siacHasOnlyFields_(payload, ['principalId']) ||
          (siacOwn_(payload, 'principalId') && !siacGmailValue32_(payload.principalId))) siacInput_('la solicitud');
      break;
    case 'siac42PlanningReports':
      if (!siacHasOnlyFields_(payload, [])) siacInput_('la solicitud');
      break;
    default: siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  }
  return siac42PlanningRegistryTransaction_(runtime, token, ({ store, view, principal, admin, journal, validateGrant }) => {
    if (action !== 'registryMutate') {
      const text = siacGmailText_(runtime.config);
      const result = action === 'registryList' ? siacGmailRegistryDto_(view, text) :
        action === 'siac42PlanningHistory' ? siac42PlanningHistory_(view, payload, text) :
          siac42PlanningReports_(journal(), text);
      admin();
      return result;
    }

    let command = payload, validScope = true;
    if (payload.action === 'bind') {
      // Accept the exact server-side observation (also retained on replay),
      // never the raw subject from a browser or a different transaction.
      const target = view.principals.get(payload.principalId);
      const sub = target?.observation?.sub;
      if (!sub) siacNotFound_();
      if (target?.intendedGrants?.length && !target.intendedGrants.every(validateGrant)) validScope = false;
      command = { ...payload, sub };
    } else if (payload.action === 'setGrants') {
      const grants = siacGmailRegistryGrants_(payload.grants);
      validScope = grants.every(validateGrant);
      command = { ...payload, grants };
    }

    admin();
    if (!validScope) siacNotFound_();
    const receipt = runtime.registry.mutate(store, {
      id: principal.id, epoch: principal.epoch,
      validateExcelBind: (_store, grants) => grants.every(validateGrant),
    }, command);
    admin(runtime.registry.state(store));
    const { requestId, action: applied, principalId, ordinal, replayed, admissionCode, expiresAt } = receipt;
    const result = { requestId, action: applied, principalId, ordinal, replayed };
    if (payload.action === 'issueAdmission' && replayed === false && siacGmailValue32_(admissionCode) &&
        siacGmailClock_(expiresAt)) {
      return { ...result, admissionCode, expiresAt };
    }
    return result;
  });
}
