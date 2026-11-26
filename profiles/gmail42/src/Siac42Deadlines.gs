/*
 * Servidor, sin I/O. Snapshot canónico por informe:
 * {programId, reportId, editionId, revision, sections, events}.
 * sections: [{sectionId, assignmentId, assignees, dueDate?, assignedBy?, assignedAt?}].
 * assignmentId identifica la generación de la asignación; null solo sin responsables.
 * dueDate de sections es la fecha BASE, no la fecha efectiva de esta proyección.
 * events: todos los eventos de plazos confirmados del informe, en orden de revisión.
 * revision es el contador CAS del integrador: debe avanzar en estos cambios y
 * en todo cambio concurrente que invalide el corte (p. ej. asignación o edición).
 * A partir de activar este módulo, todos los cambios de responsables pasan por
 * assign. El ID es estable entre ediciones si la asignación sigue siendo la misma.
 *
 * Autoridad fresca, resuelta en servidor: {actorId, admin?, assignmentScopes?,
 * requestScopes?, planningScopes?}. Cada scope es {programId, reportId, editionId,
 * sectionId} exacto, sin comodines. No pasar grants de approval como Planning.
 * El integrador también decide editabilidad y elegibilidad de los responsables.
 *
 * Comando: scope + {action, operationId, expectedRevision, expectedAssignmentId,
 * expectedDueDate} + campos de la acción (SIAC42_DEADLINE_FIELDS_). El plazo esperado
 * es el EFECTIVO o null. Contexto servidor: {id, at} (ID de evento único, ISO UTC).
 *
 * Plan = {event, assignment, receipt}. event es el único registro de dominio;
 * assignment es su efecto derivado sobre la asignación canónica o null.
 * Un replay tiene event y assignment null. No escribir dos filas independientes
 * suponiendo atomicidad: usar un registro autoritativo o un adaptador que
 * garantice un corte coherente, recuperación y confirmación del plan completo.
 * La proyección es interna: filtrar alcance, historial y outbox antes de RPC.
 */

const SIAC42_DEADLINE_SCOPE_ = ['programId', 'reportId', 'editionId', 'sectionId'];
const SIAC42_DEADLINE_FIELDS_ = new Map([
  ['assign', ['assignees', 'dueDate']],
  ['regularize', ['dueDate']],
  ['request', ['newDueDate', 'justification']],
  ['decide', ['requestId', 'decision']],
]);

function siac42DeadlinesFail_(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function siac42DeadlinesState_() {
  siac42DeadlinesFail_('INVALID_STATE', 'El estado de plazos no es coherente.');
}

function siac42DeadlinesFields_(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(field => Object.prototype.hasOwnProperty.call(value, field));
}

function siac42DeadlinesId_(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function siac42DeadlinesDate_(value) {
  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const feb = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28;
  return y > 0 && m >= 1 && m <= 12 && d >= 1 &&
    d <= [31, feb, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

function siac42DeadlinesAt_(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      !siac42DeadlinesDate_(value.slice(0, 10))) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function siac42DeadlinesPeople_(value) {
  return Array.isArray(value) && value.length <= 32 && Array.from(value).every(siac42DeadlinesId_) &&
    new Set(value).size === value.length;
}

function siac42DeadlinesScope_(obj) {
  return Object.fromEntries(SIAC42_DEADLINE_SCOPE_.map(field => [field, obj[field]]));
}

function siac42DeadlinesSameScope_(left, right) {
  return SIAC42_DEADLINE_SCOPE_.every(field => left[field] === right[field]);
}

function siac42DeadlinesCommand_(input, fail) {
  const action = input?.action, extra = SIAC42_DEADLINE_FIELDS_.get(action);
  const common = [...SIAC42_DEADLINE_SCOPE_, 'action', 'operationId', 'expectedRevision',
    'expectedAssignmentId', 'expectedDueDate'];
  if (!extra || !siac42DeadlinesFields_(input, [...common, ...extra]) ||
      !SIAC42_DEADLINE_SCOPE_.every(field => siac42DeadlinesId_(input[field])) ||
      !siac42DeadlinesId_(input.operationId) ||
      !(Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 0 &&
        input.expectedRevision < Number.MAX_SAFE_INTEGER) ||
      !(input.expectedAssignmentId === null || siac42DeadlinesId_(input.expectedAssignmentId)) ||
      !(input.expectedDueDate === null || siac42DeadlinesDate_(input.expectedDueDate))) fail();
  if (action === 'assign' && !(siac42DeadlinesPeople_(input.assignees) && input.assignees.length)) fail();
  if (['assign', 'regularize'].includes(action) && !siac42DeadlinesDate_(input.dueDate)) fail();
  if (action === 'request' && (!siac42DeadlinesDate_(input.newDueDate) ||
      typeof input.justification !== 'string' || input.justification.length > 2000 ||
      !input.justification.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.justification))) fail();
  if (action === 'decide' && (!siac42DeadlinesId_(input.requestId) ||
      !['approve', 'reject'].includes(input.decision))) fail();
  return Object.fromEntries([...common, ...extra].map(key => [key,
    key === 'assignees' ? Array.from(input[key]) : input[key]]));
}

function siac42DeadlinesAssignmentKey_(sectionId, assignmentId) {
  return JSON.stringify([sectionId, assignmentId]);
}

function siac42DeadlinesPendingKey_(scope, assignmentId) {
  return JSON.stringify([scope.editionId, scope.sectionId, assignmentId]);
}

function siac42DeadlinesOperationKey_(actorId, command) {
  return JSON.stringify([actorId, command.reportId, command.operationId]);
}

function siac42DeadlinesReceipt_(event, replayed) {
  const { command: cmd, id } = event;
  return { ...siac42DeadlinesScope_(cmd), action: cmd.action, operationId: cmd.operationId,
    eventId: id, revision: cmd.expectedRevision + 1, replayed,
    ...(cmd.action === 'assign' ? { assignmentId: id } : { assignmentId: cmd.expectedAssignmentId }),
    ...(cmd.action === 'request' ? { requestId: id } :
      cmd.action === 'decide' ? { requestId: cmd.requestId, decision: cmd.decision } : {}) };
}

function siac42DeadlinesNotice_(request, actorId, at, type) {
  const { requestId, assignmentId, requestedBy } = request;
  return { ...siac42DeadlinesScope_(request), id: JSON.stringify([
    request.programId, request.reportId, requestId, type === 'requested' ? 'request' : 'decision',
  ]), requestId, assignmentId, type, at, actorId, channel: 'internal',
  audience: type === 'requested' ? 'planning' : 'actor', recipientId: type === 'requested' ? null : requestedBy };
}

function siac42DeadlinesReplay_(snapshot) {
  if (!snapshot || !['programId', 'reportId', 'editionId'].every(field => siac42DeadlinesId_(snapshot[field])) ||
      !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
      !Array.isArray(snapshot.sections) || !Array.isArray(snapshot.events)) siac42DeadlinesState_();
  const sections = new Map(), assignments = new Map(), latestAssignments = new Map();
  const requests = new Map(), pending = new Map();
  const operations = new Map(), eventIds = new Set(), history = [], outbox = [];
  let lastRevision = 0;
  for (const raw of snapshot.events) {
    if (!siac42DeadlinesFields_(raw, ['id', 'actorId', 'at', 'command']) ||
        !siac42DeadlinesId_(raw.id) || !siac42DeadlinesId_(raw.actorId) || !siac42DeadlinesAt_(raw.at) ||
        eventIds.has(raw.id)) siac42DeadlinesState_();
    const cmd = siac42DeadlinesCommand_(raw.command, siac42DeadlinesState_);
    const scope = siac42DeadlinesScope_(cmd), { id, actorId, at } = raw;
    const revision = cmd.expectedRevision + 1;
    const operation = siac42DeadlinesOperationKey_(actorId, cmd);
    if (scope.programId !== snapshot.programId || scope.reportId !== snapshot.reportId ||
        revision <= lastRevision || revision > snapshot.revision || operations.has(operation)) siac42DeadlinesState_();
    lastRevision = revision;
    eventIds.add(id);
    operations.set(operation, { id, actorId, at, command: cmd });

    const { action, expectedDueDate, expectedAssignmentId } = cmd;
    const key = siac42DeadlinesAssignmentKey_(cmd.sectionId, expectedAssignmentId);
    if (latestAssignments.has(cmd.sectionId) && latestAssignments.get(cmd.sectionId) !== expectedAssignmentId) {
      siac42DeadlinesState_();
    }
    const item = { ...scope, eventId: id, action, revision, actorId, at, assignmentId: expectedAssignmentId,
      previousDueDate: expectedDueDate };
    let assignment = assignments.get(key);
    if (expectedAssignmentId !== null && !assignment) {
      assignment = { originalDueDate: expectedDueDate, dueDate: expectedDueDate };
      assignments.set(key, assignment);
    }
    if ((assignment?.dueDate ?? null) !== expectedDueDate) siac42DeadlinesState_();
    if (action === 'assign') {
      const nextKey = siac42DeadlinesAssignmentKey_(cmd.sectionId, id);
      if (assignments.has(nextKey)) siac42DeadlinesState_();
      assignments.set(nextKey, { originalDueDate: cmd.dueDate, dueDate: cmd.dueDate,
        assignment: siac42DeadlinesAssignment_(raw, cmd) });
      latestAssignments.set(cmd.sectionId, id);
      history.push({ ...item, assignmentId: id, previousAssignmentId: expectedAssignmentId,
        dueDate: cmd.dueDate, assignees: [...cmd.assignees] });
      continue;
    }
    if (!assignment) siac42DeadlinesState_();
    if (action === 'regularize') {
      if (assignment.dueDate !== null) siac42DeadlinesState_();
      assignment.dueDate = cmd.dueDate;
      history.push({ ...item, dueDate: cmd.dueDate });
      continue;
    }
    const pendingKey = siac42DeadlinesPendingKey_(scope, expectedAssignmentId);
    if (action === 'request') {
      if (expectedDueDate === null || cmd.newDueDate <= expectedDueDate || pending.has(pendingKey)) siac42DeadlinesState_();
      const request = { ...scope, requestId: id, assignmentId: expectedAssignmentId,
        originalDueDate: expectedDueDate, newDueDate: cmd.newDueDate, justification: cmd.justification,
        requestedBy: actorId, requestedAt: at, status: 'pending', decidedBy: null, decidedAt: null };
      requests.set(id, request);
      pending.set(pendingKey, id);
      history.push({ ...item, requestId: id, newDueDate: cmd.newDueDate, justification: cmd.justification });
      outbox.push(siac42DeadlinesNotice_(request, actorId, at, 'requested'));
      continue;
    }
    const request = requests.get(cmd.requestId);
    if (!request || pending.get(pendingKey) !== cmd.requestId || request.originalDueDate !== expectedDueDate) {
      siac42DeadlinesState_();
    }
    pending.delete(pendingKey);
    request.status = cmd.decision === 'approve' ? 'approved' : 'rejected';
    request.decidedBy = actorId;
    request.decidedAt = at;
    if (cmd.decision === 'approve') assignment.dueDate = request.newDueDate;
    history.push({ ...item, requestId: request.requestId, decision: cmd.decision, dueDate: assignment.dueDate });
    outbox.push(siac42DeadlinesNotice_(request, actorId, at, request.status));
  }

  for (const raw of snapshot.sections) {
    if (!raw || !siac42DeadlinesId_(raw.sectionId) || !siac42DeadlinesPeople_(raw.assignees) ||
        sections.has(raw.sectionId) ||
        (raw.assignees.length ? !siac42DeadlinesId_(raw.assignmentId) : raw.assignmentId !== null)) siac42DeadlinesState_();
    const { sectionId, assignmentId, assignees } = raw;
    if (latestAssignments.has(sectionId) && latestAssignments.get(sectionId) !== assignmentId) siac42DeadlinesState_();
    const baseDate = assignmentId !== null && siac42DeadlinesDate_(raw.dueDate) ? raw.dueDate : null;
    const record = assignments.get(siac42DeadlinesAssignmentKey_(sectionId, assignmentId));
    const created = record?.assignment;
    if (record && (record.originalDueDate !== baseDate ||
        (created && (!siac42DeadlinesSamePeople_(created.assignees, assignees) ||
          created.assignedBy !== raw.assignedBy || created.assignedAt !== raw.assignedAt)))) siac42DeadlinesState_();
    const dueDate = record ? record.dueDate : baseDate;
    sections.set(sectionId, { programId: snapshot.programId, reportId: snapshot.reportId,
      editionId: snapshot.editionId, sectionId, assignmentId, assignees: [...assignees],
      originalDueDate: baseDate, dueDate, needsRegularization: assignmentId !== null && dueDate === null,
      assignedBy: assignmentId !== null && siac42DeadlinesId_(raw.assignedBy) ? raw.assignedBy : null,
      assignedAt: assignmentId !== null && siac42DeadlinesAt_(raw.assignedAt) ? raw.assignedAt : null });
  }
  for (const sectionId of latestAssignments.keys()) if (!sections.has(sectionId)) siac42DeadlinesState_();
  return { sections, assignments, requests, pending, operations, eventIds, history, outbox };
}

function siac42DeadlinesSamePeople_(left, right) {
  return left.length === right.length && left.every(id => right.includes(id));
}

function siac42DeadlinesAssignment_(event, cmd) {
  return { sectionId: cmd.sectionId, assignmentId: event.id, assignees: [...cmd.assignees],
    dueDate: cmd.dueDate, assignedBy: event.actorId, assignedAt: event.at };
}

function siac42DeadlinesProject_(snapshot) {
  const state = siac42DeadlinesReplay_(snapshot);
  const sections = [...state.sections.values()];
  const requests = [...state.requests.values()].map(request => {
    const section = state.sections.get(request.sectionId);
    return { ...request, actionable: request.status === 'pending' && Boolean(section &&
      siac42DeadlinesSameScope_(section, request) && section.assignmentId === request.assignmentId &&
      section.dueDate === request.originalDueDate) };
  });
  return { programId: snapshot.programId, reportId: snapshot.reportId, editionId: snapshot.editionId,
    revision: snapshot.revision, sections, regularization: sections.filter(row => row.needsRegularization),
    requests, history: state.history, outbox: state.outbox };
}

function siac42DeadlinesPlan_(snapshot, authority, input, context) {
  const cmd = siac42DeadlinesCommand_(input, () =>
    siac42DeadlinesFail_('INVALID_INPUT', 'La solicitud de plazos no es válida.'));
  const notFound = () => siac42DeadlinesFail_('NOT_FOUND', 'No se encontró el ámbito o la solicitud de plazo.');
  const conflict = () => siac42DeadlinesFail_('CONFLICT', 'La operación de plazos ya no coincide con el estado actual.');
  const state = siac42DeadlinesReplay_(snapshot);
  if (cmd.programId !== snapshot.programId || cmd.reportId !== snapshot.reportId) notFound();
  const actorId = authority?.actorId;
  const section = state.sections.get(cmd.sectionId);
  const allows = scopes => Array.isArray(scopes) && scopes.some(scope =>
    siac42DeadlinesFields_(scope, SIAC42_DEADLINE_SCOPE_) && siac42DeadlinesSameScope_(scope, cmd));
  const authorized = cmd.action === 'request' ? allows(authority?.requestScopes) && section?.assignees.includes(actorId)
    : cmd.action === 'decide' ? authority?.admin === true || allows(authority?.planningScopes)
    : allows(authority?.assignmentScopes);
  if (!siac42DeadlinesId_(actorId) || !authorized) {
    siac42DeadlinesFail_('FORBIDDEN', 'No tiene permiso para esta operación de plazos.');
  }
  if (!section) notFound();
  const previous = state.operations.get(siac42DeadlinesOperationKey_(actorId, cmd));
  if (previous) {
    if (JSON.stringify(previous.command) !== JSON.stringify(cmd)) conflict();
    return { event: null, assignment: null, receipt: siac42DeadlinesReceipt_(previous, true) };
  }
  if (cmd.editionId !== snapshot.editionId) notFound();
  if (cmd.expectedRevision !== snapshot.revision ||
      cmd.expectedAssignmentId !== section.assignmentId || cmd.expectedDueDate !== section.dueDate) conflict();
  if (!siac42DeadlinesId_(context?.id) || !siac42DeadlinesAt_(context?.at) ||
      state.eventIds.has(context.id) || (cmd.action === 'assign' &&
        (context.id === section.assignmentId ||
          state.assignments.has(siac42DeadlinesAssignmentKey_(cmd.sectionId, context.id))))) siac42DeadlinesState_();
  if (cmd.action === 'assign' && siac42DeadlinesSamePeople_(section.assignees, cmd.assignees)) conflict();
  if (cmd.action === 'regularize' && !section.needsRegularization) conflict();
  if (cmd.action === 'request') {
    if (section.dueDate === null || state.pending.has(siac42DeadlinesPendingKey_(cmd, section.assignmentId))) conflict();
    if (cmd.newDueDate <= section.dueDate) {
      siac42DeadlinesFail_('INVALID_INPUT', 'La nueva fecha debe ser posterior al vencimiento vigente.');
    }
  }
  if (cmd.action === 'decide') {
    const request = state.requests.get(cmd.requestId);
    if (!request || !siac42DeadlinesSameScope_(request, cmd)) notFound();
    if (request.status !== 'pending' || request.assignmentId !== section.assignmentId ||
        request.originalDueDate !== section.dueDate) conflict();
  }
  const event = { id: context.id, actorId, at: context.at, command: cmd };
  return { event, assignment: cmd.action === 'assign' ? siac42DeadlinesAssignment_(event, cmd) : null,
    receipt: siac42DeadlinesReceipt_(event, false) };
}

// transaction(work) llama work(freshSnapshot, freshAuthority, commitPlan)
// exactamente una vez, síncronamente, bajo su propio lock, y devuelve el recibo.
// commitPlan recibe un plan nuevo; no se invoca para replay ni para conflictos.
function siac42DeadlinesRun_(transaction, input, context) {
  if (typeof transaction !== 'function') siac42DeadlinesState_();
  let open = true, called = false, expectedReceipt;
  try {
    const receipt = transaction((snapshot, authority, commitPlan) => {
      if (!open || called || typeof commitPlan !== 'function') siac42DeadlinesState_();
      called = true;
      const plan = siac42DeadlinesPlan_(snapshot, authority, input, context);
      if (plan.event && typeof commitPlan(plan)?.then === 'function') siac42DeadlinesState_();
      expectedReceipt = plan.receipt;
      return expectedReceipt;
    });
    if (!expectedReceipt || receipt !== expectedReceipt) siac42DeadlinesState_();
    return receipt;
  } finally {
    open = false;
  }
}
