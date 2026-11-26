// Apps Script only. The Gmail RPC remains the one browser entry point.
const SIAC42_CORE_EVENT_ACTIONS_ = new Set([
  'workflowAssign', 'assignSection', 'saveContent', 'saveMaterials', 'workflowTransition',
  'evidenceLink', 'evidenceBlob', 'evidenceAttach',
]);
const SIAC42_DEADLINE_RPC_ = new Map([
  ['siac42DeadlineRequest', 'request'],
  ['siac42DeadlineDecide', 'decide'],
  ['siac42DeadlineRegularize', 'regularize'],
]);

function siac42AssignmentDate_(input) {
  if (input.assignees.length && (typeof input.dueDate !== 'string' || input.dueDate.length !== 10 ||
      siacDate_(input.dueDate) !== input.dueDate)) siacInput_('el vencimiento obligatorio');
}

function siac42Content_(raw) {
  // Eight 20,000-unit chunks. A well-formed permitted character expands to
  // at most two JSON units per UTF-16 unit on the first encoding (120,000
  // plus the fixed event envelope). Each escaped chunk fits a 45,000-unit
  // cell (40,000 plus framing/surrogate splits). Keep v2's validator intact.
  if (!siacPlainText_(raw, 60000) ||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(raw)) {
    siacInput_('el contenido');
  }
  return raw;
}

function siac42StrictCoreInput_(action, input) {
  if (action === 'workflowAssign' || action === 'assignSection') siac42AssignmentDate_(input);
  if (action === 'saveContent') siac42Content_(input.content);
}

function siac42ProjectEvent_(state, event) {
  if (SIAC42_CORE_EVENT_ACTIONS_.has(event.action)) return siacProjectWorkflowEvent_(state, event);
  if (SIAC42_DEADLINE_RPC_.has(event.action)) return siac42ProjectDeadlineEvent_(state, event);
  if (event.action === 'siac42ChartInsert' && typeof siac42ProjectChartEvent_ === 'function') {
    return siac42ProjectChartEvent_(state, event);
  }
  throw new Error('Operación v3 desconocida.');
}

function siac42DeadlineEntry_(state, scope) {
  const entry = state.reports.get(scope.reportId);
  if (!entry?.workflow || entry.report.programId !== scope.programId || entry.workflow.editionId !== scope.editionId ||
      !entry.sections.has(scope.sectionId)) siacNotFound_();
  return entry;
}

function siac42DeadlineSnapshot_(entry, sectionId) {
  const { workflow } = entry;
  const section = entry.sections.get(sectionId);
  const assignees = siacWorkflowAssignees_(section);
  // Activation anchors any pre-workflow assignment. The section ID is
  // separately part of the key, so sharing an activation is unambiguous.
  const assignmentId = assignees.length ? workflow.assignmentEvents.get(sectionId) ?? workflow.activationEventId : null;
  const base = workflow.deadlineBases?.get(sectionId);
  return { programId: entry.report.programId, reportId: entry.report.id, editionId: workflow.editionId,
    revision: workflow.revision, events: workflow.deadlineEvents?.get(sectionId) ?? [],
    sections: [{ sectionId, assignmentId, assignees,
      dueDate: base && base.assignmentId === assignmentId ? base.dueDate : section.dueDate }] };
}

function siac42DeadlineAuthority_(action, actorId, scope) {
  const exactScope = [siac42DeadlinesScope_(scope)];
  if (action === 'request') return { actorId, requestScopes: exactScope };
  if (action === 'regularize') return { actorId, assignmentScopes: exactScope };
  return { actorId, admin: true };
}

function siac42ProjectDeadlineEvent_(state, event) {
  const { actor, action, data, id, at } = event;
  const kind = SIAC42_DEADLINE_RPC_.get(action);
  if (event.v !== 3 || !siac42DeadlinesFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      !siac42DeadlinesFields_(actor, ['email', 'role']) || siacEmail_(actor.email) !== actor.email ||
      actor.role !== (kind === 'request' ? 'contributor' : 'coordinator') ||
      siacUuid_(id) !== id || !siac42DeadlinesFields_(data, ['command']) ||
      data.command?.action !== kind || siacUuid_(data.command.operationId) !== data.command.operationId) {
    throw new Error('Formato de plazo inválido.');
  }
  const { command } = data, { sectionId } = command;
  const entry = siac42DeadlineEntry_(state, command), { workflow } = entry;
  siacWorkflowRequireEditable_(siacWorkflowCurrent_(workflow));
  const key = siacWorkflowOperationKey_(actor, command);
  if (workflow.operations.has(key)) throw new Error('Operación de plazo duplicada.');
  const snapshot = siac42DeadlineSnapshot_(entry, sectionId);
  // The authenticated gateway records the historical role. Replay checks
  // membership, edition, assignment generation and CAS from journal state.
  const plan = siac42DeadlinesPlan_(snapshot, siac42DeadlineAuthority_(kind, actor.email, command), command, { id, at });
  if (!plan.event) throw new Error('Evento de plazo duplicado.');
  const revision = snapshot.revision + 1, events = [...snapshot.events, plan.event];
  const [effective] = siac42DeadlinesProject_({ ...snapshot, revision, events }).sections;
  const section = entry.sections.get(sectionId);
  if (effective.dueDate !== (section.dueDate ?? null)) {
    if (workflow.deadlineBases == null) workflow.deadlineBases = new Map();
    workflow.deadlineBases.set(sectionId,
      { assignmentId: effective.assignmentId, dueDate: effective.originalDueDate });
    entry.sections.set(sectionId, { ...section, dueDate: effective.dueDate, revision: section.revision + 1 });
  }
  workflow.revision = revision;
  if (workflow.deadlineEvents == null) workflow.deadlineEvents = new Map();
  workflow.deadlineEvents.set(sectionId, events);
  workflow.operations.set(key, { action, command, receipt: plan.receipt });
  return plan.receipt;
}

function siac42DeadlineInbox_(runtime, payload, token) {
  if (!siac42DeadlinesFields_(payload, [])) siacInput_('la solicitud de bandeja');
  return runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const requireAdmin = () => {
      const p = siacGmailSession_(runtime, token, store, registry);
      if (!siacGmailGrant_(p, 'admin')) siacNotFound_();
    };
    requireAdmin();
    const state = siacReplay_(events), text = siacGmailText_(runtime.config), items = [];
    for (const entry of state.reports.values()) {
      const wf = entry.workflow;
      if (!wf?.deadlineEvents || !siacWorkflowEditable_(siacWorkflowCurrent_(wf))) continue;
      for (const sectionId of wf.deadlineEvents.keys()) {
        const view = siac42DeadlinesProject_(siac42DeadlineSnapshot_(entry, sectionId));
        // Journal IDs are unique. Replays do not append another request.
        for (const item of view.requests) {
          if (item.status !== 'pending' || !item.actionable) continue;
          items.push({ ...siac42DeadlinesScope_(item), requestId: item.requestId, newDueDate: item.newDueDate,
            programLabel: text(state.programs.get(item.programId).name), reportLabel: text(entry.report.title),
            sectionLabel: text(entry.sections.get(sectionId).title) });
        }
      }
    }
    requireAdmin();
    return { items };
  });
}

function siac42Gateway_(runtime, action, payload, token) {
  if (action === 'siac42DeadlineInbox') return siac42DeadlineInbox_(runtime, payload, token);
  if ((action === 'siac42ChartPreview' || action === 'siac42ChartInsert') && typeof siac42ChartGateway_ === 'function') {
    return siac42ChartGateway_(runtime, action, payload, token);
  }
  const kind = SIAC42_DEADLINE_RPC_.get(action);
  if (!kind && action !== 'siac42DeadlineGet') siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  const fields = kind ? [...SIAC42_DEADLINE_SCOPE_, 'operationId', 'expectedRevision',
    'expectedAssignmentId', 'expectedDueDate', ...SIAC42_DEADLINE_FIELDS_.get(kind)] : SIAC42_DEADLINE_SCOPE_;
  if (!siac42DeadlinesFields_(payload, fields) || !SIAC42_DEADLINE_SCOPE_.every(key => siac42DeadlinesId_(payload[key])) ||
      (kind && siacUuid_(payload.operationId) !== payload.operationId)) siacInput_('la solicitud de plazos');
  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const p = checkSession(), state = siacReplay_(events);
    const entry = siac42DeadlineEntry_(state, payload);
    const admin = siacGmailGrant_(p, 'admin');
    const coord = siacGmailForReport_(entry, p, 'coordination');
    const section = entry.sections.get(payload.sectionId);
    const author = siacGmailAuthor_(entry, p, section) && siacWorkflowAssignees_(section).includes(p.journalActorKey);
    const permitted = { request: author, decide: admin, regularize: admin || coord };
    if (!(kind ? permitted[kind] : admin || coord || author)) siacNotFound_();
    siacWorkflowRequireEditable_(siacWorkflowCurrent_(entry.workflow));
    const snapshot = siac42DeadlineSnapshot_(entry, payload.sectionId);
    if (!kind) {
      const projected = siac42DeadlinesProject_(snapshot), [current] = projected.sections;
      const text = siacGmailText_(runtime.config);
      const requests = projected.requests.filter(item => item.sectionId === payload.sectionId &&
        (admin || coord || (item.requestedBy === p.journalActorKey && item.assignmentId === current.assignmentId)))
        .map(({ requestId, originalDueDate, newDueDate, justification, status, actionable }) =>
          ({ requestId, originalDueDate, newDueDate, justification: text(justification), status, actionable }));
      checkSession();
      return { ...siac42DeadlinesScope_(payload), revision: projected.revision, assignmentId: current.assignmentId,
        dueDate: current.dueDate, needsRegularization: current.needsRegularization, requests };
    }
    const actor = { email: p.journalActorKey, role: kind === 'request' ? 'contributor' : 'coordinator' };
    const command = { ...payload, action: kind };
    siacWorkflowPrevious_(entry, action, command, actor);
    const context = { id: Utilities.getUuid(), at: new Date().toISOString() };
    let plan;
    try {
      plan = siac42DeadlinesPlan_(snapshot, siac42DeadlineAuthority_(kind, actor.email, payload), command, context);
    } catch (error) {
      if (['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'].includes(error.code)) siacFail_(error.code, error.message);
      throw error;
    }
    if (!plan.event) {
      checkSession();
      return plan.receipt;
    }
    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    if (state.eventIds.has(context.id)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    const event = { v: 3, ...context, actor, action, data: { command: plan.event.command } };
    const receipt = siac42ProjectDeadlineEvent_(state, event); // Same validation as replay before staging.
    checkSession();
    append(event);
    checkSession(); // Runtime commits only after this callback completes.
    return receipt;
  });
}
