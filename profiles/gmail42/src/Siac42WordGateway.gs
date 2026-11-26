// Server-only Word (.docx) preview, confirmation, and v3 replay projection.
function siac42WordDecodeBase64_(encoded) {
  const maxBytes = Siac42Word_.limits.archiveBytes;
  if (typeof encoded !== 'string' || !encoded.length || encoded.length % 4 !== 0 ||
      encoded.length > 4 * Math.ceil(maxBytes / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    siacFail_('WORD_FORMAT', 'El archivo Word no es válido o supera el tamaño permitido.');
  }
  const bytes = Utilities.base64Decode(encoded);
  if (!Array.isArray(bytes) || bytes.length < 22 || bytes.length > maxBytes ||
      Utilities.base64Encode(bytes) !== encoded) {
    siacFail_('WORD_FORMAT', 'El archivo Word no es válido o supera el tamaño permitido.');
  }
  return bytes.map(byte => byte << 24 >> 24);
}

function siac42WordBytes_(value) {
  if (!Array.isArray(value) || value.length < 22 || value.length > Siac42Word_.limits.archiveBytes) {
    siacFail_('WORD_FORMAT', 'El archivo Word no es válido o supera el tamaño permitido.');
  }
  return value.map(byte => {
    if (!Number.isInteger(byte) || byte < -128 || byte > 255) {
      siacFail_('WORD_FORMAT', 'El archivo Word contiene bytes inválidos.');
    }
    return byte << 24 >> 24;
  });
}

function siac42WordProof_(secret, fields) {
  if (typeof secret !== 'string' || !/^[a-fA-F0-9]{64}$/.test(secret)) siacGmailDeny_();
  const message = JSON.stringify(['siac42-word-preview-v1', ...fields]);
  return siacWorkspaceHex_(Utilities.computeHmacSha256Signature(message, secret, Utilities.Charset.UTF_8));
}

function siac42WordCanWrite_(entry, principal, sectionId) {
  const section = entry.sections.get(sectionId);
  return Boolean(section && siacGmailForReport_(entry, principal, 'author', sectionId) &&
    siacWorkflowAssignees_(section).includes(principal.journalActorKey));
}

function siac42WordCheckBlock_(block, depth = 0) {
  if (!siacObject_(block) || typeof block.kind !== 'string' || depth > Siac42Word_.limits.tableDepth) return false;
  if (['paragraph', 'heading', 'listItem'].includes(block.kind)) {
    if (!Array.isArray(block.inlines)) return false;
    return block.inlines.every(inline => {
      if (!siacObject_(inline)) return false;
      if (inline.kind === 'text') return typeof inline.text === 'string' && !/[\p{Cs}]/u.test(inline.text);
      if (inline.kind === 'bookmark') return typeof inline.name === 'string' && inline.name.length > 0;
      if (inline.kind === 'break') return ['page', 'column'].includes(inline.breakType);
      if (inline.kind === 'reference') {
        return typeof inline.anchor === 'string' && Array.isArray(inline.inlines) &&
          inline.inlines.every(part => siacObject_(part) && part.kind === 'text' && typeof part.text === 'string');
      }
      return false;
    });
  }
  if (block.kind === 'table') {
    return Number.isInteger(block.columns) && block.columns > 0 && Array.isArray(block.rows) &&
      block.rows.every(row => siacObject_(row) && Array.isArray(row.cells) &&
        row.cells.every(cell => siacObject_(cell) && Number.isInteger(cell.colSpan) && cell.colSpan >= 1 &&
          Array.isArray(cell.blocks) && cell.blocks.length > 0 &&
          cell.blocks.every(child => siac42WordCheckBlock_(child, depth + 1))));
  }
  return false;
}

function siac42WordFitsRow_(actor, command, blocks) {
  const probe = {
    v: 3, id: '00000000-0000-4000-8000-000000000000', at: '2026-11-23T00:00:00.000Z',
    actor, action: 'siac42WordConfirm', data: { command, blocks },
  };
  try {
    siacEventToRow_(probe);
    return true;
  } catch (error) {
    if (error instanceof SiacError_ && error.code === 'LIMIT_REACHED') return false;
    throw error;
  }
}

function siac42WordInspect_(bytes) {
  try {
    return Siac42Word_.inspect(bytes);
  } catch (error) {
    if (!(error instanceof SiacError_) && typeof error?.code === 'string' && error.code.startsWith('WORD_')) {
      siacFail_(error.code, error.message);
    }
    throw error;
  }
}

function siac42WordCommand_(payload, expectedSectionRevision) {
  return {
    reportId: payload.reportId,
    editionId: payload.editionId,
    expectedRevision: payload.expectedRevision,
    operationId: payload.operationId,
    input: {
      programId: payload.programId,
      sectionId: payload.sectionId,
      mode: 'append',
      expectedSectionRevision,
      digest: payload.digest,
    },
  };
}

function siac42WordGateway_(runtime, action, payload, token) {
  if (typeof runtime?.requireConfig === 'function') runtime.requireConfig();
  if (!siacGmailValue32_(token)) siacFail_('UNAUTHENTICATED', 'No hay una sesión autorizada para este piloto.');
  if (!['siac42WordPreview', 'siac42WordConfirm'].includes(action)) {
    siacFail_('INVALID_ACTION', 'Operación no reconocida.');
  }
  if (!siacObject_(payload)) siacInput_('la solicitud Word');
  const hasBytes = siacOwn_(payload, 'bytes'), hasBase64 = siacOwn_(payload, 'base64');
  if (hasBytes === hasBase64) siacInput_('la solicitud Word');
  const previewFields = ['programId', 'reportId', 'editionId', 'sectionId', hasBase64 ? 'base64' : 'bytes'];
  const confirmFields = [...previewFields, 'mode', 'expectedRevision', 'expectedSectionRevision',
    'digest', 'previewProof', 'operationId'];
  const fields = action === 'siac42WordPreview' ? previewFields : confirmFields;
  if (!siacHasOnlyFields_(payload, fields) || fields.some(key => !siacOwn_(payload, key) || payload[key] === undefined)) {
    siacInput_('la solicitud Word');
  }
  siacLabel_(payload.programId, 'el programa');
  siacWorkflowUuid_(payload.reportId, 'el informe');
  siacWorkflowUuid_(payload.editionId, 'la edición');
  siacLabel_(payload.sectionId, 'la sección');
  if (action === 'siac42WordConfirm') {
    if (payload.mode !== 'append' || typeof payload.digest !== 'string' || !/^[a-f0-9]{64}$/.test(payload.digest) ||
        typeof payload.previewProof !== 'string' || !/^[a-f0-9]{64}$/.test(payload.previewProof)) {
      siacInput_('la confirmación Word');
    }
    siacWorkflowRevision_(payload.expectedRevision);
    siacWorkflowRevision_(payload.expectedSectionRevision);
    siacWorkflowUuid_(payload.operationId, 'la operación');
  }
  const bytes = hasBase64 ? siac42WordDecodeBase64_(payload.base64) : siac42WordBytes_(payload.bytes);

  const authorized = runtime.journalTransaction((events, _append, store) => {
    const registry = runtime.registry.state(store);
    const principal = siacGmailSession_(runtime, token, store, registry);
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!siac42WordCanWrite_(entry, principal, payload.sectionId)) siacNotFound_();
    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }
    const section = entry.sections.get(payload.sectionId);
    return {
      principalId: principal.id,
      actorEmail: principal.journalActorKey,
      expectedRevision: entry.workflow.revision,
      expectedSectionRevision: section.revision,
    };
  });

  const view = siac42WordInspect_(bytes);
  const warnings = ['La incorporación agrega bloques estructurados al final de la sección sin modificar el texto previo.'];
  if (view.images.length) {
    warnings.push('El documento contiene imágenes sin custodia privada verificada y no puede incorporarse automáticamente.');
  }

  if (action === 'siac42WordPreview') {
    const command = {
      reportId: payload.reportId, editionId: payload.editionId,
      expectedRevision: authorized.expectedRevision, operationId: '00000000-0000-4000-8000-000000000000',
      input: {
        programId: payload.programId, sectionId: payload.sectionId, mode: 'append',
        expectedSectionRevision: authorized.expectedSectionRevision, digest: view.digest,
      },
    };
    const fits = siac42WordFitsRow_({ email: authorized.actorEmail, role: 'contributor' }, command, view.blocks);
    if (!fits) warnings.push('El contenido supera el límite de almacenamiento por evento del piloto.');
    const canConfirm = !view.images.length && fits;
    const previewProof = siac42WordProof_(runtime.config.secret, [
      authorized.principalId, payload.programId, payload.reportId, payload.editionId, payload.sectionId,
      authorized.expectedRevision, authorized.expectedSectionRevision, view.digest,
    ]);
    return {
      programId: payload.programId, reportId: payload.reportId, editionId: payload.editionId, sectionId: payload.sectionId,
      expectedRevision: authorized.expectedRevision, expectedSectionRevision: authorized.expectedSectionRevision,
      digest: view.digest, byteLength: view.byteLength, blocks: view.blocks, images: view.images,
      warnings, canConfirm, previewProof,
    };
  }

  if (view.digest !== payload.digest) {
    siacFail_('CONFLICT', 'El documento Word no coincide con la vista previa inspeccionada.');
  }
  const expectedProof = siac42WordProof_(runtime.config.secret, [
    authorized.principalId, payload.programId, payload.reportId, payload.editionId, payload.sectionId,
    payload.expectedRevision, payload.expectedSectionRevision, payload.digest,
  ]);
  if (!siacGmailEqual_(expectedProof, payload.previewProof)) {
    siacFail_('CONFLICT', 'La autorización de vista previa no corresponde a esta sección o revisión.');
  }
  if (view.images.length) {
    siacFail_('WORD_IMAGES_UNAVAILABLE', 'El documento contiene imágenes sin custodia privada verificada.');
  }

  return runtime.journalTransaction((events, append, store) => {
    const registry = runtime.registry.state(store);
    const checkSession = () => siacGmailSession_(runtime, token, store, registry);
    const principal = checkSession();
    const state = siacReplay_(events);
    const entry = state.reports.get(payload.reportId);
    if (!entry || entry.report.programId !== payload.programId || !entry.workflow) siacNotFound_();
    const edition = siacWorkflowEdition_(entry.workflow, payload.editionId);
    if (!siac42WordCanWrite_(entry, principal, payload.sectionId)) siacNotFound_();
    const current = siacWorkflowCurrent_(entry.workflow);
    if (edition !== current || !siacWorkflowEditable_(edition)) {
      siacFail_('INVALID_STATE', 'La edición no admite cambios.');
    }

    const actor = { email: principal.journalActorKey, role: 'contributor' };
    const command = siac42WordCommand_(payload, payload.expectedSectionRevision);
    const prior = entry.workflow.operations.get(siacWorkflowOperationKey_(actor, command));
    if (prior) {
      if (prior.action !== action || !siacWorkflowEqual_(prior.command, command)) {
        siacFail_('CONFLICT', 'La clave de operación ya se usó con otros valores.');
      }
      checkSession();
      return prior.receipt;
    }

    const section = entry.sections.get(payload.sectionId);
    if (entry.workflow.revision !== payload.expectedRevision || section.revision !== payload.expectedSectionRevision) {
      siacFail_('CONFLICT', 'La edición o revisión de sección cambió; genere otra vista previa.');
    }
    if (!siac42WordFitsRow_(actor, command, view.blocks)) {
      siacFail_('LIMIT_REACHED', 'El contenido Word supera la capacidad máxima de evento del piloto.');
    }
    const eventId = Utilities.getUuid();
    if (state.eventIds.has(eventId)) siacFail_('CONFLICT', 'Colisión en el identificador del evento.');
    siacRequireEventCapacity_(events, runtime.config.eventCapacity);
    const event = {
      v: 3, id: eventId, at: new Date().toISOString(), actor, action,
      data: { command, blocks: view.blocks },
    };
    const receipt = siac42ProjectWordEvent_(state, event);
    checkSession();
    append(event);
    checkSession();
    return receipt;
  });
}

function siac42ProjectWordEvent_(state, event) {
  const { v, id, at, actor, action, data } = event ?? {};
  if (v !== 3 || action !== 'siac42WordConfirm' ||
      !siacHasOnlyFields_(event, ['v', 'id', 'at', 'actor', 'action', 'data']) ||
      siacUuid_(id) !== id || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at ||
      !siacHasOnlyFields_(actor, ['email', 'role']) || actor.role !== 'contributor' ||
      siacEmail_(actor.email) !== actor.email ||
      !siacHasOnlyFields_(data, ['command', 'blocks']) ||
      !siacHasOnlyFields_(data.command, [...SIAC_WORKFLOW_COMMAND_FIELDS_, 'input'])) {
    throw new Error('Evento inválido.');
  }
  const { command, blocks } = data;
  if (siacUuid_(command.operationId) !== command.operationId) throw new Error('Evento inválido.');
  const entry = siacReport_(state, command), workflow = entry.workflow;
  if (!workflow || !siacHasOnlyFields_(command.input, ['programId', 'sectionId', 'mode', 'expectedSectionRevision', 'digest']) ||
      command.input.programId !== entry.report.programId || command.input.mode !== 'append' ||
      typeof command.input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(command.input.digest) ||
      !Number.isSafeInteger(command.input.expectedSectionRevision) || command.input.expectedSectionRevision < 0) {
    throw new Error('Evento inválido.');
  }
  const edition = siacWorkflowCheckCurrent_(workflow, command);
  siacWorkflowRequireEditable_(edition);
  const key = siacWorkflowOperationKey_(actor, command);
  if (workflow.operations.has(key)) throw new Error('Evento inválido.');
  const section = entry.sections.get(command.input.sectionId);
  if (!section || command.input.expectedSectionRevision !== section.revision ||
      !siacWorkflowAssignees_(section).includes(actor.email)) {
    throw new Error('Evento inválido.');
  }
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > Siac42Word_.limits.blocks ||
      !blocks.every(block => siac42WordCheckBlock_(block))) {
    throw new Error('Evento inválido.');
  }
  const imported = {
    importId: id, operationId: command.operationId, digest: command.input.digest,
    at, author: actor.email, blocks,
  };
  entry.sections.set(section.id, {
    ...section,
    wordImports: [...(section.wordImports ?? []), imported],
    revision: section.revision + 1,
  });
  workflow.revision++;
  const receipt = {
    reportId: entry.report.id, editionId: edition.editionId, sectionId: section.id,
    operationId: command.operationId, revision: workflow.revision,
    sectionRevision: section.revision + 1, blockCount: blocks.length,
  };
  workflow.operations.set(key, { action, command, receipt });
  return receipt;
}
